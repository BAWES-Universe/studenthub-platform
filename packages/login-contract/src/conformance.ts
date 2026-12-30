import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";

import type {
  AuthorizationRequest,
  AuthorizationStore,
  BrowserResponse,
  ClaimedProfile,
  Clock,
  EntropySource,
  ExternalIdentity,
  IdentityStore,
  JwksResolver,
  LoginApplication,
  LoginApplicationFactory,
  LoginConfig,
  LoginDependencies,
  LoginSession,
  LoginState,
  LoginStateStore,
  OidcTransport,
  SessionStore,
  UpstreamActivity,
  UpstreamEndResult,
  UpstreamSessionEvent,
  UpstreamSessions,
  TokenRequest,
  TokenResponse,
  TestJsonWebKey,
} from "./types.js";

const ISSUER = "https://identity.login.invalid";
const CLIENT_ID = "studenthub-test-client";
const CLIENT_SECRET = "synthetic-secret-never-for-a-browser";
const CALLBACK_URL = "https://studenthub.test.invalid/login/callback";
const RETURN_URL = "https://studenthub.test.invalid/home";
const FRESH_URL = "https://studenthub.test.invalid/admin/fresh";
const NOW = 1_800_000_000;

export interface ConformanceResult {
  readonly name: string;
  readonly ok: boolean;
  readonly detail?: string;
}

export interface ConformanceReport {
  readonly ok: boolean;
  readonly results: readonly ConformanceResult[];
}

interface TokenOverrides {
  readonly issuer?: string;
  readonly audience?: string | readonly string[];
  readonly subject?: string;
  readonly nonce?: string;
  readonly expiresAt?: number;
  readonly issuedAt?: number;
  readonly signatureValid?: boolean;
  readonly profile?: ClaimedProfile;
  readonly role?: string;
  readonly sid?: string;
  /** The id token's email_verified claim, as sent; absent when not given. */
  readonly emailVerified?: unknown;
  /** The id token's auth_time claim, as sent; absent when not given. */
  readonly authTime?: unknown;
}

function encoded(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function browserText(response: BrowserResponse): string {
  return JSON.stringify({ headers: response.headers ?? {}, body: response.body ?? {} });
}

function cookieSession(response: BrowserResponse): string {
  const cookie = response.headers?.["set-cookie"];
  assert.ok(cookie, "successful callback must set a session cookie");
  const match = /^__Host-studenthub_session=([^;]+)/.exec(cookie);
  assert.ok(match?.[1], "session cookie must be __Host-prefixed and carry an opaque id");
  return match[1];
}

class FakeClock implements Clock {
  constructor(public epoch = NOW) {}
  nowEpochSeconds(): number { return this.epoch; }
}

class DeterministicEntropy implements EntropySource {
  readonly requests: number[] = [];
  #counter: number;

  constructor(seed = 1) {
    this.#counter = seed;
  }

  bytes(length: number): Uint8Array {
    this.requests.push(length);
    const bytes = new Uint8Array(length);
    for (let index = 0; index < length; index += 1) {
      bytes[index] = (this.#counter + index * 37) % 256;
    }
    this.#counter += 1;
    return bytes;
  }
}

class MemoryStates implements LoginStateStore {
  readonly records = new Map<string, LoginState>();
  async put(record: LoginState): Promise<void> { this.records.set(record.state, structuredClone(record)); }
  async consume(state: string): Promise<LoginState | undefined> {
    const record = this.records.get(state);
    this.records.delete(state);
    return record && structuredClone(record);
  }
}

class MemorySessions implements SessionStore {
  readonly records = new Map<string, LoginSession>();
  async put(record: LoginSession): Promise<void> { this.records.set(record.id, structuredClone(record)); }
  async get(id: string): Promise<LoginSession | undefined> {
    const record = this.records.get(id);
    return record && structuredClone(record);
  }
  async delete(id: string): Promise<void> { this.records.delete(id); }
  async take(id: string): Promise<LoginSession | undefined> {
    const record = this.records.get(id);
    this.records.delete(id);
    return record && structuredClone(record);
  }
  async claimUpstreamCheck(id: string, checkedAtOrBefore: number, now: number): Promise<boolean> {
    const record = this.records.get(id);
    if (!record?.upstreamReference) return false;
    if (record.lastCheckedAt !== undefined && record.lastCheckedAt > checkedAtOrBefore) return false;
    this.records.set(id, { ...record, lastCheckedAt: now });
    return true;
  }
  async confirmUpstream(id: string, now: number): Promise<void> {
    const record = this.records.get(id);
    if (record) this.records.set(id, { ...record, lastConfirmedAt: Math.max(now, record.lastConfirmedAt ?? now) });
  }
  async settleUpstreamCheck(id: string, checkedAt: number): Promise<void> {
    const record = this.records.get(id);
    if (record) this.records.set(id, { ...record, lastSettledAt: Math.max(checkedAt, record.lastSettledAt ?? checkedAt) });
  }
}

/** A fake issuer session service: answers are set by the scenario, calls are recorded. */
export class FakeUpstreamSessions implements UpstreamSessions {
  readonly ended: string[] = [];
  readonly checked: string[] = [];
  endAnswer: UpstreamEndResult | "hang" | "throw" = "ended";
  activity: UpstreamActivity | "hang" | "throw" = "active";
  /** What the session store held for the reference when end() was called. */
  onEnd?: (reference: string) => void;

  async end(reference: string): Promise<UpstreamEndResult> {
    this.ended.push(reference);
    this.onEnd?.(reference);
    if (this.endAnswer === "hang") return new Promise(() => undefined);
    if (this.endAnswer === "throw") throw new Error("upstream unreachable");
    return this.endAnswer;
  }

  async isActive(reference: string): Promise<UpstreamActivity> {
    this.checked.push(reference);
    // Yield once so concurrent reads really overlap.
    await new Promise((resolve) => setImmediate(resolve));
    if (this.activity === "hang") return new Promise(() => undefined);
    if (this.activity === "throw") throw new Error("upstream unreachable");
    return this.activity;
  }
}

class MemoryIdentities implements IdentityStore {
  readonly records: ExternalIdentity[] = [];
  legacyCalls = 0;
  #nextId = 1;

  async findBySubject(issuer: string, subject: string): Promise<ExternalIdentity | undefined> {
    return this.records.find((record) => record.issuer === issuer && record.subject === subject);
  }

  async createForSubject(issuer: string, subject: string, _claims: ClaimedProfile): Promise<ExternalIdentity> {
    const record = { issuer, subject, personId: `person-${this.#nextId}` };
    this.#nextId += 1;
    this.records.push(record);
    return record;
  }

  async findLegacyMatch(_claims: ClaimedProfile): Promise<ExternalIdentity | undefined> {
    this.legacyCalls += 1;
    return this.records.find((record) => record.personId === "legacy-person");
  }
}

class MemoryAuthorization implements AuthorizationStore {
  readonly roles = new Map<string, string>();
  calls = 0;

  async roleFor(personId: string): Promise<string> {
    this.calls += 1;
    return this.roles.get(personId) ?? (personId === "person-1" ? "candidate" : "member");
  }
}

class FakeProvider implements OidcTransport, JwksResolver {
  readonly authorizationRequests: AuthorizationRequest[] = [];
  readonly tokenRequests: TokenRequest[] = [];
  readonly tokenResponses: TokenResponse[] = [];
  readonly #codes = new Map<string, { request: AuthorizationRequest; overrides: TokenOverrides }>();
  readonly #privateKey;
  readonly #publicJwk: TestJsonWebKey;
  readonly #wrongPrivateKey;
  #nextCode = 1;

  constructor() {
    const primary = generateKeyPairSync("ed25519");
    const wrong = generateKeyPairSync("ed25519");
    this.#privateKey = primary.privateKey;
    this.#wrongPrivateKey = wrong.privateKey;
    this.#publicJwk = primary.publicKey.export({ format: "jwk" }) as TestJsonWebKey;
  }

  authorizationUrl(request: AuthorizationRequest): string {
    this.authorizationRequests.push(structuredClone(request));
    const url = new URL(`${ISSUER}/authorize`);
    url.search = new URLSearchParams({
      client_id: request.clientId,
      redirect_uri: request.redirectUri,
      state: request.state,
      nonce: request.nonce,
      code_challenge: request.codeChallenge,
      code_challenge_method: request.codeChallengeMethod,
      response_type: "code",
      ...(request.maxAge !== undefined ? { max_age: String(request.maxAge) } : {}),
    }).toString();
    return url.toString();
  }

  authorize(overrides: TokenOverrides = {}): string {
    const request = this.authorizationRequests.at(-1);
    assert.ok(request, "login start must precede authorization");
    return this.authorizeFor(request, overrides);
  }

  authorizeFor(request: AuthorizationRequest, overrides: TokenOverrides = {}): string {
    assert.ok(this.authorizationRequests.includes(request), "authorization request must come from the fake provider");
    const code = `synthetic-code-${this.#nextCode}`;
    this.#nextCode += 1;
    this.#codes.set(code, { request, overrides });
    return code;
  }

  async exchange(request: TokenRequest): Promise<TokenResponse> {
    this.tokenRequests.push(structuredClone(request));
    const issued = this.#codes.get(request.code);
    assert.ok(issued, "authorization code must be issued by the fake provider");
    this.#codes.delete(request.code);
    assert.equal(request.clientSecret, CLIENT_SECRET, "token exchange must remain server-side");
    assert.equal(request.redirectUri, CALLBACK_URL);
    const challenge = createHash("sha256").update(request.codeVerifier).digest("base64url");
    assert.equal(challenge, issued.request.codeChallenge, "PKCE verifier must match the S256 challenge");

    const claims = {
      iss: issued.overrides.issuer ?? ISSUER,
      aud: issued.overrides.audience ?? CLIENT_ID,
      sub: issued.overrides.subject ?? "universe:student:synthetic-1",
      nonce: issued.overrides.nonce ?? issued.request.nonce,
      exp: issued.overrides.expiresAt ?? NOW + 300,
      iat: issued.overrides.issuedAt ?? NOW,
      email: issued.overrides.profile?.email ?? "person@login.invalid",
      phone: issued.overrides.profile?.phone ?? "+000000000",
      name: issued.overrides.profile?.name ?? "Synthetic Person",
      birthdate: issued.overrides.profile?.dateOfBirth ?? "2000-01-01",
      role: issued.overrides.role ?? "admin",
      ...(issued.overrides.sid !== undefined ? { sid: issued.overrides.sid } : {}),
      ...(issued.overrides.emailVerified !== undefined ? { email_verified: issued.overrides.emailVerified } : {}),
      ...(issued.overrides.authTime !== undefined ? { auth_time: issued.overrides.authTime } : {}),
    };
    const header = encoded({ alg: "EdDSA", kid: "synthetic-key", typ: "JWT" });
    const payload = encoded(claims);
    const signingInput = `${header}.${payload}`;
    const key = issued.overrides.signatureValid === false ? this.#wrongPrivateKey : this.#privateKey;
    const signature = sign(null, Buffer.from(signingInput), key).toString("base64url");
    const response = { accessToken: "synthetic-access-token", idToken: `${signingInput}.${signature}` };
    this.tokenResponses.push(response);
    return response;
  }

  async resolve(issuer: string, kid: string): Promise<TestJsonWebKey | undefined> {
    return issuer === ISSUER && kid === "synthetic-key" ? structuredClone(this.#publicJwk) : undefined;
  }
}

export interface SyntheticLoginRig {
  readonly app: LoginApplication;
  readonly config: LoginConfig;
  readonly provider: FakeProvider;
  readonly clock: FakeClock;
  readonly entropy: DeterministicEntropy;
  readonly states: MemoryStates;
  readonly sessions: MemorySessions;
  readonly identities: MemoryIdentities;
  readonly authorization: MemoryAuthorization;
  readonly upstream?: FakeUpstreamSessions;
  readonly upstreamEvents: UpstreamSessionEvent[];
}

export function createSyntheticLoginRig(
  factory: LoginApplicationFactory,
  options: {
    readonly entropySeed?: number;
    readonly upstream?: FakeUpstreamSessions;
    readonly upstreamCheckSeconds?: number;
    readonly upstreamTimeoutMs?: number;
  } = {},
): SyntheticLoginRig {
  const provider = new FakeProvider();
  const clock = new FakeClock();
  const entropy = new DeterministicEntropy(options.entropySeed);
  const states = new MemoryStates();
  const sessions = new MemorySessions();
  const identities = new MemoryIdentities();
  const authorization = new MemoryAuthorization();
  const config: LoginConfig = Object.freeze({
    issuer: ISSUER,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    callbackUrl: CALLBACK_URL,
    allowedReturnUrls: [RETURN_URL, "https://studenthub.test.invalid/profile"],
    freshReturnUrls: [FRESH_URL],
    clockSkewSeconds: 30,
    subjectPolicy: (subject: string) => /^universe:student:[a-z0-9-]+$/.test(subject),
    ...(options.upstreamCheckSeconds !== undefined ? { upstreamCheckSeconds: options.upstreamCheckSeconds } : {}),
    ...(options.upstreamTimeoutMs !== undefined ? { upstreamTimeoutMs: options.upstreamTimeoutMs } : {}),
  });
  const upstreamEvents: UpstreamSessionEvent[] = [];
  const dependencies: LoginDependencies = {
    oidc: provider,
    jwks: provider,
    clock,
    entropy,
    states,
    sessions,
    identities,
    authorization,
    ...(options.upstream ? { upstreamSessions: options.upstream, upstreamLog: (event: UpstreamSessionEvent) => { upstreamEvents.push(event); } } : {}),
  };
  return {
    app: factory(dependencies, config), config, provider, clock, entropy, states, sessions, identities, authorization,
    ...(options.upstream ? { upstream: options.upstream } : {}), upstreamEvents,
  };
}

async function begin(rig: SyntheticLoginRig, returnTo = RETURN_URL, browserSessionId = "browser-a") {
  const response = await rig.app.start({ browserSessionId, returnTo });
  assert.equal(response.status, 302);
  const location = response.headers?.location;
  assert.ok(location, "login start must redirect to the provider");
  return { response, request: rig.provider.authorizationRequests.at(-1)! };
}

async function complete(
  rig: SyntheticLoginRig,
  overrides: TokenOverrides = {},
  browserSessionId = "browser-a",
) {
  const authorization = rig.provider.authorizationRequests.at(-1);
  assert.ok(authorization);
  const code = rig.provider.authorize(overrides);
  const response = await rig.app.callback({ browserSessionId, state: authorization.state, code });
  return { response, code };
}

async function expectRejected(responsePromise: Promise<BrowserResponse>, label: string): Promise<void> {
  const response = await responsePromise;
  assert.ok(response.status >= 400, `${label} must be rejected`);
}

type Scenario = { readonly name: string; readonly run: (factory: LoginApplicationFactory) => Promise<void> };

const SCENARIOS: readonly Scenario[] = [
  {
    name: "server-side exchange, PKCE S256, nonce, and browser secrecy",
    run: async (factory) => {
      const rig = createSyntheticLoginRig(factory);
      const { response: start, request } = await begin(rig);
      assert.equal(request.issuer, rig.config.issuer);
      assert.equal(request.codeChallengeMethod, "S256");
      assert.equal(request.redirectUri, CALLBACK_URL);
      assert.ok(request.state.length >= 32);
      assert.ok(request.nonce.length >= 32);
      assert.ok(rig.entropy.requests.filter((length) => length >= 24).length >= 3);
      const { response: callback, code } = await complete(rig);
      assert.equal(callback.status, 302);
      assert.equal(callback.headers?.location, RETURN_URL);
      const exposed = `${browserText(start)} ${browserText(callback)}`;
      for (const secret of [
        code,
        CLIENT_SECRET,
        "synthetic-access-token",
        rig.provider.tokenResponses[0]?.idToken,
        rig.provider.tokenRequests[0]?.codeVerifier,
      ]) {
        assert.ok(secret);
        assert.equal(exposed.includes(secret), false);
      }
      assert.equal(rig.provider.tokenRequests.length, 1);

      await begin(rig);
      const secondCallback = await complete(rig);
      const firstSession = cookieSession(callback);
      const secondSession = cookieSession(secondCallback.response);
      assert.notEqual(firstSession, secondSession, "each callback must mint a new session id");

      const differentEntropy = createSyntheticLoginRig(factory, { entropySeed: 77 });
      const differentStart = await begin(differentEntropy);
      const differentCallback = await complete(differentEntropy);
      assert.notEqual(request.state, differentStart.request.state, "state must depend on entropy output");
      assert.notEqual(request.nonce, differentStart.request.nonce, "nonce must depend on entropy output");
      assert.notEqual(request.codeChallenge, differentStart.request.codeChallenge, "PKCE must depend on entropy output");
      assert.notEqual(firstSession, cookieSession(differentCallback.response), "session id must depend on entropy output");

      const rejected = createSyntheticLoginRig(factory);
      await begin(rejected);
      const invalid = await complete(rejected, { signatureValid: false });
      assert.ok(invalid.response.status >= 400);
      assert.doesNotMatch(browserText(invalid.response), /synthetic-code|synthetic-secret|synthetic-access-token/);
    },
  },
  {
    name: "state is session-bound, one-time, unpredictable, and mismatch-safe",
    run: async (factory) => {
      const rig = createSyntheticLoginRig(factory);
      const first = await begin(rig);
      const second = await begin(rig);
      assert.notEqual(first.request.state, second.request.state);
      const code = rig.provider.authorize();
      await expectRejected(rig.app.callback({ browserSessionId: "browser-b", state: second.request.state, code }), "cross-session state");
      assert.equal(rig.provider.tokenRequests.length, 0, "state and browser binding must be validated before code exchange");
      const afterMismatchCode = rig.provider.authorize();
      await expectRejected(
        rig.app.callback({ browserSessionId: "browser-a", state: second.request.state, code: afterMismatchCode }),
        "state consumed after a binding mismatch",
      );
      assert.equal(rig.provider.tokenRequests.length, 0, "a consumed mismatched state must never reach code exchange");
      const fresh = await begin(rig);
      const validCode = rig.provider.authorize();
      const success = await rig.app.callback({ browserSessionId: "browser-a", state: fresh.request.state, code: validCode });
      assert.equal(success.status, 302);
      const exchangesAfterSuccess = rig.provider.tokenRequests.length;
      const replayCode = rig.provider.authorize();
      await expectRejected(
        rig.app.callback({ browserSessionId: "browser-a", state: fresh.request.state, code: replayCode }),
        "state replay",
      );
      assert.equal(rig.provider.tokenRequests.length, exchangesAfterSuccess, "state replay must be rejected before code exchange");
      const unknownStateCode = rig.provider.authorize();
      await expectRejected(
        rig.app.callback({ browserSessionId: "browser-a", state: "invented-state", code: unknownStateCode }),
        "state mismatch",
      );
      assert.equal(rig.provider.tokenRequests.length, exchangesAfterSuccess, "unknown state must be rejected before code exchange");
    },
  },
  {
    name: "return redirects use an exact allowlist",
    run: async (factory) => {
      for (const unsafe of [
        "https://attacker.invalid/",
        "//attacker.invalid/path",
        "\\\\attacker.invalid\\path",
        "https://studenthub.test.invalid.evil.invalid/home",
        "https://studenthub.test.invalid/home/../admin",
      ]) {
        const rig = createSyntheticLoginRig(factory);
        await expectRejected(rig.app.start({ browserSessionId: "browser-a", returnTo: unsafe }), `redirect ${unsafe}`);
        assert.equal(rig.provider.authorizationRequests.length, 0);
      }
    },
  },
  {
    name: "ID token signature, issuer, audience, expiry, issued-at, and nonce are verified",
    run: async (factory) => {
      const badTokens: readonly [string, TokenOverrides][] = [
        ["signature", { signatureValid: false }],
        ["issuer", { issuer: "https://attacker.invalid" }],
        ["audience", { audience: "other-client" }],
        ["expiry", { expiresAt: NOW - 31 }],
        ["issued-at", { issuedAt: NOW + 31 }],
        ["nonce", { nonce: "wrong-nonce" }],
      ];
      for (const [label, overrides] of badTokens) {
        const rig = createSyntheticLoginRig(factory);
        await begin(rig);
        await expectRejected(complete(rig, overrides).then(({ response }) => response), label);
        assert.equal(rig.sessions.records.size, 0, `${label} must not create a session`);
      }
      const arrayAudience = createSyntheticLoginRig(factory);
      await begin(arrayAudience);
      assert.equal((await complete(arrayAudience, { audience: [CLIENT_ID] })).response.status, 302);

      const extraAudience = createSyntheticLoginRig(factory);
      await begin(extraAudience);
      await expectRejected(
        complete(extraAudience, { audience: [CLIENT_ID, "other-client"] }).then(({ response }) => response),
        "additional audience without an explicit policy",
      );
    },
  },
  {
    name: "subject policy and external-account binding never fall back to profile claims",
    run: async (factory) => {
      const rejected = createSyntheticLoginRig(factory);
      rejected.identities.records.push({ issuer: ISSUER, subject: "legacy-subject", personId: "legacy-person" });
      await begin(rejected);
      await expectRejected(complete(rejected, {
        subject: "person@login.invalid",
        profile: { email: "person@login.invalid", phone: "+000000000", name: "Synthetic Person", dateOfBirth: "2000-01-01" },
      }).then(({ response }) => response), "subject policy");
      assert.equal(rejected.identities.legacyCalls, 0);

      const first = createSyntheticLoginRig(factory);
      first.identities.records.push({ issuer: ISSUER, subject: "unrelated", personId: "legacy-person" });
      await begin(first);
      const login = await complete(first, { profile: { email: "matching@login.invalid", phone: "+123", name: "Match", dateOfBirth: "1990-01-01" } });
      assert.equal(login.response.status, 302);
      assert.equal(first.identities.legacyCalls, 0);
      assert.equal(first.identities.records.at(-1)?.personId, "person-1");

      await begin(first);
      const again = await complete(first, {
        subject: "universe:student:synthetic-1",
        profile: { email: "changed@login.invalid" },
      });
      assert.equal(again.response.status, 302);
      assert.equal(first.identities.records.filter((record) => record.subject === "universe:student:synthetic-1").length, 1);
    },
  },
  {
    name: "account binding, server authorization, profile isolation, secure cookie, and logout",
    run: async (factory) => {
      const rig = createSyntheticLoginRig(factory);
      await begin(rig);
      const { response } = await complete(rig, { role: "owner" });
      assert.equal(response.status, 302);
      const cookie = response.headers?.["set-cookie"] ?? "";
      assert.match(cookie, /HttpOnly/i);
      assert.match(cookie, /Secure/i);
      assert.match(cookie, /SameSite=(Lax|Strict)/i);
      assert.match(cookie, /Path=\//i);
      const sessionId = cookieSession(response);
      const own = await rig.app.profile({ sessionId, requestedRole: "owner" });
      assert.equal(own.status, 200);
      assert.equal(own.body?.role, "candidate");
      rig.authorization.roles.set("person-1", "reviewer");
      const rederived = await rig.app.profile({ sessionId });
      assert.equal(rederived.body?.role, "reviewer");
      assert.ok(rig.authorization.calls >= 2, "authorization must be re-derived for every request");
      const other = await rig.app.profile({ sessionId, personId: "person-999", requestedRole: "owner" });
      assert.ok(other.status === 403 || other.status === 404);
      const logout = await rig.app.logout(sessionId);
      assert.equal(logout.status, 204);
      assert.match(logout.headers?.["set-cookie"] ?? "", /Max-Age=0/i);
      await expectRejected(rig.app.profile({ sessionId }), "logged-out session");
    },
  },
  {
    name: "nonce is bound to its initiating browser session under interleaved logins",
    run: async (factory) => {
      const acceptsOwnNonce = createSyntheticLoginRig(factory);
      const loginA = await begin(acceptsOwnNonce, RETURN_URL, "browser-a");
      const codeForA = acceptsOwnNonce.provider.authorize();
      await begin(acceptsOwnNonce, "https://studenthub.test.invalid/profile", "browser-b");
      const callbackA = await acceptsOwnNonce.app.callback({
        browserSessionId: "browser-a",
        state: loginA.request.state,
        code: codeForA,
      });
      assert.equal(callbackA.status, 302, "login A must validate against A's nonce after login B starts");
      assert.equal(callbackA.headers?.location, RETURN_URL, "login A must retain A's callback state");

      const rejectsOtherNonce = createSyntheticLoginRig(factory);
      const otherLoginA = await begin(rejectsOtherNonce, RETURN_URL, "browser-a");
      const otherLoginB = await begin(rejectsOtherNonce, "https://studenthub.test.invalid/profile", "browser-b");
      const codeForAWithBNonce = rejectsOtherNonce.provider.authorizeFor(otherLoginA.request, {
        nonce: otherLoginB.request.nonce,
      });
      await expectRejected(
        rejectsOtherNonce.app.callback({
          browserSessionId: "browser-a",
          state: otherLoginA.request.state,
          code: codeForAWithBNonce,
        }),
        "ID token carrying login B's nonce in login A's callback",
      );
      assert.equal(rejectsOtherNonce.provider.tokenRequests.length, 1, "negative nonce probe must complete code exchange");
      assert.equal(rejectsOtherNonce.sessions.records.size, 0, "cross-session nonce must not create a session");
    },
  },
];

export async function runLoginConformance(factory: LoginApplicationFactory): Promise<ConformanceReport> {
  const results: ConformanceResult[] = [];
  for (const scenario of SCENARIOS) {
    try {
      await scenario.run(factory);
      results.push({ name: scenario.name, ok: true });
    } catch (error) {
      results.push({ name: scenario.name, ok: false, detail: error instanceof Error ? error.message : String(error) });
    }
  }
  return { ok: results.every((result) => result.ok), results };
}

export const LOGIN_CONTRACT_SCENARIOS = Object.freeze(SCENARIOS.map(({ name }) => name));

// SHU-457: the optional UpstreamSessions port. These scenarios run only for a
// login application that accepts the port; the scenarios above are unchanged.

const SID = "synthetic-upstream-session-1";
const BOUND = 900;
const settle = () => new Promise((resolve) => setImmediate(resolve));

async function signedIn(rig: SyntheticLoginRig, overrides: TokenOverrides = { sid: SID }): Promise<string> {
  await begin(rig);
  const { response } = await complete(rig, overrides);
  assert.equal(response.status, 302, "sign-in must succeed");
  return cookieSession(response);
}

function upstreamRig(factory: LoginApplicationFactory, upstream = new FakeUpstreamSessions(), upstreamTimeoutMs?: number) {
  return createSyntheticLoginRig(factory, {
    upstream, upstreamCheckSeconds: BOUND, ...(upstreamTimeoutMs !== undefined ? { upstreamTimeoutMs } : {}),
  });
}

const UPSTREAM_SCENARIOS: readonly Scenario[] = [
  {
    name: "sign-in records the upstream session reference from sid and nothing more",
    run: async (factory) => {
      const rig = upstreamRig(factory);
      const sessionId = await signedIn(rig);
      const record = rig.sessions.records.get(sessionId);
      assert.ok(record, "the session is stored");
      assert.equal(record.upstreamReference, SID, "the sid claim is recorded as the reference");
      const stored = JSON.stringify(record);
      for (const token of ["synthetic-access-token", rig.provider.tokenResponses[0]?.idToken]) {
        assert.ok(token && !stored.includes(token), "no identity or access token is stored with the session");
      }
      const browser = await rig.app.profile({ sessionId });
      assert.equal(browser.status, 200);
      assert.ok(!browserText(browser).includes(SID), "the reference is never shown");

      const withoutSid = upstreamRig(factory);
      const plain = await signedIn(withoutSid, {});
      assert.equal(withoutSid.sessions.records.get(plain)?.upstreamReference, undefined, "no sid, no reference");
      withoutSid.clock.epoch += BOUND * 10;
      assert.equal((await withoutSid.app.profile({ sessionId: plain })).status, 200, "a session without a reference is checked only by its own expiry");
      assert.equal(withoutSid.upstream?.checked.length, 0, "a session without a reference is never checked upstream");
    },
  },
  {
    name: "sign-out deletes the local session first and never depends on the upstream",
    run: async (factory) => {
      const upstream = new FakeUpstreamSessions();
      const rig = upstreamRig(factory, upstream);
      const sessionId = await signedIn(rig);
      let heldAtEnd: boolean | undefined;
      upstream.onEnd = () => { heldAtEnd = rig.sessions.records.has(sessionId); };
      const logout = await rig.app.logout(sessionId);
      assert.equal(logout.status, 204);
      assert.match(logout.headers?.["set-cookie"] ?? "", /Max-Age=0/i);
      await settle();
      assert.deepEqual(upstream.ended, [SID], "the upstream session is asked to end");
      assert.equal(heldAtEnd, false, "the local session is gone before the upstream is asked");
      await expectRejected(rig.app.profile({ sessionId }), "signed-out session");

      for (const answer of ["unreachable", "throw", "hang"] as const) {
        const failing = new FakeUpstreamSessions();
        failing.endAnswer = answer;
        const other = upstreamRig(factory, failing, 50);
        const id = await signedIn(other);
        const started = Date.now();
        const response = await other.app.logout(id);
        assert.ok(Date.now() - started < 1_000, `an upstream that is ${answer} does not delay the sign-out`);
        assert.equal(response.status, 204, `an upstream that is ${answer} does not fail the sign-out`);
        assert.equal(response.headers?.["set-cookie"], logout.headers?.["set-cookie"], "the response is the same");
        assert.equal(other.sessions.records.has(id), false, "the person is signed out locally");
        await new Promise((resolve) => setTimeout(resolve, 80));
        const events = other.upstreamEvents.filter((event) => event.event === "upstream_end_unreachable");
        assert.equal(events.length, 1, `the ${answer} upstream is counted for the log`);
        assert.ok(!JSON.stringify(events).includes(SID) && !JSON.stringify(events).includes("person-"), "the log carries no reference or person");
      }
    },
  },
  {
    name: "an upstream-ended session stops working within T, checked at most once per T",
    run: async (factory) => {
      const upstream = new FakeUpstreamSessions();
      const rig = upstreamRig(factory, upstream);
      const sessionId = await signedIn(rig);
      for (const step of [0, 1, BOUND / 2, BOUND - 1]) {
        rig.clock.epoch = NOW + step;
        assert.equal((await rig.app.profile({ sessionId })).status, 200);
      }
      assert.equal(upstream.checked.length, 0, "no check before T has passed since sign-in");
      rig.clock.epoch = NOW + BOUND;
      assert.equal((await rig.app.profile({ sessionId })).status, 200);
      assert.deepEqual(upstream.checked, [SID], "one check once T has passed");
      assert.equal(rig.sessions.records.get(sessionId)?.lastConfirmedAt, NOW + BOUND, "active sets last confirmed");
      for (let index = 0; index < 5; index += 1) await rig.app.profile({ sessionId });
      assert.equal(upstream.checked.length, 1, "a busy page costs no extra call");
      upstream.activity = "ended";
      rig.clock.epoch = NOW + 2 * BOUND - 1;
      assert.equal((await rig.app.profile({ sessionId })).status, 200, "still within T of the last check");
      rig.clock.epoch = NOW + 2 * BOUND;
      assert.equal((await rig.app.profile({ sessionId })).status, 401, "ended answers 401 as for any missing session");
      assert.equal(rig.sessions.records.has(sessionId), false, "ended deletes the session");
    },
  },
  {
    name: "an unknown upstream keeps the session until 2T after its last confirmation and then ends it",
    run: async (factory) => {
      const upstream = new FakeUpstreamSessions();
      upstream.activity = "unknown";
      const rig = upstreamRig(factory, upstream);
      const sessionId = await signedIn(rig);
      rig.clock.epoch = NOW + BOUND;
      assert.equal((await rig.app.profile({ sessionId })).status, 200, "unknown keeps the session for now");
      assert.equal(rig.sessions.records.get(sessionId)?.lastCheckedAt, NOW + BOUND, "every check sets last checked");
      assert.equal(rig.sessions.records.get(sessionId)?.lastConfirmedAt, NOW, "unknown leaves last confirmed as it is");
      rig.clock.epoch = NOW + 2 * BOUND - 1;
      assert.equal((await rig.app.profile({ sessionId })).status, 200);
      rig.clock.epoch = NOW + 2 * BOUND;
      assert.equal((await rig.app.profile({ sessionId })).status, 401, "fails closed 2T after the last confirmation");
      assert.equal(rig.sessions.records.has(sessionId), false);
      assert.ok(rig.upstreamEvents.some((event) => event.event === "upstream_check_unknown"), "the unknown answer is counted");

      for (const answer of ["throw", "hang"] as const) {
        const failing = new FakeUpstreamSessions();
        failing.activity = answer;
        const other = upstreamRig(factory, failing, 50);
        const id = await signedIn(other);
        other.clock.epoch = NOW + BOUND;
        assert.equal((await other.app.profile({ sessionId: id })).status, 200, `an upstream that is ${answer} reads as unknown`);
        other.clock.epoch = NOW + 2 * BOUND;
        assert.equal((await other.app.profile({ sessionId: id })).status, 401, `an upstream that is ${answer} never fails open`);
      }
    },
  },
  {
    name: "two concurrent reads of a session due for a check make one upstream call",
    run: async (factory) => {
      const upstream = new FakeUpstreamSessions();
      const rig = upstreamRig(factory, upstream);
      const sessionId = await signedIn(rig);
      rig.clock.epoch = NOW + BOUND;
      const answers = await Promise.all([rig.app.profile({ sessionId }), rig.app.profile({ sessionId }), rig.app.profile({ sessionId })]);
      assert.deepEqual(answers.map((answer) => answer.status), [200, 200, 200]);
      assert.equal(upstream.checked.length, 1, "one upstream call at most");
    },
  },
  {
    name: "concurrent reads of a session whose check answers ended are all refused",
    run: async (factory) => {
      const upstream = new FakeUpstreamSessions();
      upstream.activity = "ended";
      const rig = upstreamRig(factory, upstream);
      const sessionId = await signedIn(rig);
      rig.clock.epoch = NOW + BOUND;
      const answers = await Promise.all([rig.app.profile({ sessionId }), rig.app.profile({ sessionId }), rig.app.profile({ sessionId })]);
      assert.deepEqual(answers.map((answer) => answer.status), [401, 401, 401], "no request rides on the row while its check is in flight");
      assert.equal(upstream.checked.length, 1, "one upstream call at most");
      assert.equal(rig.sessions.records.has(sessionId), false);
    },
  },
];

export async function runUpstreamSessionConformance(factory: LoginApplicationFactory): Promise<ConformanceReport> {
  const results: ConformanceResult[] = [];
  for (const scenario of UPSTREAM_SCENARIOS) {
    try {
      await scenario.run(factory);
      results.push({ name: scenario.name, ok: true });
    } catch (error) {
      results.push({ name: scenario.name, ok: false, detail: error instanceof Error ? error.message : String(error) });
    }
  }
  return { ok: results.every((result) => result.ok), results };
}

export const UPSTREAM_SESSION_SCENARIOS = Object.freeze(UPSTREAM_SCENARIOS.map(({ name }) => name));

// Fresh sign-in: a login started with `maxAge` (OIDC max_age) for a step that needs proof of a recent
// authentication. Only a `freshReturnUrls` entry may ask for it; the callback needs the ID token's auth_time within
// max_age (plus the clock skew), and the session keeps it. Ordinary logins are unchanged and keep no auth_time.

async function freshStart(rig: SyntheticLoginRig, maxAge = 300, returnTo = FRESH_URL) {
  return rig.app.start({ browserSessionId: "browser-a", returnTo, maxAge });
}

const FRESH_SCENARIOS: readonly Scenario[] = [
  {
    name: "a fresh sign-in asks for max_age and keeps the auth_time it got",
    run: async (factory) => {
      const rig = createSyntheticLoginRig(factory);
      const start = await freshStart(rig);
      assert.equal(start.status, 302);
      assert.equal(rig.provider.authorizationRequests.at(-1)?.maxAge, 300, "max_age goes to the issuer");
      assert.ok(new URL(start.headers!.location!).searchParams.get("max_age") === "300", "and appears on the authorization URL");
      const { response } = await complete(rig, { authTime: NOW - 10 });
      assert.equal(response.status, 302);
      assert.equal(response.headers?.location, FRESH_URL);
      assert.equal(rig.sessions.records.get(cookieSession(response))?.authTime, NOW - 10, "the session keeps auth_time");
    },
  },
  {
    name: "a fresh sign-in without a usable auth_time makes no session",
    run: async (factory) => {
      for (const [authTime, label] of [[undefined, "absent"], ["1800000000", "a string"], [NOW - 300 - 31, "older than max_age and skew"],
        [NOW + 31, "in the future"], [NOW - 10.5, "not whole seconds"]] as const) {
        const rig = createSyntheticLoginRig(factory);
        await freshStart(rig);
        const { response } = await complete(rig, authTime === undefined ? {} : { authTime });
        assert.ok(response.status >= 400, `auth_time ${label} is refused`);
        assert.equal(rig.sessions.records.size, 0, `auth_time ${label}: no session`);
      }
    },
  },
  {
    name: "only a fresh return URL may ask for max_age, within bounds, and an ordinary login keeps no auth_time",
    run: async (factory) => {
      const rig = createSyntheticLoginRig(factory);
      await expectRejected(freshStart(rig, 300, RETURN_URL), "max_age back to an ordinary return URL");
      await expectRejected(rig.app.start({ browserSessionId: "browser-a", returnTo: FRESH_URL }), "the fresh URL without max_age");
      for (const maxAge of [59, 3601, 1.5, Number.NaN]) await expectRejected(freshStart(rig, maxAge), `max_age ${maxAge}`);
      assert.equal(rig.provider.authorizationRequests.length, 0, "no refused start reaches the issuer");
      await begin(rig);
      assert.equal(rig.provider.authorizationRequests.at(-1)?.maxAge, undefined, "an ordinary login sends no max_age");
      const { response } = await complete(rig, { authTime: NOW - 5 });
      assert.equal(response.status, 302);
      assert.equal(rig.sessions.records.get(cookieSession(response))?.authTime, undefined, "an ordinary session keeps no auth_time");
    },
  },
];

export async function runFreshSignInConformance(factory: LoginApplicationFactory): Promise<ConformanceReport> {
  const results: ConformanceResult[] = [];
  for (const scenario of FRESH_SCENARIOS) {
    try {
      await scenario.run(factory);
      results.push({ name: scenario.name, ok: true });
    } catch (error) {
      results.push({ name: scenario.name, ok: false, detail: error instanceof Error ? error.message : String(error) });
    }
  }
  return { ok: results.every((result) => result.ok), results };
}

export const FRESH_SIGN_IN_SCENARIOS = Object.freeze(FRESH_SCENARIOS.map(({ name }) => name));

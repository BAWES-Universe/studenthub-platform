import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { PostgresLoginStore } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row U-02, Universe sign-in (served at /login/universe and /login/callback). It
// is not release verification: the row stays "built" until the separate release check signs it off. StudentHub's side only:
// the issuer is answered in-process (its token and JWKS endpoints), and nothing in any Universe repository is used or changed.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, login state, sessions and identities in PostgreSQL)
// runs over a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server, proven new and
// empty, migrated, used by every fixture write, the login store and the gateway, and dropped afterwards. A browser starts at
// /login/universe and is sent to the issuer with state, nonce and an S256 code challenge; the in-process issuer answers the
// token request only for the matching code verifier, client and redirect URI, with an ES256 ID token signed by the key its
// JWKS publishes. The callback creates a new person for a new subject (never claiming an existing person by email), records
// the issuer's email answer, sets a session cookie and returns to the allowed URL; the same subject signs in again as the
// same person; a callback works once. An unlisted return URL, a callback from another browser, a replayed callback, a wrong
// nonce, audience or signature, an expired token and a subject that is not an email are refused, and those refusals leave
// the tables in COMPARED unchanged (login_states is not compared: starting a sign-in writes it and a callback consumes it).

const BASE_URL = process.env.DATABASE_URL ?? "";
const ORIGIN = "https://studenthub.test.invalid";
const ISSUER = "https://identity.test.invalid/";
const AUTHORIZE = "https://identity.test.invalid/authorize";
const TOKEN = "https://identity.test.invalid/token";
const JWKS = "https://identity.test.invalid/jwks";
const CLIENT = "synthetic-client", SECRET = "synthetic-secret";
const CALLBACK = `${ORIGIN}/login/callback`;
const RETURN = [`${ORIGIN}/profile`, `${ORIGIN}/workspace`] as const;
const KID = "u02-key";
const COMPARED = ["principals", "external_identities", "login_sessions", "principal_email_verifications"] as const;
const TAG = randomUUID().slice(0, 8);

let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, logins: PostgresLoginStore | undefined;
const issuerKey = generateKeyPairSync("ec", { namedCurve: "P-256" });
const strangerKey = generateKeyPairSync("ec", { namedCurve: "P-256" });
const existing = `u02-existing-${randomUUID()}`;

/** Row count and an order-independent hash of each table in COMPARED. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of COMPARED) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}

before(async () => {
  if (!BASE_URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail.
  db = await isolatedImportDatabase(BASE_URL, "u02", (drop) => { dropDb = drop; }, "access_acceptance_");
  pool = db.pool;
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM principals) AS p, (SELECT count(*)::int FROM external_identities) AS i, (SELECT count(*)::int FROM login_sessions) AS s")).rows,
    [{ p: 0, i: 0, s: 0 }], "the suite's own database starts with no person, identity or session");
  // A person already in StudentHub whose email is the same as a new subject: a first sign-in must not claim them.
  await pool.query("INSERT INTO principals(id,display_name,email) VALUES($1,'Existing Person',$2)", [existing, `noor.${TAG}@universe.test.invalid`]);
});
after(async () => {
  // Close the login store's pool, then drop the suite's own database (which ends its pool), even if the first step fails.
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

interface Grant { readonly challenge: string; readonly claims: Record<string, unknown>; readonly key: KeyObject }
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
function idToken(claims: Record<string, unknown>, key: KeyObject): string {
  const input = `${b64({ alg: "ES256", kid: KID, typ: "JWT" })}.${b64(claims)}`;
  return `${input}.${sign("sha256", Buffer.from(input), { key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}

/**
 * The gateway, with the issuer answered in-process. The JWKS publishes one ES256 key. The token endpoint answers a code the
 * test has granted, and only when the client, secret, redirect URI and the S256 hash of the code verifier all match;
 * anything else gets 400. Any other request to the issuer fails.
 */
async function gateway(t: TestContext) {
  const grants = new Map<string, Grant>();
  const tokenRequests: URLSearchParams[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | globalThis.URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof globalThis.URL ? input.href : input.url;
    if (url === JWKS) return Response.json({ keys: [{ ...issuerKey.publicKey.export({ format: "jwk" }), kid: KID, alg: "ES256", use: "sig" }] });
    if (url === TOKEN) {
      const body = new URLSearchParams(String(init?.body ?? ""));
      tokenRequests.push(body);
      const grant = grants.get(body.get("code") ?? "");
      const verifier = body.get("code_verifier") ?? "";
      if (!grant || init?.method !== "POST" || body.get("grant_type") !== "authorization_code" || body.get("client_id") !== CLIENT || body.get("client_secret") !== SECRET
        || body.get("redirect_uri") !== CALLBACK || createHash("sha256").update(verifier).digest("base64url") !== grant.challenge) return Response.json({ error: "invalid_grant" }, { status: 400 });
      grants.delete(body.get("code")!);
      return Response.json({ access_token: `access-${randomUUID()}`, id_token: idToken(grant.claims, grant.key), token_type: "Bearer" });
    }
    if (url.startsWith(ISSUER)) return new Response(null, { status: 500 });
    return real(input, init);
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = real; });
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(db!.url), OIDC_ISSUER: ISSUER, OIDC_CLIENT_ID: CLIENT, OIDC_CLIENT_SECRET: SECRET, OIDC_CALLBACK_URL: CALLBACK,
    OIDC_AUTHORIZATION_URL: AUTHORIZE, OIDC_TOKEN_URL: TOKEN, OIDC_JWKS_URL: JWKS, LOGIN_ALLOWED_RETURN_URLS: RETURN.join(","),
  };
  const saved = process.env.OPERATOR_READER_PAGES;
  delete process.env.OPERATOR_READER_PAGES;
  let runtime;
  try { runtime = createRuntimeLoginFromEnv(env)!; } finally { if (saved !== undefined) process.env.OPERATOR_READER_PAGES = saved; }
  const login = runtime;
  t.after(() => login.close());
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const call = (path: string, cookie?: string) => real(base + path, { redirect: "manual", headers: { accept: "text/html", ...(cookie ? { cookie } : {}) } });

  /** Starts a sign-in as a browser: the redirect to the issuer, its parameters and the browser cookie. */
  async function start(returnTo: string = RETURN[0]) {
    const res = await call(`/login/universe?return_to=${encodeURIComponent(returnTo)}`);
    assert.equal(res.status, 302, "start: status");
    const location = new URL(res.headers.get("location") ?? "");
    const browser = /^(__Host-studenthub_browser=[A-Za-z0-9_-]+);/.exec(res.headers.get("set-cookie") ?? "")?.[1];
    assert.ok(browser, "start: a browser cookie");
    return { location, browser, state: location.searchParams.get("state")!, nonce: location.searchParams.get("nonce")!, challenge: location.searchParams.get("code_challenge")! };
  }
  /** The issuer grants a code for this sign-in, with these claims (signed by the published key unless told otherwise). */
  function grant(flow: { nonce: string; challenge: string }, claims: Record<string, unknown> = {}, key: KeyObject = issuerKey.privateKey): string {
    const now = Math.floor(Date.now() / 1000), code = `code-${randomUUID()}`;
    grants.set(code, { challenge: flow.challenge, key, claims: { iss: ISSUER, aud: CLIENT, iat: now, exp: now + 300, nonce: flow.nonce, ...claims } });
    return code;
  }
  const callback = (state: string, code: string, cookie?: string) => call(`/login/callback?state=${encodeURIComponent(state)}&code=${encodeURIComponent(code)}`, cookie);
  return { call, start, grant, callback, tokenRequests };
}
type Gateway = Awaited<ReturnType<typeof gateway>>;
const sessionOf = (res: Response) => /^__Host-studenthub_session=([A-Za-z0-9_-]{43});/.exec(res.headers.get("set-cookie") ?? "")?.[1];
const identityOf = async (subject: string) => (await pool.query<{ person_id: string }>("SELECT person_id FROM external_identities WHERE issuer = $1 AND subject = $2", [ISSUER, subject])).rows[0]?.person_id;

/** One full sign-in as `subject`; returns the person and the session. */
async function signIn(g: Gateway, subject: string, claims: Record<string, unknown>, returnTo: string = RETURN[0]): Promise<{ personId: string; session: string }> {
  const flow = await g.start(returnTo);
  const res = await g.callback(flow.state, g.grant(flow, { sub: subject, ...claims }), flow.browser);
  assert.equal(res.status, 302, "callback: status");
  assert.equal(res.headers.get("location"), returnTo, "callback: back to the asked return URL");
  const session = sessionOf(res);
  assert.ok(session, "callback: a session cookie");
  const personId = (await logins!.sessions.get(session))?.personId;
  assert.ok(personId, "callback: the session is live");
  return { personId, session };
}

test("U02_ACCEPT_FIRST a new subject is sent to the issuer with state, nonce and PKCE, and comes back as a new person with a session", async (t) => {
  const g = await gateway(t);
  const subject = `noor.${TAG}@universe.test.invalid`;
  const flow = await g.start();
  assert.equal(`${flow.location.origin}${flow.location.pathname}`, AUTHORIZE, "start: to the issuer's authorization endpoint");
  assert.deepEqual(Object.fromEntries([...flow.location.searchParams].filter(([k]) => !["state", "nonce", "code_challenge"].includes(k))),
    { client_id: CLIENT, redirect_uri: CALLBACK, response_type: "code", scope: "openid profile email", code_challenge_method: "S256" }, "start: the client, callback, code flow and S256");
  assert.match(flow.state, /^[A-Za-z0-9_-]{32,}$/, "start: an opaque state");
  assert.match(flow.nonce, /^[A-Za-z0-9_-]{32,}$/, "start: an opaque nonce");
  assert.notEqual(flow.state, flow.nonce, "start: state and nonce differ");
  const res = await g.callback(flow.state, g.grant(flow, { sub: subject, email: subject, email_verified: true, name: "Noor Saleh" }), flow.browser);
  assert.equal(res.status, 302, "callback: status");
  assert.equal(res.headers.get("location"), RETURN[0], "callback: back to the asked return URL");
  assert.match(res.headers.get("set-cookie") ?? "", /^__Host-studenthub_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; Secure; SameSite=Lax$/, "callback: a host-only, HttpOnly, Secure, Lax session cookie");
  assert.equal(g.tokenRequests.length, 1, "one token request");
  const personId = (await logins!.sessions.get(sessionOf(res)!))?.personId;
  assert.ok(personId && personId !== existing, "the new subject is a new person, not the existing person with the same email");
  assert.equal(await identityOf(subject), personId, "the subject is bound to that person");
  assert.deepEqual((await pool.query("SELECT display_name, email FROM principals WHERE id = $1", [personId])).rows, [{ display_name: "Noor Saleh", email: subject }], "the person carries the issuer's name and email");
  assert.deepEqual((await pool.query("SELECT email, verified, source FROM principal_email_verifications WHERE principal_id = $1", [personId])).rows,
    [{ email: subject, verified: true, source: "oidc" }], "the issuer's email answer is recorded");
  assert.deepEqual((await pool.query("SELECT display_name FROM principals WHERE id = $1", [existing])).rows, [{ display_name: "Existing Person" }], "the existing person is untouched");
});

test("U02_ACCEPT_RETURN the same subject signs in again as the same person, to another allowed return URL, with a new session", async (t) => {
  const g = await gateway(t);
  const subject = `huda.${TAG}@universe.test.invalid`;
  const first = await signIn(g, subject, { email: subject, name: "Huda Ali" });
  const people = (await pool.query("SELECT count(*)::int AS n FROM principals")).rows[0].n;
  const second = await signIn(g, subject, { email: subject, name: "Huda Ali" }, RETURN[1]);
  assert.equal(second.personId, first.personId, "the same person");
  assert.notEqual(second.session, first.session, "a new session");
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM principals")).rows[0].n, people, "no new person");
  assert.ok(await logins!.sessions.get(first.session), "the first session still works");
});

test("U02_ACCEPT_REJECTED unlisted return URLs, another browser, a wrong nonce, audience or signature, an expired token and a non-email subject are refused and change nothing", async (t) => {
  const g = await gateway(t);
  const subject = `rami.${TAG}@universe.test.invalid`;
  const before = await snapshot();
  const refused = async (label: string, res: Response) => {
    assert.equal(res.status, 400, `${label}: status`);
    assert.equal(res.headers.get("set-cookie"), null, `${label}: no cookie`);
    assert.equal(res.headers.get("location"), null, `${label}: no redirect`);
  };
  await refused("an unlisted return URL", await g.call(`/login/universe?return_to=${encodeURIComponent("https://elsewhere.test.invalid/profile")}`));
  await refused("no return URL", await g.call("/login/universe"));

  const stolen = await g.start();
  const other = await g.start();
  await refused("another browser", await g.callback(stolen.state, g.grant(stolen, { sub: subject }), other.browser));
  await refused("the same state after another browser used it", await g.callback(stolen.state, g.grant(stolen, { sub: subject }), stolen.browser));

  for (const [label, claims, key] of [
    ["a wrong nonce", { sub: subject, nonce: "not-the-nonce" }, issuerKey.privateKey],
    ["a wrong audience", { sub: subject, aud: "another-client" }, issuerKey.privateKey],
    ["a token signed by another key", { sub: subject }, strangerKey.privateKey],
    ["an expired token", { sub: subject, iat: Math.floor(Date.now() / 1000) - 3600, exp: Math.floor(Date.now() / 1000) - 600 }, issuerKey.privateKey],
    ["a subject that is not an email", { sub: `rami-${TAG}` }, issuerKey.privateKey],
  ] as const) {
    const flow = await g.start();
    await refused(label, await g.callback(flow.state, g.grant(flow, claims, key), flow.browser));
  }
  await refused("no browser cookie", await g.callback((await g.start()).state, "code"));
  assert.deepEqual(await snapshot(), before, "refused sign-ins: principals, external_identities, login_sessions and principal_email_verifications unchanged");
});

test("U02_ACCEPT_REPLAY a callback signs in once; the same state again is refused and writes nothing", async (t) => {
  const g = await gateway(t);
  const subject = `lina.${TAG}@universe.test.invalid`;
  const flow = await g.start();
  const once = await g.callback(flow.state, g.grant(flow, { sub: subject }), flow.browser);
  assert.equal(once.status, 302, "the first callback: status");
  const before = await snapshot();
  const again = await g.callback(flow.state, g.grant(flow, { sub: subject }), flow.browser);
  assert.equal(again.status, 400, "a replayed callback: status");
  assert.equal(again.headers.get("set-cookie"), null, "a replayed callback: no cookie");
  assert.deepEqual(await snapshot(), before, "a replayed callback: principals, external_identities, login_sessions and principal_email_verifications unchanged");
});

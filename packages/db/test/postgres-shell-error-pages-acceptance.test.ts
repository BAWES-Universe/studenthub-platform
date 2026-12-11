import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { ERROR_KINDS, errorPage } from "../../../apps/gateway/src/shell/error-pages.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row U-07, the shared failure states (/error/<kind>, the gateway's
// not-found wildcard and its unhandled-failure page). It is not release verification: the row stays "built" until the
// separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// synthetic PostgreSQL fixture. A signed-in person, a signed-out visitor and a visitor with an unknown session open each
// failure page and must get the same bytes, with nothing about the account. Refusals (other methods, unknown kinds,
// routes that hide a refusal as a missing page) must answer exactly like the wildcard and change nothing stored.

const BASE_URL = process.env.DATABASE_URL ?? "";
/** This run's own database (helpers/isolated-import-database), set in before(); every connection uses only it. */
let URL = "";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
const ROOT = "root";
const ORIGIN = "https://studenthub.test.invalid";
const TAG = `erracc-${randomUUID().slice(0, 8)}`;
// Names take letters only, so the run's word is the tag spelled in letters.
const WORD = `W${TAG.slice(7).replace(/[0-9]/g, d => "ghijklmnop"[Number(d)]!)}`;
const STATUS = { "not-found": 404, server: 200, "app-error": 200, offline: 200 } as const;
const CODE = { "not-found": "not_found", server: "service_unavailable", "app-error": "app_error", offline: "offline" } as const;
// The page wording is pinned here as well as compared with errorPage(), so a change to the shared pages is noticed.
const TITLE = { "not-found": "We can’t find that page.", server: "StudentHub isn’t responding right now.", "app-error": "Something went wrong on this page.", offline: "You seem to be offline." } as const;
const NOT_FOUND_JSON = '{"ok":false,"error":"not_found"}';

type Persona = "noor" | "unknown" | null;
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore;
let noor = "", noorSession = "", unknownSession = "";
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

before(async () => {
  if (!BASE_URL) throw Error("DATABASE_URL is required to run the db suite");
  // The suite runs in a database of its own on the DATABASE_URL server. The drop is registered the moment it exists,
  // before anything else can fail; the helper proves the pool reaches that new, empty database before it migrates, and
  // every fixture write, the login store and the gateway use only its exact URL.
  db = await isolatedImportDatabase(BASE_URL, "u07", (drop) => { dropDb = drop; }, "errors_acceptance_");
  pool = db.pool;
  URL = db.own(db.url);
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(URL) });
  if (!(await pool.query("SELECT 1 FROM organizations WHERE id = $1", [ROOT])).rowCount) await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  noor = `${TAG}-noor-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id: noor, pbuuids: [], email: `${noor}@example.invalid` }));
  await pool.query("INSERT INTO person_profiles (principal_id, display_name, display_name_written_at) VALUES ($1, $2, now())", [noor, `Noor ${WORD}`]);
  noorSession = token(); await logins.sessions.put({ id: noorSession, personId: noor });
  unknownSession = token();
});
after(async () => {
  // Close the login store, then drop the suite's own database (which ends its pool), even if the close fails.
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

/**
 * The gateway over this run's own database; with `unreachable`, over a URL for the same database name on a port where no
 * PostgreSQL listens (127.0.0.1:1), so every query fails and nothing anywhere can be read or written.
 */
async function gateway(t: TestContext, unreachable = false) {
  const own = db!.own(URL), dead = new globalThis.URL(own);
  dead.hostname = "127.0.0.1"; dead.port = "1";
  // A host, hostaddr or port query parameter would override the address above and could reach a live database, so the
  // dead URL drops them. The normal URL is left exactly as it is.
  for (const key of ["host", "hostaddr", "port"]) dead.searchParams.delete(key);
  assert.deepEqual(["host", "hostaddr", "port"].filter((key) => dead.searchParams.has(key)), [], "the dead URL carries no address override");
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: unreachable ? dead.toString() : own, OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`,
  };
  const runtime = createRuntimeLoginFromEnv(env)!;
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  t.after(async () => { server.closeAllConnections(); server.close(); await runtime.close(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  return async (persona: Persona, path: string, { method = "GET", accept = "text/html", body }: { method?: string; accept?: string; body?: string } = {}) => {
    const session = persona === "noor" ? noorSession : persona === "unknown" ? unknownSession : "";
    const hasBody = body !== undefined && method !== "GET" && method !== "HEAD";
    const res = await fetch(base + path, { method, redirect: "manual",
      headers: { ...(accept ? { accept } : {}), ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}), origin: ORIGIN, "sec-fetch-site": "same-origin",
        ...(hasBody ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
      ...(hasBody ? { body } : {}) });
    return { status: res.status, headers: res.headers, text: await res.text() };
  };
}
type Call = Awaited<ReturnType<typeof gateway>>;
type Answer = Awaited<ReturnType<Call>>;

/** What is stored about the person: their session and profile must survive every failure page untouched. */
async function stored() {
  const sessions = (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM login_sessions WHERE person_id = $1", [noor])).rows[0]!.n;
  const profile = (await pool.query("SELECT display_name FROM person_profiles WHERE principal_id = $1", [noor])).rows[0] ?? null;
  // The suite's own database: any audit row appended after setup was written by a request here.
  const audits = (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM authorization_mutation_audit")).rows[0]!.n;
  return { sessions, profile, audits };
}
/** A failure page as a browser sees it: the kind's status, the shared page bytes, no caching and nothing personal. */
function isPage(answer: Answer, kind: typeof ERROR_KINDS[number], status: number, label: string) {
  assert.equal(answer.status, status, label);
  assert.equal(answer.headers.get("content-type"), "text/html; charset=utf-8", label);
  assert.equal(answer.headers.get("cache-control"), "no-store", label);
  assert.match(answer.headers.get("content-security-policy") ?? "", /^default-src 'none'/, label);
  assert.equal(answer.headers.get("set-cookie"), null, `${label} sets no cookie`);
  assert.equal(answer.text, errorPage(kind).html, label);
  assert.ok(answer.text.includes(`<title>${TITLE[kind]} · StudentHub</title>`) && answer.text.includes(`<h1>${TITLE[kind]}</h1>`), `${label} is the ${kind} page`);
  assert.equal(answer.text.match(/<h1>/g)?.length, 1, `${label} has one heading`);
  assert.doesNotMatch(answer.text, new RegExp(`${WORD}|${noor}|example\\.invalid|Sign out`), `${label} shows nothing about the account`);
}
/** The not-found answer for an API caller: the bytes the gateway has always sent. */
function isNotFoundJson(answer: Answer, label: string) {
  assert.equal(answer.status, 404, label);
  assert.equal(answer.headers.get("content-type"), "application/json", label);
  assert.equal(answer.text, NOT_FOUND_JSON, label);
}

test("ERRORS_ACCEPT_NORMAL every failure page is the same for a signed-in person and anyone else, as a page or JSON, and starting again resolves the person afresh", async (t) => {
  const call = await gateway(t);
  const start = await stored();
  assert.deepEqual({ ...start, audits: undefined }, { sessions: 1, profile: { display_name: `Noor ${WORD}` }, audits: undefined });

  // The person is really signed in: their profile carries the signed-in shell.
  const profile = await call("noor", "/profile");
  assert.equal(profile.status, 200);
  assert.ok(profile.text.includes("Sign out"), "the session resolves to a signed-in person");

  for (const kind of ERROR_KINDS) {
    // The page: the kind's status (a page someone was sent to is 200, not found stays 404), the same bytes for all three.
    const pages = [await call("noor", `/error/${kind}`), await call(null, `/error/${kind}`), await call("unknown", `/error/${kind}`)];
    for (const [i, page] of pages.entries()) isPage(page, kind, STATUS[kind], `${kind} as ${["noor", "signed out", "unknown session"][i]}`);
    assert.ok(pages[0]!.text.includes('<a class="button primary" href="/">Start again from StudentHub'), `${kind} offers a way back`);
    if (kind !== "not-found") assert.ok(pages[0]!.text.includes("If you were saving or sending something, check whether it went through before you try it again."), `${kind} says to check the last action`);

    // An API caller gets the kind's code, uncached, with the same status.
    const json = await call("noor", `/error/${kind}`, { accept: "application/json" });
    assert.equal(json.status, STATUS[kind], `${kind} JSON`);
    assert.equal(json.headers.get("content-type"), "application/json");
    assert.equal(json.headers.get("cache-control"), "no-store");
    assert.equal(json.headers.get("vary"), "Accept");
    assert.deepEqual(JSON.parse(json.text), { ok: false, error: CODE[kind] });

    // HEAD answers like GET, with no body.
    const head = await call("noor", `/error/${kind}`, { method: "HEAD" });
    assert.equal(head.status, STATUS[kind], `${kind} HEAD`);
    assert.equal(head.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(head.text, "");
  }
  // The four pages are distinct.
  assert.equal(new Set(ERROR_KINDS.map(kind => errorPage(kind).html)).size, 4);

  // A query string is never echoed.
  isPage(await call("noor", `/error/server?next=<script>${WORD}</script>`), "server", 200, "a query string");

  // Starting again from "/" resolves the person afresh, and they are still signed in.
  const landing = await call("noor", "/");
  assert.equal(landing.status, 200);
  assert.equal((await call("noor", "/profile")).status, 200, "the session survives every failure page");
  assert.deepEqual(await stored(), start, "opening failure pages stores nothing");
});

test("ERRORS_ACCEPT_DENIED other methods, unknown kinds, the wildcard, refusals hidden as missing pages and a real failure all answer with the shared pages and change nothing", async (t) => {
  const call = await gateway(t);
  const start = await stored();
  const notFound = errorPage("not-found").html;

  // Other methods on a failure page are refused with 405 and the allowed methods, for anyone.
  for (const persona of ["noor", null] as const) for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
    const refused = await call(persona, "/error/server", { method, body: "x=1" });
    assert.equal(refused.status, 405, `${method} as ${persona ?? "signed out"}`);
    assert.equal(refused.headers.get("allow"), "GET, HEAD");
    assert.equal(refused.text, "");
  }

  // An unknown, encoded, differently cased or deeper kind is the not-found page.
  for (const path of ["/error/whatever", "/error/SERVER", "/error/%73erver", "/error/server/extra", "/error/", "/error"]) {
    isPage(await call("noor", path), "not-found", 404, path);
    isNotFoundJson(await call("noor", path, { accept: "application/json" }), `${path} JSON`);
  }

  // The wildcard: the same page for every method and every visitor, the request never echoed; API callers keep their JSON.
  for (const persona of ["noor", "unknown", null] as const) for (const method of ["GET", "POST", "PUT", "DELETE", "PATCH"]) {
    const path = `/no/such/${WORD}?q=<script>`;
    isPage(await call(persona, path, { method, ...(method === "GET" ? {} : { body: "x=1" }) }), "not-found", 404, `wildcard ${method} as ${persona ?? "signed out"}`);
    for (const accept of ["application/json", "*/*", ""]) isNotFoundJson(await call(persona, path, { method, accept, ...(method === "GET" ? {} : { body: "x=1" }) }), `wildcard ${method} ${accept || "no accept"}`);
  }

  // Refusals hidden as missing pages answer byte for byte like the wildcard: the staff people directory for a signed-in
  // person without a staff grant, and a field that cannot be edited, signed in or not. (The directory with no session
  // asks the visitor to sign in instead; that is the sign-in journey, not a hidden refusal.)
  for (const [persona, path] of [["noor", "/workspace/people"], ["noor", "/profile/edit/salary"], [null, "/profile/edit/salary"], ["unknown", "/profile/edit/salary"]] as const) {
    const hidden = await call(persona, path);
    assert.equal(hidden.status, 404, `${path} as ${persona ?? "signed out"}`);
    assert.equal(hidden.text, notFound, `${path} as ${persona ?? "signed out"} looks like an unknown path`);
    isNotFoundJson(await call(persona, path, { accept: "application/json" }), `${path} JSON as ${persona ?? "signed out"}`);
  }

  // A real failure: the gateway cannot reach its database, so a signed-in request fails unhandled. A browser gets the
  // shared server page (503), an API caller the JSON it always had, and nothing about the error is shown.
  const broken = await gateway(t, true);
  const failed = await broken("noor", "/workspace/people");
  isPage(failed, "server", 503, "an unhandled failure");
  assert.doesNotMatch(failed.text, /ECONNREFUSED|postgres|Error/);
  const failedJson = await broken("noor", "/workspace/people", { accept: "application/json" });
  assert.equal(failedJson.status, 503);
  assert.equal(failedJson.text, '{"ok":false,"error":"service_unavailable"}');

  assert.equal((await call("noor", "/profile")).status, 200, "the person is still signed in");
  assert.deepEqual(await stored(), start, "no refusal or failure stores anything");
});

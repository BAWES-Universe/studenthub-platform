import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row A8 (SHU-155, I6), the upload limit: 30 uploads per person per hour,
// counted apart from the write limit. It is not release verification: the row stays "built" until the separate release
// check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// migrated PostgreSQL fixture. Each journey pre-seeds the counters it needs in person_request_counts (no 30 real uploads
// are made) for its own people, in this window and the next, so a window edge mid-test changes nothing. The sampled
// upload requests are a multipart form, an image, a PDF and the JSON document upload route; the gate answers before any
// route runs, so these requests show the limit only, not the upload routes themselves.
//
// Database scope: the suite runs in a database of its own (helpers/isolated-import-database), created on the
// DATABASE_URL server, proven new, migrated, and dropped afterwards. Every write the suite causes lands in that database
// (the fixture people and grants, login_sessions, person_request_counts and authorization_mutation_audit); this is not a
// claim about anything else on the server.

const URL = process.env.DATABASE_URL ?? "";
const ROOT = "root";
const ORIGIN = "https://studenthub.test.invalid";
const TAG = `upl-${randomUUID().slice(0, 8)}`;
const AT = "192.0.2.44";
const UPLOAD = { max: 30, windowSeconds: 3600 };
const WRITE = { max: 120, windowSeconds: 600 };
const SLOW_DOWN = "Please slow down.";
const MULTIPART = "multipart/form-data; boundary=synthetic";
const MULTIPART_BODY = "--synthetic\r\nContent-Disposition: form-data; name=\"file\"; filename=\"cv.pdf\"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.4 synthetic\r\n--synthetic--\r\n";

let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, authz: PostgresAuthzStore, loginStore: PostgresLoginStore | undefined;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail.
  db = await isolatedImportDatabase(URL, "upload", (drop) => { dropDb = drop; }, "access_acceptance_");
  pool = db.pool;
  authz = new PostgresAuthzStore(pool);
  loginStore = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.equal((await pool.query("SELECT 1 FROM person_request_counts")).rowCount, 0, "the suite's own database starts with no request count");
  await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
});
after(async () => {
  // Close the login store's pool, then drop the suite's own database (which ends its pool), even if the first step fails.
  try { await loginStore?.close?.(); } finally { await dropDb?.(); }
});

/** A new person with one signed-in session per name given; answers the person id and the session tokens. */
async function person(label: string, browsers = 1): Promise<{ id: string; sessions: string[] }> {
  const id = `${TAG}-${label}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], displayName: `Person ${label} ${TAG}`, email: `${id}@example.invalid` }));
  const sessions: string[] = [];
  for (let i = 0; i < browsers; i++) { const s = token(); await loginStore!.sessions.put({ id: s, personId: id }); sessions.push(s); }
  return { id, sessions };
}
const windowOf = (now: number, limit: { windowSeconds: number }) => now - (now % limit.windowSeconds);
/** Pre-seed a person's counter at `count` in the window `offset` windows from now's (0 this one, 1 the next, -1 the last). */
async function seed(id: string, kind: "write" | "upload", count: number, offsets: readonly number[]): Promise<void> {
  const limit = kind === "upload" ? UPLOAD : WRITE;
  const start = windowOf(Math.floor(Date.now() / 1000), limit);
  for (const offset of offsets)
    await pool.query("INSERT INTO person_request_counts (principal_id, kind, window_start, count) VALUES ($1, $2, to_timestamp($3), $4)",
      [id, kind, start + offset * limit.windowSeconds, count]);
}
/** The person's counters, kind and count, summed over every window (the pre-seeded ones included). */
async function counted(id: string): Promise<Record<string, number>> {
  const { rows } = await pool.query<{ kind: string; total: number }>(
    "SELECT kind, sum(count)::int AS total FROM person_request_counts WHERE principal_id = $1 GROUP BY kind ORDER BY kind", [id]);
  return Object.fromEntries(rows.map((row) => [row.kind, row.total]));
}

interface Send { readonly cookie?: string; readonly bearer?: string; readonly type?: string; readonly body?: string; readonly json?: boolean }

async function gateway(t: TestContext) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(db!.url), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`, GATEWAY_TRUSTED_PROXIES: "127.0.0.1,::1",
  };
  const saved = process.env.OPERATOR_READER_PAGES;
  delete process.env.OPERATOR_READER_PAGES;
  let runtime;
  try { runtime = createRuntimeLoginFromEnv(env)!; } finally { if (saved !== undefined) process.env.OPERATOR_READER_PAGES = saved; }
  // The runtime's close is registered before the server is built, so it runs even if building or listening fails.
  const live = runtime;
  t.after(() => live.close());
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  return (method: "GET" | "POST", path: string, send: Send) => fetch(base + path, {
    method, redirect: "manual",
    headers: {
      accept: send.json ? "application/json" : "text/html", "x-forwarded-for": AT, origin: ORIGIN, "sec-fetch-site": "same-origin",
      ...(send.cookie ? { cookie: `__Host-studenthub_session=${send.cookie}` } : {}),
      ...(send.bearer ? { authorization: `Bearer ${send.bearer}` } : {}),
      ...(send.type ? { "content-type": send.type } : {}),
    },
    ...(method === "POST" ? { body: send.body ?? "" } : {}),
  });
}
type Call = Awaited<ReturnType<typeof gateway>>;

/** The sampled upload requests: a multipart form, an image, a PDF, and the JSON document upload route. */
const uploads = (cookie: string | undefined, bearer?: string): readonly [string, string, Send][] => [
  ["a multipart form", "/profile/documents/cv/upload", { cookie, bearer, type: MULTIPART, body: MULTIPART_BODY }],
  ["an image", "/profile/documents/photo/upload", { cookie, bearer, type: "image/png", body: "synthetic-png" }],
  ["a PDF", "/profile/documents/cv/upload", { cookie, bearer, type: "application/pdf", body: "%PDF-1.4 synthetic" }],
  ["the JSON document upload", "/organization-documents/upload", { cookie, bearer, type: "application/json", body: "{}", json: true }],
];
async function assertLimited(res: Response, which: string, json = false): Promise<void> {
  assert.equal(res.status, 429, `${which}: status`);
  const retry = Number(res.headers.get("retry-after"));
  assert.ok(Number.isInteger(retry) && retry >= 1 && retry <= UPLOAD.windowSeconds, `${which}: Retry-After within the hour`);
  assert.equal(res.headers.get("cache-control"), "no-store", `${which}: not cached`);
  const text = await res.text();
  if (json) assert.deepEqual(JSON.parse(text), { error: "rate_limited" }, `${which}: the JSON refusal`);
  else assert.ok(text.includes(SLOW_DOWN), `${which}: the refusal page`);
}
async function assertNotLimited(call: Call, path: string, send: Send, which: string): Promise<void> {
  const res = await call("POST", path, send);
  await res.arrayBuffer();
  assert.notEqual(res.status, 429, `${which}: not limited`);
}

test("UPLOAD_ACCEPT_LIMIT a person at 30 uploads this hour is refused each sampled upload, on every browser, with Retry-After", async (t) => {
  const call = await gateway(t);
  const uploader = await person("uploader", 2);
  await seed(uploader.id, "upload", UPLOAD.max, [0, 1]);
  const [first, second] = uploader.sessions as [string, string];
  for (const [which, path, send] of uploads(first)) {
    await assertLimited(await call("POST", path, send), `this browser, ${which}`, send.json);
  }
  for (const [which, path, send] of uploads(second)) {
    await assertLimited(await call("POST", path, send), `another browser, ${which}`, send.json);
  }
  // Each refused upload is still counted (the gate counts, then decides); nothing lands on the write counter.
  assert.deepEqual(await counted(uploader.id), { upload: 2 * UPLOAD.max + 8 }, "the eight refused uploads are counted as uploads, none as writes");
});

test("UPLOAD_ACCEPT_LAST a person at 29 uploads this hour may make the 30th, and the next one is refused", async (t) => {
  const call = await gateway(t);
  // Both uploads must land in one window: if the hour is about to turn, wait for the next one to begin.
  const left = UPLOAD.windowSeconds - (Math.floor(Date.now() / 1000) % UPLOAD.windowSeconds);
  if (left < 15) await new Promise((resolve) => setTimeout(resolve, (left + 1) * 1000));
  const start = windowOf(Math.floor(Date.now() / 1000), UPLOAD);
  const last = await person("last-allowed");
  await seed(last.id, "upload", UPLOAD.max - 1, [0]);
  const [browser] = last.sessions as [string];
  const send = { cookie: browser, type: MULTIPART, body: MULTIPART_BODY };
  await assertNotLimited(call, "/profile/documents/cv/upload", send, "the 30th upload this hour");
  await assertLimited(await call("POST", "/profile/documents/cv/upload", send), "the 31st upload this hour");
  assert.equal(windowOf(Math.floor(Date.now() / 1000), UPLOAD), start, "both uploads were made in the seeded hour");
  assert.deepEqual(await counted(last.id), { upload: UPLOAD.max + 1 }, "the allowed and the refused upload are both counted, as uploads");
});

test("UPLOAD_ACCEPT_SEPARATE the upload and write limits are counted apart; last hour's uploads and other people do not count", async (t) => {
  const call = await gateway(t);
  const uploader = await person("separate-uploader", 2);
  await seed(uploader.id, "upload", UPLOAD.max, [0, 1]);
  const [browser, leaving] = uploader.sessions as [string, string];
  await assertLimited(await call("POST", "/profile/documents/cv/upload", { cookie: browser, type: MULTIPART, body: MULTIPART_BODY }), "upload-limited: an upload");
  const form = { cookie: browser, type: "application/x-www-form-urlencoded", body: "reason=x" };
  const write = await call("POST", "/account/sign-out-everywhere", form);
  await write.arrayBuffer();
  assert.equal(write.status, 400, "upload-limited: a form write is not limited (the route itself refuses the bad reason)");
  assert.equal((await call("GET", "/account", { cookie: browser })).status, 200, "upload-limited: reading still works");
  const out = await call("POST", "/logout", { cookie: leaving, type: "application/x-www-form-urlencoded", body: "" });
  assert.equal(out.status, 303, "upload-limited: signing out is never limited");

  const writer = await person("writer");
  await seed(writer.id, "write", WRITE.max, [0, 1]);
  const [writerSession] = writer.sessions as [string];
  const writerForm = await call("POST", "/account/sign-out-everywhere", { cookie: writerSession, type: "application/x-www-form-urlencoded", body: "reason=x" });
  assert.equal(writerForm.status, 429, "write-limited: a form write is limited");
  await writerForm.arrayBuffer();
  await assertNotLimited(call, "/profile/documents/cv/upload", { cookie: writerSession, type: MULTIPART, body: MULTIPART_BODY }, "write-limited: an upload");

  const stale = await person("last-hour");
  await seed(stale.id, "upload", UPLOAD.max, [-1]);
  await assertNotLimited(call, "/profile/documents/cv/upload", { cookie: stale.sessions[0], type: MULTIPART, body: MULTIPART_BODY }, "last hour's 30 uploads");

  const calm = await person("calm");
  for (const [which, path, send] of uploads(calm.sessions[0])) await assertNotLimited(call, path, send, `another person, ${which}`);
  assert.deepEqual(await counted(calm.id), { upload: 4 }, "another person: each sampled upload counted once, as an upload");
});

test("UPLOAD_ACCEPT_BEARER an upload is charged to the bearer session's person too, so a limited person's token is refused even beside another's cookie", async (t) => {
  const call = await gateway(t);
  const limited = await person("bearer-limited");
  await seed(limited.id, "upload", UPLOAD.max, [0, 1]);
  const helper = await person("bearer-helper");
  const [limitedToken] = limited.sessions as [string];
  const [helperCookie] = helper.sessions as [string];
  const json = { type: "application/json", body: "{}", json: true } as const;
  await assertLimited(await call("POST", "/organization-documents/upload", { ...json, bearer: limitedToken }), "bearer alone", true);
  await assertLimited(await call("POST", "/organization-documents/upload", { ...json, bearer: limitedToken, cookie: helperCookie }), "limited bearer beside another's cookie", true);
  await assertNotLimited(call, "/organization-documents/upload", { ...json, bearer: token(), cookie: helperCookie }, "an unknown bearer beside another's cookie");
  assert.deepEqual(await counted(helper.id), { upload: 2 }, "the cookie's person is charged for both requests that named them");
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row C-16, a person's experience certificates (/profile/certificates, the
// detail page /profile/certificates/<assignment> and its PDF), with the staff paths only as the denied side. It is not
// release verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// synthetic PostgreSQL fixture of store assignments with known dates around a pinned day, 15 June 1990 in Kuwait. A
// certificate is made from an assignment on demand, so every answer is checked exactly: the list, each detail page and
// each PDF's words. Then the clock moves one day and the answers move with it.

const BASE_URL = process.env.DATABASE_URL ?? "";
/** This run's own database (helpers/isolated-import-database), set in before(); every connection uses only it. */
let URL = "";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
const ROOT = "root";
const ORIGIN = "https://studenthub.test.invalid";
const TAG = `certacc-${randomUUID().slice(0, 8)}`;
// Display names take letters only, so the names carry the tag spelled in letters.
const WORD = TAG.slice(8).replace(/[0-9]/g, d => "ghijklmnop"[Number(d)]!);
const WORKER = `Noor Worker ${WORD}`, SECOND = `Sara Second ${WORD}`;
const TODAY = "1990-06-15", NOW = Date.parse(`${TODAY}T09:00:00Z`), DAY = 24 * 60 * 60 * 1000;
const LIST = "/profile/certificates", STAFF = "/workspace/certificates";
const SULTAN = `Sultan & <Co> "One"`, AVENUES = "Avenues 'A'", PLAIN = `Plain Trading ${TAG}`, MARINA = "Marina";

type Persona = "worker" | "second" | "empty" | "staff" | "revoked" | "company" | "unknown";
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore;
const who = {} as Record<Exclude<Persona, "unknown">, string>;
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
// The worker: an ended assignment, one ending today and one starting tomorrow. The second person: one starting today
// whose end date is still ahead.
const A = { ended: randomUUID(), endsToday: randomUUID(), tomorrow: randomUUID(), startsToday: randomUUID() };

async function principal(prefix: string, name?: string): Promise<string> {
  const id = `${TAG}-${prefix}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], email: `${id}@example.invalid` }));
  if (name) await pool.query("INSERT INTO person_profiles(principal_id,display_name,display_name_written_at) VALUES($1,$2,now())", [id, name]);
  return id;
}
async function company(name: string, tradingName: string | null, store: string): Promise<{ org: string; store: string }> {
  const org = `${TAG}-org-${randomUUID()}`, storeId = randomUUID();
  await authz.upsertOrganization(createOrganization({ id: org, name }));
  if (tradingName) await pool.query("INSERT INTO organization_profiles(org_id,name_en) VALUES($1,$2)", [org, tradingName]);
  await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,$2,$3,$4,$4)", [storeId, org, store, "a".repeat(64)]);
  return { org, store: storeId };
}
async function assign(id: string, person: string, at: { org: string; store: string }, start: string, end: string | null): Promise<void> {
  await pool.query(`INSERT INTO work_assignments(id,person_principal_id,org_id,store_id,contract_resolution,start_date,end_date,source,created_by)
    VALUES($1,$2,$3,$4,'{}',$5,$6,'staff',$7)`, [id, person, at.org, at.store, start, end, who.staff]);
}

before(async () => {
  if (!BASE_URL) throw Error("DATABASE_URL is required to run the db suite");
  // The suite runs in a database of its own on the DATABASE_URL server. The drop is registered the moment it exists,
  // before anything else can fail; the helper proves the pool reaches that new, empty database before it migrates, and
  // every fixture write, the login store and the gateway use only its exact URL.
  db = await isolatedImportDatabase(BASE_URL, "c16", (drop) => { dropDb = drop; }, "certs_acceptance_");
  pool = db.pool;
  URL = db.own(db.url);
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(URL) });
  if (!(await pool.query("SELECT 1 FROM organizations WHERE id = $1", [ROOT])).rowCount) await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  who.worker = await principal("worker", WORKER);
  who.second = await principal("second", SECOND);
  for (const key of ["empty", "staff", "revoked", "company"] as const) who[key] = await principal(key);
  for (const key of ["staff", "revoked"] as const) await authz.grantMany(who[key], [{ orgId: ROOT, role: "staff", scope: "subtree" }]);
  // The trading name is what a certificate prints; a company without one prints its name.
  const sultan = await company("Sultan Legal Name", SULTAN, AVENUES), plain = await company(PLAIN, null, MARINA);
  await authz.grantMany(who.company, [{ orgId: sultan.org, role: "admin", scope: "subtree" }]);
  await assign(A.ended, who.worker, plain, "1988-09-01", "1989-06-30");
  await assign(A.endsToday, who.worker, sultan, "1989-07-01", TODAY);
  await assign(A.tomorrow, who.worker, sultan, "1990-06-16", null);
  await assign(A.startsToday, who.second, plain, TODAY, "1990-12-31");
  for (const key of Object.keys(who) as (keyof typeof who)[]) { sessions[key] = token(); await logins.sessions.put({ id: sessions[key], personId: who[key] }); }
  sessions.unknown = token();
});
after(async () => {
  // Close the login store, then drop the suite's own database (which ends its pool), even if the close fails.
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

async function gateway(t: TestContext) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(URL), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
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
  return async (persona: Persona | null, path: string, { method = "GET", accept = "application/json" }: { method?: string; accept?: string } = {}) => {
    const res = await fetch(base + path, { method, redirect: "manual",
      headers: { accept, origin: ORIGIN, "sec-fetch-site": "same-origin", ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}),
        ...(method === "POST" ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
      ...(method === "POST" ? { body: "" } : {}) });
    return { status: res.status, headers: res.headers, bytes: Buffer.from(await res.arrayBuffer()) };
  };
}
type Call = Awaited<ReturnType<typeof gateway>>;
type Answer = Awaited<ReturnType<Call>>;
const body = (a: Answer) => JSON.parse(a.bytes.toString("utf8")) as unknown;
const html = (a: Answer) => a.bytes.toString("utf8");
/** The words a certificate PDF draws, in order. */
const words = (a: Answer) => [...a.bytes.toString("latin1").matchAll(/\((.*?)\) Tj/g)].map(m => m[1]!);
/** Status, content type and body: what a caller can tell two answers apart by. */
const shape = (a: Answer) => ({ status: a.status, type: a.headers.get("content-type"), body: a.bytes.toString("utf8") });

interface Row { assignmentId: string; company: string; store: string; startDate: string; endDate: string | null; until: string; ongoing: boolean }
const row = (assignmentId: string, company: string, store: string, startDate: string, endDate: string | null, until: string, ongoing: boolean): Row =>
  ({ assignmentId, company, store, startDate, endDate, until, ongoing });
const esc = (v: string) => v.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const longDates: Record<string, string> = { "1988-09-01": "1 September 1988", "1989-06-30": "30 June 1989", "1989-07-01": "1 July 1989", "1990-06-15": "15 June 1990", "1990-06-16": "16 June 1990" };
const listRow = (r: Row) => `<tr><td>${esc(r.company)}</td><td>${esc(r.store)}</td><td>${longDates[r.startDate]}</td><td>${r.ongoing ? "Still working" : longDates[r.until]}</td><td><a href="${LIST}/${r.assignmentId}.pdf">Certificate (PDF)</a> <a href="${LIST}/${r.assignmentId}">View certificate</a></td></tr>`;
const detailPage = (r: Row) => `<main class="profile-main"><h1>Experience certificate</h1><dl><dt>Company</dt><dd>${esc(r.company)}</dd><dt>Store</dt><dd>${esc(r.store)}</dd><dt>From</dt><dd>${longDates[r.startDate]}</dd><dt>To</dt><dd>${r.ongoing ? "Still working" : longDates[r.until]}</dd></dl><p><a href="${LIST}/${r.assignmentId}.pdf">Certificate (PDF)</a></p><p><a href="${LIST}">Back to your experience certificates</a></p></main>`;

/** The person's list as JSON and as a page, each detail page agreeing with it, and each certificate's PDF. */
async function journey(call: Call, persona: Persona, name: string, rows: Row[]): Promise<void> {
  const list = await call(persona, LIST);
  assert.equal(list.status, 200, `${persona} lists their certificates`);
  assert.equal(list.headers.get("cache-control"), "no-store");
  assert.deepEqual(body(list), { status: "ok", rows }, `${persona}'s certificates, latest first`);
  const page = await call(persona, LIST, { accept: "text/html" });
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.ok(html(page).includes(`<tbody>${rows.map(listRow).join("")}</tbody>`), `${persona}'s list page shows every certificate, escaped, latest first`);
  for (const r of rows) {
    const detail = await call(persona, `${LIST}/${r.assignmentId}`);
    assert.equal(detail.status, 200, `${persona} opens ${r.assignmentId}`);
    assert.equal(detail.headers.get("cache-control"), "no-store");
    assert.deepEqual(body(detail), { status: "ok", row: r }, "the detail is the list's row");
    const view = await call(persona, `${LIST}/${r.assignmentId}`, { accept: "text/html" });
    assert.equal(view.status, 200);
    assert.equal(view.headers.get("cache-control"), "no-store");
    assert.ok(html(view).includes(detailPage(r)), "the detail page: company, store, dates, the PDF link and the way back, escaped");
    const pdf = await call(persona, `${LIST}/${r.assignmentId}.pdf`);
    assert.equal(pdf.status, 200, `${persona} downloads ${r.assignmentId}`);
    assert.deepEqual(["content-type", "content-disposition", "content-length", "cache-control", "x-content-type-options", "referrer-policy"].map(h => pdf.headers.get(h)),
      ["application/pdf", 'attachment; filename="studenthub-experience-certificate.pdf"', String(pdf.bytes.length), "no-store", "nosniff", "no-referrer"], "the PDF's headers");
    assert.equal(pdf.bytes.subarray(0, 5).toString("latin1"), "%PDF-");
    const drawn = words(pdf);
    for (const w of ["Certificate of Appreciation", "Awarded to", name, "IN RECOGNITION OF WORKING FOR", r.company, "at", r.store, `From ${longDates[r.startDate]} to ${longDates[r.until]}`, "Khalid Almutawa", "CEO - StudentHub"])
      assert.ok(drawn.includes(w), `the certificate says ${JSON.stringify(w)}: ${drawn.join(" | ")}`);
  }
}

test("CERT_ACCEPT_NORMAL a person lists, opens and downloads the certificates of their started assignments, dated to today while they run", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const call = await gateway(t);
  // 15 June: the assignment ending today has ended (it is dated to its end), the one starting tomorrow is not there,
  // and the one starting today is, still running because its end date is ahead, so it is dated to today.
  const endsToday = row(A.endsToday, SULTAN, AVENUES, "1989-07-01", TODAY, TODAY, false), ended = row(A.ended, PLAIN, MARINA, "1988-09-01", "1989-06-30", "1989-06-30", false);
  await journey(call, "worker", WORKER, [endsToday, ended]);
  await journey(call, "second", SECOND, [row(A.startsToday, PLAIN, MARINA, TODAY, "1990-12-31", TODAY, true)]);

  // Someone with no assignment has an empty list and the page says why.
  assert.deepEqual(body(await call("empty", LIST)), { status: "ok", rows: [] });
  assert.ok(html(await call("empty", LIST, { accept: "text/html" })).includes("<p>You have no store assignments yet. A certificate becomes available once you start working at a store.</p>"));

  // 16 June: the assignment that starts today appears, running and dated to today; the other running one moves to
  // today too, and the ended ones keep their end dates.
  t.mock.timers.tick(DAY);
  const tomorrow = "1990-06-16";
  await journey(call, "worker", WORKER, [row(A.tomorrow, SULTAN, AVENUES, tomorrow, null, tomorrow, true), endsToday, ended]);
  await journey(call, "second", SECOND, [row(A.startsToday, PLAIN, MARINA, TODAY, "1990-12-31", tomorrow, true)]);
});

test("CERT_ACCEPT_DENIED nobody sees another person's certificate, one not started or one that does not exist; signed out, other methods and the staff paths are refused", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const call = await gateway(t);

  // Not found is the same answer, byte for byte, for someone else's assignment, the caller's own assignment that has
  // not started, an id that does not exist and one that is not an id at all.
  for (const accept of ["application/json", "text/html"]) {
    const missing = shape(await call("worker", `${LIST}/${randomUUID()}`, { accept }));
    assert.equal(missing.status, 404);
    if (accept === "application/json") assert.deepEqual(JSON.parse(missing.body), { status: "not_found" });
    for (const [persona, id] of [["worker", A.startsToday], ["worker", A.tomorrow], ["worker", "not-an-id"], ["worker", A.endsToday.toUpperCase()],
      ["second", A.endsToday], ["second", A.ended], ["empty", A.startsToday], ["company", A.endsToday], ["staff", A.endsToday]] as const)
      assert.deepEqual(shape(await call(persona, `${LIST}/${id}`, { accept })), missing, `${persona} opens ${id} as ${accept}`);
    const missingPdf = shape(await call("worker", `${LIST}/${randomUUID()}.pdf`, { accept }));
    assert.deepEqual(missingPdf, missing, "a PDF that does not exist is the same not found");
    for (const [persona, id] of [["worker", A.startsToday], ["worker", A.tomorrow], ["second", A.endsToday], ["second", A.ended], ["empty", A.startsToday],
      ["company", A.endsToday]] as const)
      assert.deepEqual(shape(await call(persona, `${LIST}/${id}.pdf`, { accept })), missing, `${persona} downloads ${id} as ${accept}`);
    // Staff are not refused on the own PDF path: the PDF service lets StudentHub staff download any started
    // certificate, as on the staff PDF path, so this is a download and not the not-found answer.
    const staffPdf = shape(await call("staff", `${LIST}/${A.endsToday}.pdf`, { accept }));
    assert.deepEqual([staffPdf.status, staffPdf.type], [200, "application/pdf"], `staff downloads on the own PDF path as ${accept}`);
    // A PDF path whose id is malformed or upper case is not a certificate path at all: it gets the gateway's own
    // not-found answer, byte for byte the same as a path that does not exist.
    const unknownPath = shape(await call("worker", `/no-such-path-${randomUUID()}`, { accept }));
    assert.equal(unknownPath.status, 404);
    for (const id of ["not-an-id", A.endsToday.toUpperCase()])
      assert.deepEqual(shape(await call("worker", `${LIST}/${id}.pdf`, { accept })), unknownPath, `worker downloads ${id} as ${accept}`);
  }

  // Signed out, or with a session the gateway does not know, is asked to sign in, the same on every own path.
  for (const accept of ["application/json", "text/html"]) {
    const out = shape(await call(null, LIST, { accept }));
    assert.equal(out.status, 401);
    if (accept === "application/json") assert.deepEqual(JSON.parse(out.body), { status: "unauthenticated" });
    else assert.ok(out.body.includes("<p>Sign in to download your certificates.</p>"));
    for (const path of [LIST, `${LIST}/${A.endsToday}`, `${LIST}/${A.endsToday}.pdf`]) {
      assert.deepEqual(shape(await call(null, path, { accept })), out, `signed out ${path}`);
      assert.deepEqual(shape(await call("unknown", path, { accept })), out, `unknown session ${path}`);
    }
  }

  // Only GET is answered on the person's own paths, signed in or not.
  for (const method of ["POST", "PUT", "DELETE", "PATCH"]) for (const persona of ["worker", null] as const) for (const path of [LIST, `${LIST}/${A.endsToday}`, `${LIST}/${A.endsToday}.pdf`]) {
    const res = await call(persona, path, { method });
    assert.equal(res.status, 405, `${method} ${path} by ${persona ?? "signed out"}`);
    assert.equal(res.headers.get("allow"), "GET");
    assert.equal(res.bytes.length, 0);
  }

  // The staff paths: a staff member reads the worker's list, one certificate and its PDF; everyone else, a staff member
  // whose grant was taken away included, gets the signed-out answer whatever the method, even for their own assignment.
  const staffPaths = [`${STAFF}?person=${encodeURIComponent(who.worker)}`, `${STAFF}/${A.endsToday}?person=${encodeURIComponent(who.worker)}`, `${STAFF}/${A.endsToday}.pdf`];
  const listed = body(await call("staff", staffPaths[0]!)) as { status: string; name: string; rows: Row[] };
  assert.deepEqual([listed.status, listed.name, listed.rows.map(r => r.assignmentId)], ["ok", WORKER, [A.endsToday, A.ended]], "staff read the worker's list");
  assert.equal((await call("staff", staffPaths[1]!)).status, 200);
  assert.equal((await call("staff", staffPaths[2]!)).status, 200);
  await authz.revokeMany(who.revoked, [{ orgId: ROOT, role: "staff" }] as never);
  for (const accept of ["application/json", "text/html"]) for (const method of ["GET", "POST"]) for (const path of staffPaths) {
    const out = shape(await call(null, path, { accept, method }));
    assert.equal(out.status, 404, `signed out ${method} ${path}`);
    for (const persona of ["worker", "second", "empty", "company", "revoked", "unknown"] as const)
      assert.deepEqual(shape(await call(persona, path, { accept, method })), out, `${persona} ${method} ${path} as ${accept}`);
  }
});

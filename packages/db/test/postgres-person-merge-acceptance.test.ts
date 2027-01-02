import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { PostgresLoginStore } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row A-02, the person merge page (/workspace/people/<person>/merge and
// /merge/restore). The lifecycle half of A-02 (warnings and tags) has its own suite on main. It is not release
// verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// database of its own (helpers/isolated-import-database): created on the DATABASE_URL server, proven new and empty,
// migrated, used by every fixture write, the login store and the gateway, and dropped afterwards. StudentHub staff merge a
// duplicate account into another: the duplicate is paused (its grants held on the pause, its sessions ended) and both
// pages show the link; staff then restore it, and a restore from a page opened before a later merge changes nothing.
// Refused merges (into itself, an unknown or paused account, one's own or a staff account by staff, a bad form, another
// origin) change nothing. Company people, candidates and a caller with no grant get the shared unknown-path not found;
// signed-out and unknown sessions get the sign-in page.

const BASE_URL = process.env.DATABASE_URL ?? "";
const ORIGIN = "https://studenthub.test.invalid";
const ROOT = "root";
const COMPARED = ["person_merges", "account_pauses", "grants", "access_grant_events", "principals", "login_sessions"] as const;
const DUP_NAME = `Dana <b>"Dup"</b> & Co`;

type Persona = "staff" | "admin" | "owner" | "local" | "candidate" | "caller" | "unknown" | "dup" | "keep";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, logins: PostgresLoginStore | undefined;
const who = {} as Record<string, string>;
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
const esc = (value: string) => value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Row count and an order-independent hash of each table in COMPARED. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of COMPARED) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}
/** A fresh person with a display name and the given grants, and, when asked, a signed-in session of their own. */
async function person(key: string, name: string, grants: ReadonlyArray<readonly [string, string, string]>, session?: Persona): Promise<string> {
  const id = `a02m-${key}-${randomUUID()}`;
  await pool.query("INSERT INTO principals(id,display_name,email) VALUES($1,$2,$3)", [id, name, `${id}@example.invalid`]);
  for (const [org, role, scope] of grants) await pool.query("INSERT INTO grants(principal_id,org_id,role,scope) VALUES($1,$2,$3,$4)", [id, org, role, scope]);
  if (session) { sessions[session] = token(); await logins!.sessions.put({ id: sessions[session], personId: id }); }
  who[key] = id;
  return id;
}
const CANDIDATE = [[ROOT, "candidate", "self"]] as const;

before(async () => {
  if (!BASE_URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail.
  db = await isolatedImportDatabase(BASE_URL, "a02m", (drop) => { dropDb = drop; }, "access_acceptance_");
  pool = db.pool;
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM grants) AS g, (SELECT count(*)::int FROM person_merges) AS m, (SELECT count(*)::int FROM account_pauses) AS p")).rows,
    [{ g: 0, m: 0, p: 0 }], "the suite's own database starts with no grant, merge or pause");
  // root is StudentHub; Sultan Co (P) is a company under it.
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES ($1,'StudentHub',NULL),('P','Sultan Co',$1)", [ROOT]);
  await person("staff", "Staff One", [[ROOT, "staff", "subtree"]], "staff");
  await person("admin", "Admin One", [[ROOT, "admin", "subtree"]], "admin");
  await person("owner", "Shop Owner", [["P", "org-owner", "subtree"]], "owner");
  await person("local", "Company Staff", [["P", "staff", "subtree"]], "local");
  await person("candidate", "Plain Candidate", CANDIDATE, "candidate");
  await person("caller", "No Grant", [], "caller");
  await person("staff2", "Staff Two", [[ROOT, "staff", "subtree"]]);
  sessions.unknown = token();
  assert.equal((await pool.query("SELECT 1 FROM grants WHERE principal_id = $1", [who.caller])).rowCount, 0, "the caller starts with no grant");
});
after(async () => {
  // Close the login store's pool, then drop the suite's own database, even if closing fails.
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

async function gateway(t: TestContext) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(db!.url), SAFE_WRITE_SIGNING_KEY: Buffer.alloc(32, 29).toString("base64"),
    OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`,
  };
  // Each resource is closed in reverse order of acquisition, and its cleanup is registered as soon as it is acquired, so a
  // later setup failure cannot leak it. Every step runs; the first failure is rethrown.
  const cleanups: Array<() => unknown> = [];
  t.after(async () => {
    let failure: unknown;
    for (const step of cleanups.reverse()) { try { await step(); } catch (error) { failure ??= error; } }
    if (failure !== undefined) throw failure;
  });
  const saved = process.env.OPERATOR_READER_PAGES;
  delete process.env.OPERATOR_READER_PAGES;
  let runtime;
  try { runtime = createRuntimeLoginFromEnv(env)!; } finally { if (saved !== undefined) process.env.OPERATOR_READER_PAGES = saved; }
  const login = runtime;
  cleanups.push(() => login.close());
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const headers = (persona: Persona | null, origin = ORIGIN) => ({ accept: "text/html", origin, "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site",
    ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}) });
  return {
    get: (persona: Persona | null, path: string) => fetch(base + path, { redirect: "manual", headers: headers(persona) }),
    post: (persona: Persona | null, path: string, form: Record<string, string> | string, origin = ORIGIN) => fetch(base + path, { method: "POST", redirect: "manual",
      headers: { ...headers(persona, origin), "content-type": "application/x-www-form-urlencoded" }, body: typeof form === "string" ? form : new URLSearchParams(form).toString() }),
  };
}
type Call = Awaited<ReturnType<typeof gateway>>;
const merge = (id: string) => `/workspace/people/${encodeURIComponent(id)}/merge`;
const link = (id: string, name: string) => `<a href="/workspace/people/${esc(encodeURIComponent(id))}">${esc(name)}</a>`;
async function ok(res: Response, label: string): Promise<string> {
  assert.equal(res.status, 200, `${label}: status`);
  return res.text();
}
/** Merges, and returns the receipt address, which names the merge that was committed. */
async function merged(call: Call, persona: Persona, source: string, destination: string, label: string): Promise<string> {
  const res = await call.post(persona, merge(source), { destination });
  assert.equal(res.status, 303, `${label}: status`);
  const id = await liveMerge(source);
  assert.equal(res.headers.get("location"), `${merge(source)}?done=merged&merge=${id}`, `${label}: back to the merge page, with the committed merge`);
  return res.headers.get("location")!;
}
const liveMerge = async (source: string) => (await pool.query<{ id: string }>(
  "SELECT m.id FROM person_merges m JOIN account_pauses a ON a.id = m.pause_id WHERE m.source_principal_id = $1 AND m.undone_at IS NULL AND a.resumed_at IS NULL", [source])).rows[0]?.id;
/** The shared unknown-path not found, as an unknown person answers it to StudentHub staff. */
async function unknownPath(call: Call): Promise<string> {
  const res = await call.get("staff", merge(`a02m-nobody-${randomUUID()}`));
  assert.equal(res.status, 404, "an unknown person: status");
  return res.text();
}
/** A message on a refused merge or restore: the status, the alert, and nothing compared changed. */
async function refused(res: Response, status: number, message: string, before: Record<string, string>, label: string): Promise<void> {
  assert.equal(res.status, status, `${label}: status`);
  assert.ok((await res.text()).includes(`<section class="notice" role="alert"><p>${esc(message)}</p></section>`), `${label}: says why`);
  assert.deepEqual(await snapshot(), before, `${label}: the compared tables unchanged`);
}

test("A02M_ACCEPT_MERGE staff merge a duplicate into another account: it is paused and both pages show the link", async (t) => {
  const call = await gateway(t);
  const dup = await person("dup", DUP_NAME, CANDIDATE, "dup");
  const keep = await person("keep", "Kareem Keep", CANDIDATE, "keep");
  const open = await ok(await call.get("staff", merge(dup)), "staff: the duplicate's merge page");
  assert.ok(open.includes(`<h1>Merge or restore ${esc(DUP_NAME)}</h1>`), "staff: the page names the duplicate, escaped");
  assert.ok(open.includes(`<form method="post" action="${esc(merge(dup))}"><h2>Merge this account into another</h2>`) && open.includes("No merges."), "staff: the merge form, and no merges yet");
  assert.equal((await call.get("dup", "/workspace")).status, 200, "the duplicate is signed in before the merge");
  const receipt = await merged(call, "staff", dup, keep, "staff merges the duplicate");
  const page = await ok(await call.get("staff", receipt), "staff: the merged page");
  const id = await liveMerge(dup);
  assert.ok(id, "one live merge of the duplicate");
  assert.match(page, /<section class="notice" role="status"><p>Merged \d{1,2} [A-Z][a-z]{2} \d{4}, \d{2}:\d{2} Kuwait time\. It is paused: it cannot sign in and companies do not see it\.<\/p><\/section>/, "staff: the merged receipt");
  assert.ok(page.includes(`<h2 id="restore">Merged into ${link(keep, "Kareem Keep")}</h2>`) && page.includes(`<input type="hidden" name="merge" value="${id}">`), "staff: merged into Kareem, with the restore form for that merge");
  assert.ok(page.includes(`<li data-state="live"><strong>Merged</strong>: this account into ${link(keep, "Kareem Keep")}, by Staff One, `), "staff: the duplicate's history line");
  const other = await ok(await call.get("staff", merge(keep)), "staff: the kept account's merge page");
  assert.ok(other.includes(`<li data-state="live"><strong>Merged</strong>: ${link(dup, DUP_NAME)} into this account, by Staff One, `), "staff: the kept account shows the duplicate merged into it");
  const { rows: [row] } = await pool.query("SELECT source_principal_id AS s, destination_principal_id AS d, merged_by AS by, undone_at FROM person_merges WHERE id = $1", [id]);
  assert.deepEqual(row, { s: dup, d: keep, by: who.staff, undone_at: null }, "the merge row");
  assert.deepEqual((await pool.query("SELECT suspended_grants FROM account_pauses WHERE principal_id = $1 AND resumed_at IS NULL", [dup])).rows,
    [{ suspended_grants: [{ orgId: ROOT, role: "candidate", scope: "self" }] }], "the duplicate is paused, its grant held on the pause");
  assert.equal((await pool.query("SELECT 1 FROM grants WHERE principal_id = $1", [dup])).rowCount, 0, "the duplicate holds no grant while merged");
  assert.equal((await pool.query("SELECT 1 FROM login_sessions WHERE person_id = $1", [dup])).rowCount, 0, "the duplicate's sessions are ended");
  assert.equal((await call.get("dup", "/workspace")).status, 401, "the duplicate's old session no longer opens StudentHub");
  assert.deepEqual((await pool.query("SELECT org_id, role, scope FROM grants WHERE principal_id = $1", [keep])).rows, [{ org_id: ROOT, role: "candidate", scope: "self" }], "the kept account keeps its grant");
  assert.equal((await pool.query("SELECT 1 FROM login_sessions WHERE person_id = $1", [keep])).rowCount, 1, "the kept account stays signed in");
});

test("A02M_ACCEPT_RESTORE staff restore a merged account; a restore from a page opened before a later merge changes nothing", async (t) => {
  const call = await gateway(t);
  const dup = await person("dup2", "Rana Restore", CANDIDATE);
  const keep = await person("keep2", "Kamal Keep", CANDIDATE);
  await merged(call, "staff", dup, keep, "staff merges");
  const first = (await liveMerge(dup))!;
  const restored = await call.post("staff", `${merge(dup)}/restore`, { merge: first });
  assert.equal(restored.status, 303, "staff restores: status");
  assert.equal(restored.headers.get("location"), `${merge(dup)}?done=restored&merge=${first}`, "staff restores: back to the merge page, with the restored merge");
  const { rows: [row] } = await pool.query<{ undone_by: string; undone: boolean }>("SELECT undone_by, undone_at IS NOT NULL AS undone FROM person_merges WHERE id = $1", [first]);
  assert.deepEqual(row, { undone_by: who.staff, undone: true }, "the merge is marked undone by the staff member");
  assert.equal((await pool.query("SELECT 1 FROM account_pauses WHERE principal_id = $1 AND resumed_at IS NULL", [dup])).rowCount, 0, "the pause is resumed");
  assert.deepEqual((await pool.query("SELECT org_id, role, scope FROM grants WHERE principal_id = $1", [dup])).rows, [{ org_id: ROOT, role: "candidate", scope: "self" }], "the grant is given back");
  const page = await ok(await call.get("staff", `${merge(dup)}?done=restored&merge=${first}`), "staff: the restored page");
  assert.ok(/<p>Restored [^<]+ Kuwait time\. It can sign in again/.test(page) && page.includes("<h2>Merge this account into another</h2>"), "staff: the restored notice, and the merge form again");
  assert.ok(page.includes(`<li data-state="undone"><strong>Restored</strong>: this account into ${link(keep, "Kamal Keep")}, by Staff One, `) && page.includes(". Restored by Staff One, "), "staff: the history line shows the restore");
  // A restore form from before a later merge names the old merge: nothing changes and the later merge stands.
  await merged(call, "staff", dup, keep, "staff merges again");
  const second = (await liveMerge(dup))!;
  assert.notEqual(second, first, "a new merge");
  const before = await snapshot();
  await refused(await call.post("staff", `${merge(dup)}/restore`, { merge: first }), 409,
    "This account was merged again since you opened this page. Check the merge below before restoring.", before, "staff: a restore of the earlier merge");
  assert.equal(await liveMerge(dup), second, "the later merge stands");
});

test("A02M_ACCEPT_REFUSED refused merges and forms change nothing", async (t) => {
  const call = await gateway(t);
  const source = await person("source", "Sami Source", CANDIDATE);
  const target = await person("target", "Tala Target", CANDIDATE);
  const paused = await person("paused", "Paula Paused", CANDIDATE);
  const into = await person("into", "Ines Into", CANDIDATE);
  await merged(call, "admin", paused, into, "fixture: admin merges Paula into Ines");
  const before = await snapshot();
  await refused(await call.post("staff", merge(source), { destination: source }), 400, "An account cannot be merged into itself.", before, "staff: into itself");
  await refused(await call.post("staff", merge(source), { destination: `a02m-nobody-${randomUUID()}` }), 400, "No person has that ID. Copy it from the other person's page address.", before, "staff: into an unknown person");
  await refused(await call.post("staff", merge(source), { destination: paused }), 409, "That account is paused or merged itself. Merge into an active account.", before, "staff: into a merged account");
  await refused(await call.post("staff", merge(into), { destination: target }), 409, "Other accounts are merged into this account. Restore them first.", before, "staff: an account others are merged into");
  await refused(await call.post("staff", merge(who.staff2!), { destination: target }), 409, "Only an admin can merge or restore a StudentHub staff account.", before, "staff: another staff account");
  await refused(await call.post("staff", merge(who.staff!), { destination: target }), 409, "You cannot merge or restore your own account.", before, "staff: their own account");
  await refused(await call.post("staff", merge(source), { destination: "not an id" }), 400, "Enter the other person's ID.", before, "staff: a destination that is not an id");
  await refused(await call.post("staff", merge(source), `destination=${encodeURIComponent(target)}&note=x`), 400, "Enter the other person's ID.", before, "staff: an extra form field");
  await refused(await call.post("staff", `${merge(paused)}/restore`, { merge: "not-a-uuid" }), 400, "Open this page again, then restore.", before, "staff: a restore without a merge id");
  const crossSite = await call.post("staff", merge(source), { destination: target }, "https://elsewhere.test.invalid");
  assert.equal(crossSite.status, 403, "staff: from another origin: status");
  assert.ok((await crossSite.text()).includes("This form must be sent from StudentHub itself."), "staff: from another origin is refused");
  assert.equal((await call.post("staff", `${merge(source)}?x=1`, { destination: target })).status, 404, "staff: a query string on a merge: status");
  assert.deepEqual(await snapshot(), before, "refusals: the compared tables unchanged");
});

test("A02M_ACCEPT_DENIED company people, candidates and ungranted callers get not found; signed-out callers the sign-in page", async (t) => {
  const call = await gateway(t);
  const source = await person("denied", "Dina Denied", CANDIDATE);
  const target = await person("dtarget", "Dalal Target", CANDIDATE);
  const before = await snapshot();
  const notFound = await unknownPath(call);
  for (const persona of ["owner", "local", "candidate", "caller"] as const) {
    const page = await call.get(persona, merge(source));
    assert.equal(page.status, 404, `${persona}: the merge page: status`);
    assert.equal(await page.text(), notFound, `${persona}: the merge page is the shared not found`);
    const write = await call.post(persona, merge(source), { destination: target });
    assert.equal(write.status, 404, `${persona}: a merge: status`);
    assert.equal(await write.text(), notFound, `${persona}: a merge is the shared not found`);
  }
  const signedOut = await call.get(null, merge(source));
  assert.equal(signedOut.status, 401, "signed out: status");
  const signIn = await signedOut.text();
  const unknown = await call.get("unknown", merge(source));
  assert.equal(unknown.status, 401, "unknown session: status");
  assert.equal(await unknown.text(), signIn, "unknown session: the same sign-in page");
  assert.equal((await call.post(null, merge(source), { destination: target })).status, 401, "signed out: a merge: status");
  assert.equal((await call.get("staff", `${merge(source)}?done=hacked`)).status, 404, "staff: an unknown notice in the query: status");
  assert.deepEqual(await snapshot(), before, "denied: the compared tables unchanged");
});

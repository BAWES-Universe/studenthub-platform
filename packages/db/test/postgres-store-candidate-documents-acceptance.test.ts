import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { PostgresWorkPlacementStore } from "@studenthub/db/work";
import { PlacementService, kuwaitDate } from "../../work/src/index.js";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { createRuntimeCandidateDocumentsFromEnv } from "../../../apps/gateway/src/candidate-documents-runtime.js";
import { FileDocumentStore } from "../../private-documents/src/index.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row M-05, a store manager's view of one placed person's documents
// (/workspace/stores/<storeId>/candidates/<personId>/documents and its open form). It is not release verification: the row
// stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv with the work lane switched on, and the candidate
// documents runtime on synthetic file storage; cookie sessions in login_sessions) runs over a database of its own
// (helpers/isolated-import-database): created on the DATABASE_URL server, proven new and empty, migrated, used by every
// fixture write, the login store and the gateway, and dropped afterwards. Placements are made by the work lane's own
// PlacementService as StudentHub staff; store manager access is a store_manager_access row. A candidate uploads a photo,
// a CV and a civil ID front through their own documents page. The store's manager sees the photo and the CV with their
// state, format and size and an Open form, and no civil ID; opening the photo issues a short signed link, recorded in
// store_document_views, that serves the uploaded bytes to that manager only and records the delivery. A sibling store's
// manager, the company owner, StudentHub staff, the person themselves, a caller with no grant, an ended placement and a
// revoked manager get the unknown-path not found; signed-out and unknown sessions get the sign-in page; a cross-site open
// is refused. The tables compared are listed in COMPARED, plus the document storage's state.json.

const BASE_URL = process.env.DATABASE_URL ?? "";
const ORIGIN = "https://studenthub.test.invalid";
const ROOT = "root";
const COMPARED = ["work_assignments", "store_manager_access", "store_document_views", "principals", "grants", "organizations", "organization_stores"] as const;

type Persona = "manager" | "coManager" | "otherManager" | "revoked" | "owner" | "staff" | "amal" | "caller" | "unknown";
let documentRoot = "", documentParent = "";
const bases = new Map<TestContext, string>();
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, logins: PostgresLoginStore | undefined;
const shop: Record<"avenues" | "marina", string> = { avenues: "", marina: "" };
const who = {} as Record<"amal" | "badr" | "cara" | "stf" | Exclude<Persona, "unknown" | "amal" | "staff">, string>;
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
let today = "";
const day = (offset: number) => new Date(Date.parse(`${today}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);

/** Row count and an order-independent hash of each table in COMPARED, plus a hash of the document storage's state.json. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of COMPARED) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  out.documents = createHash("sha256").update(await readFile(join(documentRoot, "state.json"))).digest("hex");
  return out;
}
/**
 * Sight is "working there now or starting later" on the gateway's own Kuwait clock. Every placement edge is at least five
 * days from the fixture's date; this checks the gateway's Kuwait date before and after a read is within five days of it.
 */
async function onGatewayDay<T>(read: () => Promise<T>): Promise<T> {
  const first = kuwaitDate(new Date());
  const out = await read();
  for (const seen of [first, kuwaitDate(new Date())])
    assert.ok(seen >= day(-5) && seen <= day(5), `the gateway's Kuwait date ${seen} is within five days of the fixture's ${today}`);
  return out;
}
async function contract(person: string, store: string): Promise<void> {
  const currency = randomUUID();
  await pool.query("INSERT INTO catalogue_items(id,catalogue_type,name,normalized_name,status,created_by_ref,updated_by_ref,created_at,updated_at) VALUES($1,'currency',$2,$2,'active',$3,$3,now(),now())",
    [currency, `kwd-${currency}`, "a".repeat(64)]);
  await pool.query(`INSERT INTO pay_contracts(id,candidate_principal_id,company_org_id,store_id,pay_model,start_date,currency_id,transfer_cost,auto_generate,status,candidate_hourly_rate,company_hourly_rate,created_at,updated_at)
    VALUES($1,$2,'P',$3,'hourly','2026-01-01',$4,0,false,'active',1,2,clock_timestamp(),clock_timestamp())`, [randomUUID(), person, store, currency]);
}

before(async () => {
  if (!BASE_URL) throw Error("DATABASE_URL is required to run the db suite");
  documentParent = await mkdtemp(join(tmpdir(), "m05-acceptance-"));
  // Synthetic file storage for the documents, provisioned empty as an operator would.
  documentRoot = join(documentParent, "store");
  await FileDocumentStore.create(documentRoot);
  // The drop is registered the moment the database exists, before anything else can fail.
  db = await isolatedImportDatabase(BASE_URL, "m05", (drop) => { dropDb = drop; }, "people_acceptance_");
  pool = db.pool;
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM grants) AS g, (SELECT count(*)::int FROM work_assignments) AS a, (SELECT count(*)::int FROM store_manager_access) AS m")).rows,
    [{ g: 0, a: 0, m: 0 }], "the suite's own database starts with no grant, placement or store manager");
  today = (await pool.query<{ d: string }>("SELECT (now() AT TIME ZONE 'Asia/Kuwait')::date::text AS d")).rows[0]!.d;
  // root is StudentHub; Sultan Co (P) is a company under it with two stores.
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES ($1,'StudentHub',NULL),('P','Sultan Co',$1)", [ROOT]);
  for (const [key, name] of [["avenues", "Avenues"], ["marina", "Marina"]] as const) {
    shop[key] = randomUUID();
    await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,'P',$2,$3,$3)", [shop[key], name, "a".repeat(64)]);
  }
  const names = { amal: "Amal Saleh", badr: "Badr Ali", cara: `Cara <i>"J"</i> & Co`, stf: "Staff One", manager: "Avenues Manager", coManager: "Second Manager",
    otherManager: "Marina Manager", revoked: "Former Manager", owner: "Shop Owner", caller: "No Grant" } as const;
  for (const key of Object.keys(names) as (keyof typeof names)[]) {
    who[key] = `m05-${key.toLowerCase()}-${randomUUID()}`;
    await pool.query("INSERT INTO principals(id,display_name,email) VALUES($1,$2,$3)", [who[key], names[key], `${who[key]}@example.invalid`]);
  }
  await pool.query(`INSERT INTO grants(principal_id,org_id,role,scope) VALUES ($1,$5,'staff','subtree'),($2,'P','org-owner','self'),($3,$5,'candidate','self'),($4,$5,'candidate','self')`,
    [who.stf, who.owner, who.amal, who.cara, ROOT]);
  for (const [key, store] of [["manager", shop.avenues], ["coManager", shop.avenues], ["otherManager", shop.marina], ["revoked", shop.avenues]] as const)
    await pool.query("INSERT INTO store_manager_access (id, org_id, store_id, principal_id, granted_by) VALUES ($1, 'P', $2, $3, $4)", [randomUUID(), store, who[key], who.owner]);
  for (const [persona, id] of [["manager", who.manager], ["coManager", who.coManager], ["otherManager", who.otherManager], ["revoked", who.revoked], ["owner", who.owner],
    ["staff", who.stf], ["amal", who.amal], ["caller", who.caller]] as const) {
    sessions[persona] = token(); await logins.sessions.put({ id: sessions[persona], personId: id });
  }
  sessions.unknown = token();
  assert.equal((await pool.query("SELECT 1 FROM grants WHERE principal_id = $1", [who.caller])).rowCount, 0, "the caller starts with no grant");
  // Fixture only: the work lane's own service places Amal at Avenues now, Badr at Avenues (ended) and Cara at Avenues (starting later).
  for (const person of [who.amal, who.badr, who.cara]) await contract(person, shop.avenues);
  const service = new PlacementService({ store: new PostgresWorkPlacementStore(pool), grants: new PostgresAuthzStore(pool), newId: () => randomUUID() });
  for (const [personId, startDate, endDate] of [[who.amal, day(-30), null], [who.badr, day(-60), day(-20)], [who.cara, day(20), day(60)]] as const) {
    const out = await service.place(who.stf, { personId, storeId: shop.avenues, startDate, endDate });
    assert.equal(out.kind, "placed", `placed ${personId}: ${JSON.stringify(out)}`);
  }
});
after(async () => {
  // Close the login store's pool, drop the suite's own database, and remove the storage folder, each even if the step before fails.
  try { await logins?.close?.(); } finally { try { await dropDb?.(); } finally { if (documentParent) await rm(documentParent, { recursive: true, force: true }); } }
});

async function gateway(t: TestContext) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(db!.url), SAFE_WRITE_SIGNING_KEY: randomBytes(32).toString("base64"), WORK_LANE_ENABLED: "true",
    OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`,
    DOCUMENT_STORAGE: "synthetic-file", DOCUMENT_ROOT: documentRoot, DOCUMENT_ORG_ID: ROOT, DOCUMENT_ORIGIN: ORIGIN,
    DOCUMENT_SIGNING_KEY: Buffer.alloc(32, 41).toString("base64"),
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
  const documents = await createRuntimeCandidateDocumentsFromEnv(env);
  assert.ok(documents, "the documents runtime is configured");
  cleanups.push(() => documents.close());
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application, undefined, undefined, documents.service);
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  bases.set(t, base);
  return (path: string, persona: Persona | null, method: "GET" | "POST" = "GET", origin = ORIGIN) => fetch(base + path, { method, redirect: "manual",
    headers: { accept: "text/html", ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), origin, "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site" } });
}
type Call = Awaited<ReturnType<typeof gateway>>;

const validPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC", "base64");
const validJpeg = Buffer.from("ffd8ffc0000b080001000101011100ffda0008010100003f0001ffd9", "hex");
function validPdf(): Buffer {
  let value = "%PDF-1.4\n"; const offsets = [0];
  for (const [index, object] of ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>"].entries()) {
    offsets.push(value.length); value += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = value.length;
  value += `xref\n0 4\n0000000000 65535 f \n${offsets.slice(1).map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(value);
}
const PDF = validPdf();
async function upload(t: TestContext, slot: string, bytes: Buffer, mime: string) {
  const form = new FormData(); form.set("submission", `${Date.now()}.${randomUUID()}`); form.set("file", new Blob([Uint8Array.from(bytes)], { type: mime }), "synthetic");
  return fetch(`${bases.get(t)}/profile/documents/${slot}/upload`, { method: "POST", redirect: "manual", headers: { cookie: `__Host-studenthub_session=${sessions.amal}`, origin: ORIGIN, "sec-fetch-site": "same-origin" }, body: form });
}
let seeded: Promise<void> | undefined;
/** Amal uploads a photo, a CV and a civil ID front through her own documents page (once per run, by whichever test runs first). */
function seed(t: TestContext): Promise<void> {
  seeded ??= (async () => {
    for (const [slot, bytes, mime] of [["personal-photo", validJpeg, "image/jpeg"], ["resume", PDF, "application/pdf"], ["civil-id-front", validPng, "image/png"]] as const)
      assert.equal((await upload(t, slot, bytes, mime)).status, 303, `upload ${slot}: status`);
  })();
  return seeded;
}
const docs = (id: string) => `/workspace/stores/${shop.avenues}/candidates/${encodeURIComponent(id)}/documents`;
const openPath = (id: string, type: string) => `${docs(id)}/${type}/open`;
const size = (bytes: number) => bytes < 1024 ? `${bytes} bytes` : `${Math.round(bytes / 1024)} KB`;
const viewRows = async () => (await pool.query<{ viewer: string; subject: string; store: string; operation: string; type: string }>(
  "SELECT viewer_principal_id AS viewer, subject_principal_id AS subject, store_id::text AS store, operation, document_type AS type FROM store_document_views ORDER BY id")).rows;

test("M05_ACCEPT_LIST the store's manager sees the photo and CV of a person working there or starting later, with format, size and Open, and no civil ID", async (t) => {
  const call = await gateway(t);
  await seed(t);
  const before = await snapshot();
  const res = await onGatewayDay(() => call(docs(who.amal), "manager"));
  assert.equal(res.status, 200, "manager: Amal's documents page status");
  const page = await res.text();
  assert.ok(page.includes("<h1>Documents for Amal Saleh</h1>"), "manager: the page names the person");
  assert.ok(page.includes(`<a href="/workspace/stores/${shop.avenues}">Avenues</a>`), "manager: the breadcrumb names the store");
  assert.ok(page.includes(`<tr><th scope="row">Personal photo</th><td>On file</td><td>JPEG image</td><td>${size(validJpeg.length)}</td><td><form method="post" action="${openPath(who.amal, "personal-photo")}">`),
    "manager: the photo is on file, JPEG, its size, with an Open form");
  assert.ok(page.includes(`<tr><th scope="row">CV</th><td>On file</td><td>PDF</td><td>${size(PDF.length)}</td><td><form method="post" action="${openPath(who.amal, "resume")}">`),
    "manager: the CV is on file, PDF, its size, with an Open form");
  assert.equal(page.match(/<form method="post"/g)?.length, 2, "manager: exactly two Open forms");
  assert.ok(!page.includes("civil-id") && page.includes("Civil ID images are not shown to stores."), "manager: no civil ID row or link");
  const cara = await onGatewayDay(() => call(docs(who.cara), "manager"));
  assert.equal(cara.status, 200, "manager: a person starting later: status");
  const caraPage = await cara.text();
  assert.ok(caraPage.includes(`<h1>Documents for Cara &lt;i&gt;&quot;J&quot;&lt;/i&gt; &amp; Co</h1>`), "a person starting later: the name, escaped");
  assert.ok(caraPage.includes(`<tr><th scope="row">Personal photo</th><td>Missing</td>`) && caraPage.includes(`<tr><th scope="row">CV</th><td>Missing</td>`) && !caraPage.includes("<form method=\"post\""),
    "a person starting later: both missing, nothing to open");
  assert.deepEqual(await snapshot(), before, "reading the documents page: the compared tables and state.json unchanged");
});

test("M05_ACCEPT_OPEN opening the photo issues a short signed link that serves the uploaded bytes to that manager only; each step is recorded", async (t) => {
  const call = await gateway(t);
  await seed(t);
  const views = (await viewRows()).length;
  const open = await onGatewayDay(() => call(openPath(who.amal, "personal-photo"), "manager", "POST"));
  assert.equal(open.status, 303, "open the photo: status");
  const location = open.headers.get("location") ?? "";
  assert.match(location, /^\/workspace\/stores\/documents\/delivery\?t=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/, "open the photo: a short signed link");
  assert.deepEqual((await viewRows()).slice(views), [{ viewer: who.manager, subject: who.amal, store: shop.avenues, operation: "issue", type: "personal-photo" }], "the issue is recorded");
  const other = await call(location, "coManager");
  assert.equal(other.status, 404, "the same link, for another manager of the same store: status");
  assert.equal((await viewRows()).length, views + 1, "a refused delivery records nothing");
  const delivered = await call(location, "manager");
  assert.equal(delivered.status, 200, "the link, for the manager: status");
  assert.equal(delivered.headers.get("content-type"), "image/jpeg", "the link serves a JPEG");
  assert.deepEqual(Buffer.from(await delivered.arrayBuffer()), validJpeg, "the link serves the uploaded bytes exactly");
  assert.deepEqual((await viewRows()).slice(views + 1), [{ viewer: who.manager, subject: who.amal, store: shop.avenues, operation: "deliver", type: "personal-photo" }], "the delivery is recorded");
  const before = await snapshot();
  for (const [label, path] of [["the civil ID front", openPath(who.amal, "civil-id-front")], ["a missing document", openPath(who.cara, "resume")], ["an ended placement", openPath(who.badr, "resume")]] as const) {
    const res = await call(path, "manager", "POST");
    assert.equal(res.status, 404, `opening ${label}: status`);
    assert.equal(res.headers.get("location"), null, `opening ${label}: no link`);
  }
  assert.deepEqual(await snapshot(), before, "refused opens: the compared tables and state.json unchanged");
});

test("M05_ACCEPT_DENIED a sibling store's manager, the owner, staff, the person, a caller with no grant and an ended placement get not found; signed-out and unknown sessions sign in; a cross-site open is refused", async (t) => {
  const call = await gateway(t);
  await seed(t);
  const before = await snapshot();
  const unknown = await call(docs(`m05-nobody-${randomUUID()}`), "manager");
  assert.equal(unknown.status, 404, "an unknown person: status");
  const missing = await unknown.text();
  const refusals: Array<[Persona, string]> = [["otherManager", who.amal], ["owner", who.amal], ["staff", who.amal], ["amal", who.amal], ["caller", who.amal], ["manager", who.badr]];
  for (const [persona, id] of refusals) {
    const res = await call(docs(id), persona);
    const text = await res.text();
    assert.equal(res.status, 404, `${persona} ${id}: status`);
    assert.equal(text, missing, `${persona} ${id}: the same page as an unknown person`);
    const opened = await call(openPath(id, "personal-photo"), persona, "POST");
    assert.equal(opened.status, 404, `${persona} ${id}: open status`);
    assert.equal(opened.headers.get("location"), null, `${persona} ${id}: no link`);
  }
  const query = await call(`${docs(who.amal)}?x=1`, "manager");
  assert.equal(query.status, 404, "a query string: status");
  for (const path of [docs(who.amal)]) {
    const signedOut = await call(path, null);
    const body = await signedOut.text();
    assert.equal(signedOut.status, 401, `signed out ${path}: status`);
    const res = await call(path, "unknown");
    assert.deepEqual([res.status, await res.text()], [401, body], `an unknown session ${path}: the same as signed out`);
  }
  const cross = await call(openPath(who.amal, "personal-photo"), "manager", "POST", "https://elsewhere.test.invalid");
  assert.equal(cross.status, 403, "cross-site open: status");
  assert.equal(cross.headers.get("location"), null, "cross-site open: no link");
  assert.deepEqual(await snapshot(), before, "refused requests: the compared tables and state.json unchanged");
});

test("M05_ACCEPT_REVOKED revoking a manager's store access ends their sight on the next request", async (t) => {
  const call = await gateway(t);
  await seed(t);
  const live = await onGatewayDay(() => call(docs(who.amal), "revoked"));
  assert.equal(live.status, 200, "before revoking: status");
  await pool.query("UPDATE store_manager_access SET revoked_at = clock_timestamp(), revoked_by = $2 WHERE principal_id = $1 AND revoked_at IS NULL", [who.revoked, who.owner]);
  const missing = await (await call(docs(`m05-nobody-${randomUUID()}`), "manager")).text();
  const after = await call(docs(who.amal), "revoked");
  assert.deepEqual([after.status, await after.text()], [404, missing], "after revoking: the same page as an unknown person");
  assert.equal((await call(openPath(who.amal, "personal-photo"), "revoked", "POST")).status, 404, "after revoking: open status");
});

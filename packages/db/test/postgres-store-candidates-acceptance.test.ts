import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { PostgresWorkPlacementStore } from "@studenthub/db/work";
import { PlacementService, kuwaitDate } from "../../work/src/index.js";
import { longDate } from "../../reports/src/id-card-pdf.js";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { createRuntimeCandidateDocumentsFromEnv } from "../../../apps/gateway/src/candidate-documents-runtime.js";
import { FileDocumentStore } from "../../private-documents/src/index.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row M-02, a store manager's candidates (/workspace/stores/<storeId>/candidates
// and /workspace/stores/<storeId>/candidates/<personId>). It is not release verification: the row stays "built" until the
// separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv with the work lane switched on, and the candidate
// documents runtime on synthetic file storage so the person page's Documents link is wired; cookie sessions in
// login_sessions) runs over a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server,
// proven new and empty, migrated, used by every fixture write, the login store and the gateway, and dropped afterwards.
// Placements are made by the work lane's own PlacementService as StudentHub staff; store manager access is a
// store_manager_access row. The store's manager lists the people placed at the store, those working now first, and opens
// one person's placements there, newest first, with a Documents link while they work there now or start later. A sibling
// store's manager, the company owner, StudentHub staff, a placed person, a caller with no grant, a person placed only at
// another store and an unknown store get the shared unknown-path not found; a query string is refused; signed-out and
// unknown sessions get the sign-in page. Across these reads the hashes of the tables in COMPARED stay the same.

const BASE_URL = process.env.DATABASE_URL ?? "";
const ORIGIN = "https://studenthub.test.invalid";
const ROOT = "root";
const COMPARED = ["work_assignments", "store_manager_access", "principals", "grants", "organizations", "organization_stores", "login_sessions"] as const;
/** Never on a store's candidates pages: contracts and the email the fixture gives every person. (Links carry the person's id.) */
const NEVER = ["pay_contract", "payContractId", "contract", "@example.invalid"];
const ABEER = `Abeer <b>"Q"</b> & Co`;

type Persona = "manager" | "otherManager" | "owner" | "staff" | "amal" | "caller" | "unknown";
let documentParent = "", documentRoot = "";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, logins: PostgresLoginStore | undefined;
const shop: Record<"avenues" | "marina", string> = { avenues: "", marina: "" };
const who = {} as Record<"amal" | "abeer" | "cara" | "badr" | "stf" | "manager" | "otherManager" | "owner" | "caller", string>;
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
let today = "";
const day = (offset: number) => new Date(Date.parse(`${today}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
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
/**
 * The gateway decides "Working now", "Starts later" and "Ended" on its own Kuwait clock. Every placement edge is at least
 * five days from the fixture's date; this checks the gateway's Kuwait date before and after a read is within five days of it.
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
  documentParent = await mkdtemp(join(tmpdir(), "m02-acceptance-"));
  // Synthetic file storage, provisioned empty: only so the documents runtime is wired and the person page shows its link.
  documentRoot = join(documentParent, "store");
  await FileDocumentStore.create(documentRoot);
  // The drop is registered the moment the database exists, before anything else can fail.
  db = await isolatedImportDatabase(BASE_URL, "m02", (drop) => { dropDb = drop; }, "people_acceptance_");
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
  const names = { amal: "Amal Saleh", abeer: ABEER, cara: "Cara Jaber", badr: "Badr Ali", stf: "Staff One", manager: "Avenues Manager",
    otherManager: "Marina Manager", owner: "Shop Owner", caller: "No Grant" } as const;
  for (const key of Object.keys(names) as (keyof typeof names)[]) {
    who[key] = `m02-${key.toLowerCase()}-${randomUUID()}`;
    await pool.query("INSERT INTO principals(id,display_name,email) VALUES($1,$2,$3)", [who[key], names[key], `${who[key]}@example.invalid`]);
  }
  await pool.query(`INSERT INTO grants(principal_id,org_id,role,scope) VALUES ($1,$4,'staff','subtree'),($2,'P','org-owner','subtree'),($3,$4,'candidate','self')`,
    [who.stf, who.owner, who.amal, ROOT]);
  for (const [key, store] of [["manager", shop.avenues], ["otherManager", shop.marina]] as const)
    await pool.query("INSERT INTO store_manager_access (id, org_id, store_id, principal_id, granted_by) VALUES ($1, 'P', $2, $3, $4)", [randomUUID(), store, who[key], who.owner]);
  for (const [persona, id] of [["manager", who.manager], ["otherManager", who.otherManager], ["owner", who.owner], ["staff", who.stf], ["amal", who.amal], ["caller", who.caller]] as const) {
    sessions[persona] = token(); await logins.sessions.put({ id: sessions[persona], personId: id });
  }
  sessions.unknown = token();
  assert.equal((await pool.query("SELECT 1 FROM grants WHERE principal_id = $1", [who.caller])).rowCount, 0, "the caller starts with no grant");
  // Fixture only: the work lane's own service makes the placements, as StudentHub staff. At Avenues: Amal ended and now,
  // Abeer ended, Cara starting later. At Marina: Badr now.
  for (const [person, store] of [[who.amal, shop.avenues], [who.abeer, shop.avenues], [who.cara, shop.avenues], [who.badr, shop.marina]] as const) await contract(person, store);
  const service = new PlacementService({ store: new PostgresWorkPlacementStore(pool), grants: new PostgresAuthzStore(pool), newId: () => randomUUID() });
  for (const [personId, storeId, startDate, endDate] of [[who.amal, shop.avenues, day(-90), day(-61)], [who.amal, shop.avenues, day(-30), null],
    [who.abeer, shop.avenues, day(-50), day(-20)], [who.cara, shop.avenues, day(20), day(60)], [who.badr, shop.marina, day(-10), null]] as const) {
    const out = await service.place(who.stf, { personId, storeId, startDate, endDate });
    assert.equal(out.kind, "placed", `placed ${personId}: ${JSON.stringify(out)}`);
  }
});
after(async () => {
  // Close the login store's pool, drop the suite's own database, and remove the storage folder, each even if the step before fails.
  try { await logins?.close?.(); } finally { try { await dropDb?.(); } finally { if (documentParent) await rm(documentParent, { recursive: true, force: true }); } }
});

async function gateway(t: TestContext, enabled = true) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(db!.url), SAFE_WRITE_SIGNING_KEY: randomBytes(32).toString("base64"), ...(enabled ? { WORK_LANE_ENABLED: "true" } : {}),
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
  return (persona: Persona | null, path: string) => fetch(base + path, { redirect: "manual",
    headers: { accept: "text/html", ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), origin: ORIGIN, "sec-fetch-site": "same-origin" } });
}
type Call = Awaited<ReturnType<typeof gateway>>;
const list = (store = shop.avenues) => `/workspace/stores/${store}/candidates`;
const person = (id: string, store = shop.avenues) => `${list(store)}/${encodeURIComponent(id)}`;
/** A page: 200, and none of NEVER anywhere in the whole response. */
async function page(call: Call, persona: Persona, path: string): Promise<string> {
  const res = await onGatewayDay(() => call(persona, path));
  assert.equal(res.status, 200, `${persona} opens ${path}`);
  const text = await res.text();
  for (const word of NEVER) assert.equal(text.includes(word), false, `${persona} ${path}: ${word} never shows`);
  return text;
}
const row = (id: string, name: string, status: string) =>
  `<tr><th scope="row"><a href="/workspace/stores/${shop.avenues}/candidates/${esc(encodeURIComponent(id))}">${esc(name)}</a></th><td>${status}</td></tr>`;
const documentsLink = (id: string) => `<a class="text-link" href="/workspace/stores/${shop.avenues}/candidates/${esc(encodeURIComponent(id))}/documents">Documents</a>`;
/** The shared unknown-path not found, as an unknown store answers it. */
async function unknownPath(call: Call): Promise<string> {
  const res = await call("manager", list(randomUUID()));
  assert.equal(res.status, 404, "an unknown store: status");
  return res.text();
}

test("M02_ACCEPT_LIST the store's manager lists the people placed at the store, working now first, and no one from another store", async (t) => {
  const call = await gateway(t);
  const before = await snapshot();
  const html = await page(call, "manager", list());
  assert.ok(html.includes(`<nav aria-label="Breadcrumb"><a href="/workspace/my-stores">My stores</a> › <a href="/workspace/stores/${shop.avenues}">Avenues</a></nav><h1>Candidates</h1><p>People placed at Avenues, those working now first.</p>`),
    "manager: the Candidates page for Avenues");
  assert.ok(html.includes(`<tbody>${row(who.amal, "Amal Saleh", "Working now")}${row(who.abeer, ABEER, esc(`${longDate(day(-50))} to ${longDate(day(-20))}`))}`
    + `${row(who.cara, "Cara Jaber", esc(`${longDate(day(20))} to ${longDate(day(60))}`))}</tbody>`), "manager: Amal working now, then Abeer and Cara by name, in that order");
  assert.equal(html.match(/href="\/workspace\/stores\/[0-9a-f-]{36}\/candidates\/[^"]+"/g)?.length, 3, "manager: exactly three people linked");
  assert.equal(html.includes("Badr Ali") || html.includes(who.badr) || html.includes("Marina"), false, "manager: nothing of the sibling store's people");
  const marina = await page(call, "otherManager", list(shop.marina));
  assert.ok(marina.includes(`<a href="/workspace/stores/${shop.marina}/candidates/${esc(encodeURIComponent(who.badr))}">Badr Ali</a>`) && !marina.includes("Amal Saleh"), "Marina's manager: Badr only");
  assert.deepEqual(await snapshot(), before, "listing: the compared tables unchanged");
});

test("M02_ACCEPT_DETAIL a person's placements at the store, newest first, with a Documents link while they work there now or start later", async (t) => {
  const call = await gateway(t);
  const before = await snapshot();
  const amal = await page(call, "manager", person(who.amal));
  assert.ok(amal.includes(`<h1>Amal Saleh</h1>`), "the person's name is the title");
  assert.ok(amal.includes(`<a href="/workspace/stores/${shop.avenues}/candidates">Candidates</a></nav>`), "breadcrumbs back to the list");
  assert.ok(amal.includes(documentsLink(who.amal)), "working now: a Documents link");
  assert.ok(amal.includes(`<h2>Placements at Avenues</h2>`) && amal.includes(`<tbody><tr><th scope="row">${esc(`From ${longDate(day(-30))}`)}</th><td>Working now</td></tr>`
    + `<tr><th scope="row">${esc(`${longDate(day(-90))} to ${longDate(day(-61))}`)}</th><td>Ended</td></tr></tbody>`), "the current placement, then the ended one");
  const cara = await page(call, "manager", person(who.cara));
  assert.ok(cara.includes(`<td>Starts later</td>`) && cara.includes(documentsLink(who.cara)), "starting later: says so, with a Documents link");
  const abeer = await page(call, "manager", person(who.abeer));
  assert.ok(abeer.includes(`<h1>${esc(ABEER)}</h1>`) && !abeer.includes("<b>"), "a name with markup is escaped");
  assert.ok(abeer.includes(`<td>Ended</td>`) && !abeer.includes("/documents"), "an ended placement: no Documents link");
  const missing = await unknownPath(call);
  for (const [label, path] of [["a person placed only at the sibling store", person(who.badr)], ["a person never placed", person(`m02-nobody-${randomUUID()}`)]] as const) {
    const res = await call("manager", path);
    assert.deepEqual([res.status, await res.text()], [404, missing], `${label}: the shared not found`);
  }
  assert.deepEqual(await snapshot(), before, "opening a person: the compared tables unchanged");
});

test("M02_ACCEPT_DENIED a sibling store's manager, the owner, staff, a placed person and a caller with no grant get the shared not found; a query string is refused; signed-out and unknown sessions sign in", async (t) => {
  const call = await gateway(t);
  const before = await snapshot();
  const missing = await unknownPath(call);
  for (const persona of ["otherManager", "owner", "staff", "amal", "caller"] as const)
    for (const [label, path] of [["list", list()], ["person", person(who.amal)]] as const) {
      const res = await call(persona, path);
      const text = await res.text();
      assert.equal(res.status, 404, `${persona} ${label}: status`);
      assert.equal(text, missing, `${persona} ${label}: the shared not found`);
    }
  const query = await call("manager", `${list()}?all=1`);
  assert.equal(query.status, 400, "a query string: status");
  assert.equal((await query.text()).includes("Amal Saleh"), false, "a query string: no names");
  for (const [label, path] of [["list", list()], ["person", person(who.amal)]] as const) {
    const signedOut = await call(null, path);
    const body = await signedOut.text();
    assert.equal(signedOut.status, 401, `signed out ${label}: status`);
    const res = await call("unknown", path);
    assert.deepEqual([res.status, await res.text()], [401, body], `an unknown session ${label}: the same as signed out`);
  }
  assert.deepEqual(await snapshot(), before, "refused reads: the compared tables unchanged");
});

test("M02_ACCEPT_OFF with the work lane switched off the pages answer unavailable, even to the store's manager", async (t) => {
  const call = await gateway(t, false);
  for (const path of [list(), person(who.amal)]) {
    const res = await call("manager", path);
    assert.equal(res.status, 503, `${path}: unavailable`);
    const body = await res.text();
    assert.ok(body.includes("<h1>Candidates unavailable</h1>"), `${path}: unavailable page`);
    assert.equal(body.includes("Amal Saleh"), false, `${path}: nothing of the people`);
  }
});

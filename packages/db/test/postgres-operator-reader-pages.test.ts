import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore, runMigrations } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";

// Access lane A-20, activation evidence for the two read-page opt-ins: the operations report (#896) and the
// people list (#902). The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in
// login_sessions) runs over a synthetic PostgreSQL fixture, with OPERATOR_READER_PAGES on and off.
//
// The reader's people list has its own row (no person id, no Universe name behind a written one, the nationality's
// name) and its own search (only what the list shows). Staff keep the full row and every search form. This is evidence
// for the activation decision, not the decision; nothing here switches a page on.

const URL = process.env.DATABASE_URL ?? "";
const letters = () => randomUUID().replaceAll("-", "").replace(/[0-9]/g, "").slice(0, 8);
const TOKEN = `Evidence${letters()}`;
const HIDDEN_NAME = `Hidden${letters()}`;
const PHONE = `+9655${String(Math.floor(Math.random() * 1e7)).padStart(7, "0")}`;
const HANDLE = `ev${randomUUID().replaceAll("-", "").slice(0, 10)}`;
const LEGACY_ID = String(100000 + Math.floor(Math.random() * 800000));
const NATION = `Nation${letters()}`;
// Two more people the list shows, for the positive name cases: one with a written Arabic name, and one with no written
// name, whose shown name is the Universe name.
const ARABIC_LETTERS = "ابتثجحخدذرزسشصضطظعغفقكلمنهوي";
// The suites and their mutation harness share one database and leave their rows, so the name and the prefix searched
// must be unique per run: ten letters drawn from all 28, and a six-letter prefix (28^6 choices). A three-letter prefix
// (16^3 choices before) matched an earlier run's person; DECOY below pins that a row sharing a short prefix stays out.
const ARABIC = [...randomBytes(10)].map((b) => ARABIC_LETTERS[b % ARABIC_LETTERS.length]).join("");
const ARABIC_PREFIX = ARABIC.slice(0, 6);
// Shares the first three letters with ARABIC and differs at the fourth, so a short prefix finds both people.
const DECOY_ARABIC = `${ARABIC.slice(0, 3)}${ARABIC_LETTERS[(ARABIC_LETTERS.indexOf(ARABIC[3]!) + 1) % ARABIC_LETTERS.length]}${ARABIC.slice(4)}`;
const SPOKEN = `Spoken${letters()}`;
const FALLBACK = `Fallback${letters()}`;
const READER_FIELDS = ["arabicName", "civilState", "detailsMissing", "employeeId", "imported", "name", "nationality", "phoneLast4", "workStatus"];
const STAFF_FIELDS = ["arabicName", "civilState", "detailsMissing", "employeeId", "imported", "name", "nationality", "phoneLast4", "principalId", "universeName", "workStatus"];
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore, nationId: string, arabicId: string, decoyId: string, fallbackId: string;
const who: Record<"staff" | "reader" | "dual" | "paused" | "revoked" | "nobody" | "pausedNobody" | "subject" | "admin", string> = {} as never;
const sessions: Partial<Record<keyof typeof who, string>> = {};

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: URL });
  await authz.upsertOrganization(createOrganization({ id: "root", name: "StudentHub" }));
  for (const key of Object.keys({ staff: 1, reader: 1, dual: 1, paused: 1, revoked: 1, nobody: 1, pausedNobody: 1, subject: 1, admin: 1 }) as (keyof typeof who)[]) {
    who[key] = `a20ev-${key}-${randomUUID()}`;
    await authz.registerPrincipal(createPrincipal({ id: who[key], pbuuids: [], displayName: key === "subject" ? `Universe ${HIDDEN_NAME}` : `Person ${key}`, email: `${who[key]}@example.invalid` }));
    if (key !== "subject" && key !== "admin") {
      sessions[key] = (key.slice(0, 1) + randomUUID().replaceAll("-", "")).padEnd(43, "x").slice(0, 43);
      await logins.sessions.put({ id: sessions[key]!, personId: who[key] });
    }
  }
  // who.admin only signs the fixture rows (granted_by, paused_by); it needs no grant, and a database holds one root admin.
  for (const key of ["staff", "dual"] as const) await authz.grantMany(who[key], [{ orgId: "root", role: "staff", scope: "subtree" }]);
  for (const key of ["reader", "dual", "paused", "revoked"] as const) {
    await pool.query("INSERT INTO operator_read_access (id, principal_id, granted_by) VALUES ($1, $2, $3)", [randomUUID(), who[key], who.admin]);
  }
  await pool.query("UPDATE operator_read_access SET revoked_at = now(), revoked_by = $2 WHERE principal_id = $1 AND revoked_at IS NULL", [who.revoked, who.admin]);
  for (const key of ["paused", "pausedNobody"] as const) {
    await pool.query("INSERT INTO account_pauses (id, principal_id, paused_by, reason, suspended_grants, suspended_stores) VALUES ($1, $2, $3, 'Evidence fixture', '[]', '[]')", [randomUUID(), who[key], who.admin]);
  }
  // The person the list shows: a written name over a different Universe name, a nationality, an employee id, and a full
  // phone and profile handle that the list itself never shows.
  nationId = randomUUID();
  await pool.query("INSERT INTO catalogue_items(id,catalogue_type,name,normalized_name,status,created_by_ref,updated_by_ref,created_at,updated_at) VALUES($1,'country',$2,$2,'active',$3,$3,now(),now())", [nationId, NATION, "a".repeat(64)]);
  await pool.query(`INSERT INTO person_profiles(principal_id,display_name,display_name_written_at,phone,phone_written_at,profile_handle,profile_handle_written_at,job_search_status,job_search_status_written_at,nationality_id,nationality_id_written_at)
    VALUES($1,$2,now(),$3,now(),$4,now(),'active',now(),$5,now())`, [who.subject, `${TOKEN} Person`, PHONE, HANDLE, nationId]);
  await pool.query("INSERT INTO legacy_account_links(principal_id,legacy_candidate_id,linked_by_ref,method) VALUES($1,$2,$3,'staff')", [who.subject, LEGACY_ID, "c".repeat(64)]);
  arabicId = `a20ev-arabic-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id: arabicId, pbuuids: [], displayName: "Person arabic", email: `${arabicId}@example.invalid` }));
  await pool.query(`INSERT INTO person_profiles(principal_id,display_name,display_name_written_at,arabic_name,arabic_name_written_at,job_search_status,job_search_status_written_at)
    VALUES($1,$2,now(),$3,now(),'active',now())`, [arabicId, `${SPOKEN} Person`, `${ARABIC} نور`]);
  decoyId = `a20ev-decoy-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id: decoyId, pbuuids: [], displayName: "Person decoy", email: `${decoyId}@example.invalid` }));
  await pool.query(`INSERT INTO person_profiles(principal_id,display_name,display_name_written_at,arabic_name,arabic_name_written_at,job_search_status,job_search_status_written_at)
    VALUES($1,$2,now(),$3,now(),'active',now())`, [decoyId, `Decoy${letters()} Person`, `${DECOY_ARABIC} نور`]);
  fallbackId = `a20ev-fallback-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id: fallbackId, pbuuids: [], displayName: `Universe ${FALLBACK}`, email: `${fallbackId}@example.invalid` }));
  await pool.query("INSERT INTO person_profiles(principal_id,job_search_status,job_search_status_written_at) VALUES($1,'active',now())", [fallbackId]);
});
after(async () => { await logins?.close?.(); await pool?.end(); });

async function gateway(t: TestContext, pages: string | undefined) {
  // The comms wiring reads the env it is given and the profile wiring reads process.env; production passes
  // process.env to both, so the fixture sets both the same way.
  const before = process.env.OPERATOR_READER_PAGES;
  if (pages === undefined) delete process.env.OPERATOR_READER_PAGES; else process.env.OPERATOR_READER_PAGES = pages;
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: URL, OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: "https://studenthub.test.invalid/login/callback", OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: "https://studenthub.test.invalid/profile", ...(pages === undefined ? {} : { OPERATOR_READER_PAGES: pages }),
  };
  let runtime;
  try { runtime = createRuntimeLoginFromEnv(env)!; } finally { if (before === undefined) delete process.env.OPERATOR_READER_PAGES; else process.env.OPERATOR_READER_PAGES = before; }
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  t.after(async () => { server.closeAllConnections(); server.close(); await runtime.close(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  return (path: string, persona: keyof typeof sessions, accept = "text/html", method = "GET") => fetch(base + path, { method, redirect: "manual",
    headers: { accept, cookie: `__Host-studenthub_session=${sessions[persona]}`, origin: "https://studenthub.test.invalid", "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" },
    ...(method === "GET" ? {} : { body: "q=x" }) });
}
type Call = Awaited<ReturnType<typeof gateway>>;

/** The refusal each path gives someone with no access, pinned; the reader must get the same status, type and bytes. */
const expectedDenial = (path: string) => path.startsWith("/workspace?") ? 403 : 404;
async function denied(call: Call, path: string, persona: keyof typeof sessions, accept = "text/html", method = "GET") {
  const [actual, nobody] = [await call(path, persona, accept, method), await call(path, "nobody", accept, method)];
  const message = `${method} ${path} ${accept} as ${persona}`;
  assert.equal(nobody.status, expectedDenial(path), `${message}: someone with no access is refused`);
  assert.equal(actual.status, expectedDenial(path), `${message} status`);
  assert.match(actual.headers.get("content-type") ?? "", accept === "application/json" && method === "GET" ? /^application\/json/ : /^text\/html|^application\/json/, `${message} content-type`);
  assert.equal(actual.headers.get("content-type"), nobody.headers.get("content-type"), `${message} content-type as no access`);
  const body = await actual.text();
  assert.equal(body, await nobody.text(), `${message} body`);
  assert.doesNotMatch(body, new RegExp(`${TOKEN}|${HIDDEN_NAME}`), `${message} shows no list row`);
}

const OPERATIONS = [["/reports/operations", "text/html"], ["/reports/operations", "application/json"]] as const;
const PEOPLE = [[`/workspace/people?q=${TOKEN}`, "text/html"], [`/workspace/people?q=${TOKEN}`, "application/json"]] as const;
const PAGES = [...OPERATIONS, ...PEOPLE] as const;
const ADJACENT = () => [
  `/workspace/people/${who.subject}`, `/workspace/people/${who.subject}/lifecycle`, `/workspace/people/${who.subject}/merge`,
  `/workspace/people/${who.subject}/message`, `/workspace/people/${who.subject}/emails`, `/workspace/people/${who.subject}/documents`,
  "/workspace/statistics", "/workspace/statistics/firings", "/workspace/statistics/recruiters", "/workspace/id-cards",
  "/admin/access", `/admin/access/people/${who.subject}`, "/workspace?org_id=root&role=staff",
];
type ReaderJson = { rows: Record<string, unknown>[]; readerOnly?: boolean; active?: unknown; total: number };
const people = async (call: Call, persona: keyof typeof sessions, query: Record<string, string>) =>
  await (await call(`/workspace/people?${new URLSearchParams(query)}`, persona, "application/json")).json() as ReaderJson;

test("A20_EVIDENCE_OFF with OPERATOR_READER_PAGES unset or empty, every reader persona is refused as someone with no access is; staff keep both pages", async (t) => {
  for (const pages of [undefined, ""]) {
    const call = await gateway(t, pages);
    for (const persona of ["reader", "paused", "revoked"] as const) {
      for (const [path, accept] of PAGES) await denied(call, path, persona, accept);
      for (const path of ADJACENT()) await denied(call, path, persona);
    }
    for (const [path, accept] of PAGES) assert.equal((await call(path, "staff", accept)).status, 200, `staff ${path} ${accept}`);
  }
});

test("A20_EVIDENCE_FLAGS each page switches on alone: operations alone keeps people closed, people alone keeps operations closed", async (t) => {
  for (const [pages, open, closed] of [["operations", OPERATIONS, PEOPLE], ["people", PEOPLE, OPERATIONS]] as const) {
    const call = await gateway(t, pages);
    for (const [path, accept] of open) assert.equal((await call(path, "reader", accept)).status, 200, `${pages}: ${path} ${accept} open`);
    for (const [path, accept] of closed) await denied(call, path, "reader", accept);
    for (const path of ADJACENT()) await denied(call, path, "reader");
    for (const [path, accept] of PAGES) assert.equal((await call(path, "staff", accept)).status, 200, `${pages}: staff ${path} ${accept}`);
  }
});

test("A20_EVIDENCE_FIELDS switched on, the reader's row is the reader projection: no person id, no hidden Universe name, nationality by name, phone suffix only; both pages are no-store", async (t) => {
  const call = await gateway(t, "operations,people");
  for (const [path, accept] of PAGES) {
    const response = await call(path, "reader", accept);
    assert.equal(response.status, 200, `${path} ${accept}`);
    assert.equal(response.headers.get("cache-control"), "no-store", `${path} ${accept} cache-control`);
    const body = await response.text();
    assert.ok(!body.includes(PHONE) && !body.includes(PHONE.slice(4)), `${path} ${accept} never carries the full phone`);
    assert.ok(!body.includes(HANDLE), `${path} ${accept} never carries the profile handle`);
    assert.ok(!body.includes(`${who.subject}@example.invalid`), `${path} ${accept} never carries an email`);
    assert.ok(!body.includes(who.subject), `${path} ${accept} never carries the person id`);
    assert.ok(!body.includes(HIDDEN_NAME), `${path} ${accept} never carries the Universe name behind the written one`);
    // The HTML filter offers every nationality by id (the filter vocabulary); the reader's JSON rows carry none.
    if (accept === "application/json") assert.ok(!body.includes(nationId), `${path} ${accept} never carries the nationality id in a row`);
  }
  const json = await people(call, "reader", { q: TOKEN });
  assert.equal(json.readerOnly, true);
  assert.equal("active" in json, false);
  assert.deepEqual(json.rows, [{ name: `${TOKEN} Person`, arabicName: null, workStatus: "active", nationality: NATION, detailsMissing: json.rows[0]!.detailsMissing,
    civilState: "none", imported: true, employeeId: `C${LEGACY_ID}`, phoneLast4: PHONE.slice(-4) }]);
  assert.deepEqual(Object.keys(json.rows[0]!).sort(), READER_FIELDS);
  // Staff keep the full row.
  const staff = await people(call, "staff", { q: TOKEN });
  assert.deepEqual(Object.keys(staff.rows[0]!).sort(), STAFF_FIELDS);
  assert.equal(staff.rows[0]!.principalId, who.subject);
  assert.equal(staff.rows[0]!.universeName, `Universe ${HIDDEN_NAME}`);
  assert.equal(staff.rows[0]!.detailsMissing, json.rows[0]!.detailsMissing);
  const html = await (await call(`/workspace/people?q=${TOKEN}`, "reader")).text();
  assert.match(html, new RegExp(`<th scope="row">${TOKEN} Person <span class="badge">Imported</span> <span class="field-meta">C${LEGACY_ID}</span></th><td>Actively looking</td><td>${NATION}</td>`));
  assert.doesNotMatch(html, /href="\/workspace\/people\//);
  assert.match(html, /Read-only view\. Person pages are not open to read-only admin\./);
  const operations = await (await call("/reports/operations", "reader")).text();
  assert.match(operations, /Read-only view\. The other reports are not open to read-only admin\./);
  assert.doesNotMatch(operations, /<h2>Reports<\/h2>/);
});

test("A20_EVIDENCE_SEARCH switched on, the reader searches only what the list shows; staff keep every search form", async (t) => {
  const call = await gateway(t, "people");
  const finds = async (persona: "reader" | "staff", q: string) => {
    const json = await people(call, persona, { q });
    return persona === "reader" ? json.rows.some((row) => row.name === `${TOKEN} Person`) : json.rows.some((row) => row.principalId === who.subject);
  };
  const forms: [string, string, boolean][] = [
    ["shown name", TOKEN, true], ["employee id", `C${LEGACY_ID}`, true], ["the four shown phone digits", PHONE.slice(-4), true],
    ["full phone", PHONE, false], ["phone without the country code", PHONE.slice(4), false], ["more than the four shown digits", PHONE.slice(-5), false],
    ["profile handle", HANDLE, false], ["Universe name behind the written one", HIDDEN_NAME, false],
  ];
  for (const [form, q, reader] of forms) {
    assert.equal(await finds("reader", q), reader, `reader: ${form}`);
    assert.equal(await finds("staff", q), true, `staff: ${form}`);
  }
  assert.equal(await finds("reader", `${who.subject}@example.invalid`), false, "email is no search form for anyone");
  for (const query of ["x=1", "q=a&q=b", "status=hired", "page=0", "nationality=nope"]) {
    assert.equal((await call(`/workspace/people?${query}`, "reader", "application/json")).status, 400, `rejects ${query}`);
  }
  // Filters: the person is in exactly the lists that match.
  const filtered: [Record<string, string>, boolean][] = [
    [{ status: "active" }, true], [{ status: "not_looking" }, false], [{ status: "unset" }, false],
    [{ nationality: nationId }, true], [{ nationality: randomUUID() }, false],
    [{ civil: "none" }, true], [{ civil: "checked" }, false],
    [{ details: "missing" }, true], [{ details: "complete" }, false],
  ];
  for (const [filter, included] of filtered) {
    const json = await people(call, "reader", { q: TOKEN, ...filter });
    assert.equal(json.rows.some((row) => row.name === `${TOKEN} Person`), included, `filter ${JSON.stringify(filter)}`);
    assert.equal(json.total, included ? 1 : 0, `filter ${JSON.stringify(filter)} total`);
  }
});

test("A20_EVIDENCE_SHOWN_NAMES switched on, the reader finds a person by the shown Arabic name and by the Universe name the list shows when no name is written", async (t) => {
  const call = await gateway(t, "people");
  // The Arabic name, whole and as a prefix: the reader's row carries it, and staff find the same person.
  // Control: a person whose Arabic name shares a short prefix is a real collision, and the searches below still find one.
  const short = await people(call, "staff", { q: ARABIC.slice(0, 3) });
  const shortIds = short.rows.map((row) => row.principalId);
  assert.ok(shortIds.includes(arabicId) && shortIds.includes(decoyId), "a three-letter prefix finds the person and the colliding decoy");
  for (const q of [ARABIC, ARABIC_PREFIX, `${ARABIC} نور`]) {
    const json = await people(call, "reader", { q });
    assert.equal(json.readerOnly, true, `reader ${q}`);
    assert.equal(json.total, 1, `reader finds one person by the Arabic name ${q}`);
    assert.deepEqual(Object.keys(json.rows[0]!).sort(), READER_FIELDS, `reader row fields ${q}`);
    assert.equal(json.rows[0]!.arabicName, `${ARABIC} نور`, `reader row Arabic name ${q}`);
    assert.equal(json.rows[0]!.name, `${SPOKEN} Person`, `reader row written name ${q}`);
    const staff = await people(call, "staff", { q });
    assert.deepEqual(staff.rows.map((row) => row.principalId), [arabicId], `staff ${q}`);
  }
  const arabicHtml = await (await call(`/workspace/people?${new URLSearchParams({ q: ARABIC })}`, "reader")).text();
  assert.match(arabicHtml, new RegExp(`<th scope="row">${SPOKEN} Person`), "reader page shows the person without a link");
  assert.ok(arabicHtml.includes(`${ARABIC} نور`), "reader page shows the Arabic name");
  assert.ok(!arabicHtml.includes(arabicId), "reader page carries no person id");
  // No written name: the list shows the Universe name, so the reader can search it.
  for (const q of [FALLBACK, `Universe ${FALLBACK}`]) {
    const json = await people(call, "reader", { q });
    assert.equal(json.total, 1, `reader finds the person by the shown Universe name ${q}`);
    assert.deepEqual(Object.keys(json.rows[0]!).sort(), READER_FIELDS, `reader row fields ${q}`);
    assert.equal(json.rows[0]!.name, `Universe ${FALLBACK}`, `reader row shows the Universe name ${q}`);
    const staff = await people(call, "staff", { q });
    assert.deepEqual(staff.rows.map((row) => row.principalId), [fallbackId], `staff ${q}`);
  }
  const fallbackHtml = await (await call(`/workspace/people?q=${FALLBACK}`, "reader")).text();
  assert.match(fallbackHtml, new RegExp(`<th scope="row">Universe ${FALLBACK}`), "reader page shows the Universe name without a link");
  assert.ok(!fallbackHtml.includes(fallbackId), "reader page carries no person id");
  // The written name still hides the Universe name behind it.
  assert.equal((await people(call, "reader", { q: HIDDEN_NAME })).total, 0, "reader: Universe name behind a written one");
});

test("A20_EVIDENCE_PERSONAS switched on: staff and dual-role staff keep the staff pages; paused and revoked readers are refused", async (t) => {
  const call = await gateway(t, "operations,people");
  for (const persona of ["staff", "dual"] as const) {
    const json = await people(call, persona, { q: TOKEN });
    assert.equal(json.readerOnly, undefined, `${persona} people`);
    assert.equal((json.active as { role: string } | undefined)?.role, "staff", `${persona} people`);
    assert.equal(json.rows[0]!.principalId, who.subject, `${persona} full row`);
    assert.equal(await (await people(call, persona, { q: HANDLE })).rows.length, 1, `${persona} keeps handle search`);
    const html = await (await call(`/workspace/people?q=${TOKEN}`, persona)).text();
    assert.match(html, new RegExp(`<a href="/workspace/people/${who.subject}">`), `${persona} links the person`);
    const operations = await (await call("/reports/operations", persona)).text();
    assert.match(operations, /<h2>Reports<\/h2>/, `${persona} operations`);
    assert.doesNotMatch(operations, /Read-only view/, `${persona} operations`);
    assert.equal((await call(`/workspace/people/${who.subject}`, persona)).status, 200, `${persona} person page`);
  }
  for (const [path, accept] of PAGES) await denied(call, path, "revoked", accept);
  // A paused account is refused at the login pause gate before any page is chosen: a 404, the same as for another
  // paused account without the row.
  for (const [path, accept] of PAGES) {
    const [paused, pausedNobody] = [await call(path, "paused", accept), await call(path, "pausedNobody", accept)];
    assert.equal(paused.status, 404, `paused ${path} ${accept}`);
    assert.equal(pausedNobody.status, 404, `paused without the row ${path} ${accept}`);
    assert.equal(paused.headers.get("content-type"), pausedNobody.headers.get("content-type"));
    const body = await paused.text();
    assert.equal(body, await pausedNobody.text(), `paused ${path} ${accept} body`);
    assert.doesNotMatch(body, new RegExp(TOKEN));
  }
});

test("A20_EVIDENCE_ADJACENT switched on, the reader opens nothing next to the two pages: person pages, other reports, access and every write", async (t) => {
  const call = await gateway(t, "operations,people");
  for (const path of ADJACENT()) {
    for (const accept of ["text/html", "application/json"]) await denied(call, path, "reader", accept);
  }
  for (const path of ["/reports/operations", "/workspace/people", `/workspace/people/${who.subject}/warnings`, `/workspace/people/${who.subject}/message`, "/admin/access/reader-preview"]) {
    for (const method of ["POST", "PUT", "DELETE"]) await denied(call, path, "reader", "text/html", method);
  }
});

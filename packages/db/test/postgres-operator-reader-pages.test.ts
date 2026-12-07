import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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
// This is evidence for a decision, not the decision. Which list fields and which search forms a read-only admin
// may use stays open with GPT and the owner; the tests below record what the reader gets today so that decision
// can be made on facts. Nothing here switches a page on.

const URL = process.env.DATABASE_URL ?? "";
const TOKEN = `Evidence${randomUUID().replaceAll("-", "").replace(/[0-9]/g, "").slice(0, 8)}`;
const PHONE = `+9655${String(Math.floor(Math.random() * 1e7)).padStart(7, "0")}`;
const HANDLE = `ev${randomUUID().replaceAll("-", "").slice(0, 10)}`;
const ROW_FIELDS = ["arabicName", "civilState", "detailsMissing", "employeeId", "imported", "name", "nationality", "phoneLast4", "principalId", "universeName", "workStatus"];
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore;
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
    await authz.registerPrincipal(createPrincipal({ id: who[key], pbuuids: [], displayName: key === "subject" ? `Universe ${TOKEN}` : `Person ${key}`, email: `${who[key]}@example.invalid` }));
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
  // The person the list shows: a written name, a full phone and a profile handle that the list itself never shows.
  await pool.query(`INSERT INTO person_profiles(principal_id,display_name,display_name_written_at,phone,phone_written_at,profile_handle,profile_handle_written_at,job_search_status,job_search_status_written_at)
    VALUES($1,$2,now(),$3,now(),$4,now(),'active',now())`, [who.subject, `${TOKEN} Person`, PHONE, HANDLE]);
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

async function sameAsNobody(call: Call, path: string, persona: keyof typeof sessions, accept = "text/html", method = "GET") {
  const [actual, nobody] = [await call(path, persona, accept, method), await call(path, "nobody", accept, method)];
  const message = `${method} ${path} ${accept} as ${persona}`;
  assert.equal(actual.status, nobody.status, `${message} status`);
  assert.equal(actual.headers.get("content-type"), nobody.headers.get("content-type"), `${message} content-type`);
  const body = await actual.text();
  assert.equal(body, await nobody.text(), `${message} body`);
  assert.doesNotMatch(body, new RegExp(TOKEN), `${message} shows no list row`);
}

const PAGES = [["/reports/operations", "text/html"], ["/reports/operations", "application/json"], [`/workspace/people?q=${TOKEN}`, "text/html"], [`/workspace/people?q=${TOKEN}`, "application/json"]] as const;
const ADJACENT = () => [
  `/workspace/people/${who.subject}`, `/workspace/people/${who.subject}/lifecycle`, `/workspace/people/${who.subject}/merge`,
  `/workspace/people/${who.subject}/message`, `/workspace/people/${who.subject}/emails`, `/workspace/people/${who.subject}/documents`,
  "/workspace/statistics", "/workspace/statistics/firings", "/workspace/statistics/recruiters", "/workspace/id-cards",
  "/admin/access", `/admin/access/people/${who.subject}`, "/workspace?org_id=root&role=staff",
];

test("A20_EVIDENCE_OFF with OPERATOR_READER_PAGES unset or empty, every reader persona gets what someone with no access gets; staff keep both pages", async (t) => {
  for (const pages of [undefined, ""]) {
    const call = await gateway(t, pages);
    for (const persona of ["reader", "paused", "revoked"] as const) {
      for (const [path, accept] of PAGES) await sameAsNobody(call, path, persona, accept);
      for (const path of ADJACENT()) await sameAsNobody(call, path, persona);
    }
    for (const [path, accept] of PAGES) assert.equal((await call(path, "staff", accept)).status, 200, `staff ${path} ${accept}`);
  }
});

test("A20_EVIDENCE_FIELDS switched on, the reader's list rows carry exactly the staff projection with a phone suffix only, and both pages are no-store", async (t) => {
  const call = await gateway(t, "operations,people");
  for (const [path, accept] of PAGES) {
    const response = await call(path, "reader", accept);
    assert.equal(response.status, 200, `${path} ${accept}`);
    assert.equal(response.headers.get("cache-control"), "no-store", `${path} ${accept} cache-control`);
    const body = await response.text();
    assert.ok(!body.includes(PHONE) && !body.includes(PHONE.slice(4)), `${path} ${accept} never carries the full phone`);
    assert.ok(!body.includes(HANDLE), `${path} ${accept} never carries the profile handle`);
    assert.ok(!body.includes(`${who.subject}@example.invalid`), `${path} ${accept} never carries an email`);
  }
  const json = await (await call(`/workspace/people?q=${TOKEN}`, "reader", "application/json")).json() as { rows: Record<string, unknown>[]; readerOnly?: boolean; active?: unknown };
  assert.equal(json.readerOnly, true);
  assert.equal("active" in json, false);
  assert.equal(json.rows.length, 1);
  const row = json.rows[0]!;
  assert.deepEqual(Object.keys(row).sort(), ROW_FIELDS, "the reader's row fields (open for approval)");
  assert.equal(row.principalId, who.subject, "the row carries the person id (open for approval)");
  assert.equal(row.name, `${TOKEN} Person`);
  assert.equal(row.phoneLast4, PHONE.slice(-4));
  const staffJson = await (await call(`/workspace/people?q=${TOKEN}`, "staff", "application/json")).json() as { rows: Record<string, unknown>[] };
  assert.deepEqual(staffJson.rows, json.rows, "the reader gets the staff projection, no more");
  const html = await (await call(`/workspace/people?q=${TOKEN}`, "reader")).text();
  assert.match(html, new RegExp(`<th scope="row">${TOKEN} Person`));
  assert.doesNotMatch(html, /href="\/workspace\/people\//);
  assert.match(html, /Read-only view\. Person pages are not open to read-only admin\./);
  const operations = await (await call("/reports/operations", "reader")).text();
  assert.match(operations, /Read-only view\. The other reports are not open to read-only admin\./);
  assert.doesNotMatch(operations, /<h2>Reports<\/h2>/);
});

test("A20_EVIDENCE_SEARCH switched on, the reader has the staff search forms, including ones that match data the list does not show (open for approval)", async (t) => {
  const call = await gateway(t, "people");
  const finds = async (q: string) => {
    const json = await (await call(`/workspace/people?${new URLSearchParams({ q })}`, "reader", "application/json")).json() as { rows: { principalId: string }[] };
    return json.rows.some((row) => row.principalId === who.subject);
  };
  // Recorded as they are today; whether a read-only admin keeps each form is the open decision.
  assert.equal(await finds(TOKEN), true, "name");
  assert.equal(await finds(PHONE), true, "full phone, which the list masks");
  assert.equal(await finds(PHONE.slice(4)), true, "phone without the country code");
  assert.equal(await finds(PHONE.slice(-4)), true, "phone suffix");
  assert.equal(await finds(HANDLE), true, "profile handle, which the list does not show");
  assert.equal(await finds(`${who.subject}@example.invalid`), false, "email is not a search form");
  for (const query of ["x=1", "q=a&q=b", "status=hired", "page=0"]) {
    assert.equal((await call(`/workspace/people?${query}`, "reader", "application/json")).status, 400, `rejects ${query}`);
  }
  for (const filter of ["status=active", "details=missing", "civil=none"]) {
    assert.equal((await call(`/workspace/people?q=${TOKEN}&${filter}`, "reader", "application/json")).status, 200, `filter ${filter}`);
  }
});

test("A20_EVIDENCE_PERSONAS switched on: staff and dual-role staff keep the staff pages; paused and revoked readers get what someone with no access gets", async (t) => {
  const call = await gateway(t, "operations,people");
  for (const persona of ["staff", "dual"] as const) {
    const people = await (await call(`/workspace/people?q=${TOKEN}`, persona, "application/json")).json() as { readerOnly?: boolean; active?: { role: string } };
    assert.equal(people.readerOnly, undefined, `${persona} people`);
    assert.equal(people.active?.role, "staff", `${persona} people`);
    const html = await (await call(`/workspace/people?q=${TOKEN}`, persona)).text();
    assert.match(html, new RegExp(`<a href="/workspace/people/${who.subject}">`), `${persona} links the person`);
    const operations = await (await call("/reports/operations", persona)).text();
    assert.match(operations, /<h2>Reports<\/h2>/, `${persona} operations`);
    assert.doesNotMatch(operations, /Read-only view/, `${persona} operations`);
    assert.equal((await call(`/workspace/people/${who.subject}`, persona)).status, 200, `${persona} person page`);
  }
  for (const [path, accept] of PAGES) await sameAsNobody(call, path, "revoked", accept);
  // A paused account is refused before any page is chosen; it is compared with another paused account without the row.
  for (const [path, accept] of PAGES) {
    const [paused, pausedNobody] = [await call(path, "paused", accept), await call(path, "pausedNobody", accept)];
    assert.notEqual(paused.status, 200, `paused ${path} ${accept}`);
    assert.equal(paused.status, pausedNobody.status, `paused ${path} ${accept} status`);
    const body = await paused.text();
    assert.equal(body, await pausedNobody.text(), `paused ${path} ${accept} body`);
    assert.doesNotMatch(body, new RegExp(TOKEN));
  }
});

test("A20_EVIDENCE_ADJACENT switched on, the reader opens nothing next to the two pages: person pages, other reports, access and every write", async (t) => {
  const call = await gateway(t, "operations,people");
  for (const path of ADJACENT()) {
    for (const accept of ["text/html", "application/json"]) await sameAsNobody(call, path, "reader", accept);
  }
  for (const path of ["/reports/operations", "/workspace/people", `/workspace/people/${who.subject}/warnings`, `/workspace/people/${who.subject}/message`, "/admin/access/reader-preview"]) {
    for (const method of ["POST", "PUT", "DELETE"]) await sameAsNobody(call, path, "reader", "text/html", method);
  }
});

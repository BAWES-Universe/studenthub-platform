import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore, runMigrations } from "@studenthub/db";
import { DEFAULT_OPERATOR_ORG_IDS } from "@studenthub/organizations";
import { kuwaitDate } from "@studenthub/profile";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const OPERATOR_ORG = DEFAULT_OPERATOR_ORG_IDS[0]!;
const ORIGIN = "https://studenthub-civil-id.test.invalid";
const PATH = "/profile/civil-id";
const oldKey = process.env.CIVIL_ID_ENCRYPTION_KEY;
let pool: pg.Pool;
let authz: PostgresAuthzStore;

before(async () => {
  if (!DATABASE_URL) throw new Error("DATABASE_URL is required to run the db suite");
  process.env.CIVIL_ID_ENCRYPTION_KEY = Buffer.alloc(32, 44).toString("base64");
  pool = new pg.Pool({ connectionString: DATABASE_URL });
  await runMigrations(pool);
  authz = new PostgresAuthzStore(pool);
  const slot = (await pool.query<{ principal_id: string; scope: string }>(
    "SELECT principal_id,scope FROM grants WHERE org_id=$1 AND role='admin' LIMIT 1", [OPERATOR_ORG],
  )).rows[0];
  if (slot && slot.scope !== "subtree") throw new Error(`root admin grant has scope ${slot.scope}; expected subtree`);
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES($1,'StudentHub',NULL) ON CONFLICT (id) DO NOTHING", [OPERATOR_ORG]);
  if (!slot) {
    const id = await principal("root-admin");
    await authz.grantMany(id, [{ orgId: OPERATOR_ORG, role: "admin", scope: "subtree" }]);
  }
});

after(async () => {
  if (pool) await pool.end();
  if (oldKey === undefined) delete process.env.CIVIL_ID_ENCRYPTION_KEY;
  else process.env.CIVIL_ID_ENCRYPTION_KEY = oldKey;
});

async function principal(prefix: string) {
  const suffix = randomUUID(), id = `civil-accept-${prefix}-${suffix}`;
  await authz.registerPrincipal(createPrincipal({ id, displayName: `Synthetic ${prefix} ${suffix}`, email: `${id}@example.invalid`, pbuuids: [] }));
  return id;
}
async function fixture(prefix: string) {
  const id = `civil-accept-org-${prefix}-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id, name: `Synthetic ${prefix} ${randomUUID()}`, parentOrgId: OPERATOR_ORG }));
  const organization = (await pool.query<{ parent_org_id: string }>("SELECT parent_org_id FROM organizations WHERE id=$1", [id])).rows[0];
  assert.deepEqual(organization, { parent_org_id: OPERATOR_ORG });
  return principal(prefix);
}

type Row = { principal_id: string; country: string; number_ciphertext: Buffer; number_hash: Buffer; expiry_date: string; needs_review: boolean; revision: number; released_at: string | null };
async function state(...ids: string[]) {
  const [rows, events] = await Promise.all([
    pool.query<Row>("SELECT principal_id,country,number_ciphertext,number_hash,expiry_date::text,needs_review,revision,released_at::text FROM person_civil_ids WHERE principal_id=ANY($1::text[]) ORDER BY principal_id", [ids]),
    pool.query("SELECT principal_id,submission_id::text,kind,changed FROM person_civil_id_events WHERE principal_id=ANY($1::text[]) ORDER BY principal_id,id", [ids]),
  ]);
  return { rows: rows.rows, events: events.rows };
}

function unescape(value: string) { return value.replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&"); }
function form(page: string) {
  const match = /<form[^>]*method="post" action="\/profile\/civil-id"[^>]*>([\s\S]*?)<\/form>/.exec(page);
  assert.ok(match, "rendered civil ID form");
  const values = new URLSearchParams();
  for (const input of match[1]!.matchAll(/<input[^>]*name="([^"]+)"[^>]*value="([^"]*)"[^>]*>/g)) values.set(input[1]!, unescape(input[2]!));
  const selected = /<option value="([^"]+)" selected>/.exec(match[1]!); if (selected) values.set("country", selected[1]!);
  return values;
}
function assertBlankNumber(page: string) { assert.match(page, /name="number"[^>]*value=""/); }
function number() { return randomUUID().replace(/[^0-9]/g, "").padEnd(12, "7").slice(0, 12); }
function future(years = 1) { const date = new Date(`${kuwaitDate(new Date())}T00:00:00Z`); date.setUTCFullYear(date.getUTCFullYear() + years); return date.toISOString().slice(0, 10); }

async function browser(t: TestContext, people: string[]) {
  const sessions = new PostgresLoginStore({ connectionString: DATABASE_URL }); const cookies = new Map<string, string>();
  for (const id of people) { const sid = randomUUID().replaceAll("-", "").padEnd(43, "x"); await sessions.sessions.put({ id: sid, personId: id }); cookies.set(id, `__Host-studenthub_session=${sid}`); }
  await sessions.close();
  const runtime = createRuntimeLoginFromEnv({ DATABASE_URL, SAFE_WRITE_SIGNING_KEY: Buffer.alloc(32, 45).toString("base64"), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic-civil-id", OIDC_CLIENT_SECRET: "synthetic-unused", OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize", OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks", LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/workspace` });
  assert.ok(runtime); const server = createGatewayServer(undefined, undefined, undefined, runtime.application); await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await runtime.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = (id: string | undefined, method: string, body?: URLSearchParams, headers: Record<string, string> = {}) => fetch(base + PATH, { method, redirect: "manual", body, headers: { accept: "text/html", ...(body ? { origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" } : {}), ...(id ? { cookie: cookies.get(id)! } : {}), ...headers } });
  const postWithoutOrigin = (id: string, body: URLSearchParams) => fetch(base + PATH, { method: "POST", redirect: "manual", body, headers: { accept: "text/html", "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded", cookie: cookies.get(id)! } });
  return { get: (id?: string, headers = {}) => request(id, "GET", undefined, headers), post: (id: string | undefined, body: URLSearchParams, headers = {}) => request(id, "POST", body, headers), postWithoutOrigin, request };
}
async function rendered(http: Awaited<ReturnType<typeof browser>>, id: string) { const response = await http.get(id); const page = await response.text(); assert.equal(response.status, 200); return { page, fields: form(page) }; }
async function add(http: Awaited<ReturnType<typeof browser>>, id: string, civilNumber: string, expiry = future()) { const r = await rendered(http, id); r.fields.set("number", civilNumber); r.fields.set("expiry", expiry); const response = await http.post(id, r.fields); assert.equal(response.status, 303); assert.equal(response.headers.get("location"), "/profile#field-civilId"); return { fields: r.fields, expiry }; }
async function unchanged(ids: string[], beforeState: Awaited<ReturnType<typeof state>>, request: () => Promise<Response>, status: number, message: RegExp) { const response = await request(); assert.equal(response.status, status); assert.match(await response.text(), message); assert.deepEqual(await state(...ids), beforeState); }

test("CIVIL_ACCEPT_ADD a person adds a sealed civil ID and sees only its saved non-secret fields", async t => {
  const person = await fixture("add"), http = await browser(t, [person]); const initial = await rendered(http, person);
  assert.match(initial.page, /<h1>Civil ID<\/h1>/); assert.match(initial.page, /Back to profile/); assert.equal(initial.fields.get("revision"), "0"); assert.match(initial.fields.get("submissionId")!, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/); assert.equal(initial.fields.get("country"), "KW"); assert.match(initial.page, /value="BH">Bahrain/); assertBlankNumber(initial.page); assert.equal(initial.fields.get("expiry"), "");
  const civilNumber = number(), expiry = future(); initial.fields.set("number", `${civilNumber.slice(0,4)} ${civilNumber.slice(4,8)} ${civilNumber.slice(8)}`); initial.fields.set("expiry", expiry); const saved = await http.post(person, initial.fields); assert.equal(saved.status, 303); assert.equal(saved.headers.get("location"), "/profile#field-civilId");
  const stored = await state(person); assert.equal(stored.rows.length, 1); const row = stored.rows[0]!; assert.deepEqual({ country: row.country, expiry: row.expiry_date, review: row.needs_review, revision: row.revision, released: row.released_at }, { country: "KW", expiry, review: true, revision: 1, released: null }); assert.equal(row.number_hash.length, 32); assert.equal(row.number_ciphertext.subarray(0,4).toString(), civilNumber.slice(-4)); assert.equal(row.number_ciphertext.includes(Buffer.from(civilNumber)), false); assert.equal(stored.events.length, 1); assert.equal(stored.events[0].kind, "person_changed"); assert.equal(stored.events[0].submission_id, initial.fields.get("submissionId")); assert.deepEqual([...stored.events[0].changed].sort(), ["country", "expiry", "number"]);
  const again = await rendered(http, person); assert.equal(again.fields.get("revision"), "1"); assert.equal(again.fields.get("country"), "KW"); assert.equal(again.fields.get("expiry"), expiry); assertBlankNumber(again.page); assert.doesNotMatch(again.page, new RegExp(civilNumber));
});

test("CIVIL_ACCEPT_CHANGE_ONCE expiry-only change, replay, stale and empty changes have exact effects", async t => {
  const person = await fixture("change"), http = await browser(t, [person]), civilNumber = number(); await add(http, person, civilNumber, future(1)); const before = await state(person), hash = Buffer.from(before.rows[0]!.number_hash); const page = await rendered(http, person), change = page.fields; const expiry = future(2); change.set("expiry", expiry);
  const done = await http.post(person, change); assert.equal(done.status, 303); assert.equal(done.headers.get("location"), "/profile#field-civilId"); const changed = await state(person); assert.equal(changed.rows[0]!.revision, 2); assert.equal(changed.rows[0]!.expiry_date, expiry); assert.deepEqual(changed.rows[0]!.number_hash, hash); assert.equal(changed.events.length, before.events.length + 1); assert.deepEqual(changed.events.at(-1)!.changed, ["expiry"]);
  const replay = await http.post(person, change); assert.equal(replay.status, 303); assert.equal(replay.headers.get("location"), "/profile#field-civilId"); assert.deepEqual(await state(person), changed);
  const stale = new URLSearchParams(change); stale.set("submissionId", randomUUID()); stale.set("expiry", future(3)); const staleResponse = await http.post(person, stale); const stalePage = await staleResponse.text(); assert.equal(staleResponse.status, 409); assert.match(stalePage, /Your civil ID details changed\. Review them and try again\./); assert.equal(form(stalePage).get("revision"), "2"); assert.deepEqual(await state(person), changed); const currentPage = await rendered(http, person); assert.equal(currentPage.fields.get("revision"), "2");
  await unchanged([person], changed, () => http.post(person, currentPage.fields), 400, /Nothing to save/); const country = new URLSearchParams(currentPage.fields); country.set("country", "BH"); await unchanged([person], changed, () => http.post(person, country), 400, /Enter the civil ID number again when changing country/);
});

test("CIVIL_ACCEPT_DUPLICATE another person cannot claim an active number", async t => {
  const first = await fixture("duplicate-first"), second = await fixture("duplicate-second"), http = await browser(t, [first, second]), shared = number(); await add(http, first, shared); const secondPage = await rendered(http, second), before = await state(first, second); secondPage.fields.set("number", shared); secondPage.fields.set("expiry", future()); const refused = await http.post(second, secondPage.fields); const body = await refused.text(); assert.equal(refused.status, 409); assert.match(body, /Civil ID number already in use with other account!/); assertBlankNumber(body); assert.deepEqual(await state(first, second), before);
  const own = new URLSearchParams(secondPage.fields); own.set("submissionId", randomUUID()); own.set("number", number()); const accepted = await http.post(second, own); assert.equal(accepted.status, 303); const final = await state(first, second); assert.equal(final.rows.length, 2); assert.notDeepEqual(final.rows[0]!.number_hash, final.rows[1]!.number_hash);
});

test("CIVIL_ACCEPT_INVALID invalid and malformed forms name errors without storing or echoing numbers", async t => {
  const person = await fixture("invalid"), http = await browser(t, [person]), initial = await rendered(http, person), empty = await state(person);
  for (const [country, typed, expiry, message] of [["KW", number().slice(0,11), future(), "Enter a valid civil ID number"], ["BH", number(), future(), "Enter a valid civil ID number"], ["US", number(), future(), "Choose Kuwait or Bahrain"], ["KW", number(), "2026-02-30", "Enter a valid expiry date"], ["KW", number(), "2000-01-01", "This civil ID has expired"]]) { const fields = new URLSearchParams(initial.fields); fields.set("submissionId", randomUUID()); fields.set("country", country); fields.set("number", typed); fields.set("expiry", expiry); const response = await http.post(person, fields), page = await response.text(); assert.equal(response.status, 400); assert.match(page, /Check your details/); assert.match(page, new RegExp(message)); assertBlankNumber(page); assert.doesNotMatch(page, new RegExp(typed)); assert.deepEqual(await state(person), empty); }
  const malformed: [URLSearchParams, Record<string,string>?][] = []; const missing = new URLSearchParams(initial.fields); missing.delete("expiry"); malformed.push([missing]); const extra = new URLSearchParams(initial.fields); extra.set("extra", "x"); malformed.push([extra]); const duplicate = new URLSearchParams(initial.fields); duplicate.append("country", "KW"); malformed.push([duplicate]); const negative = new URLSearchParams(initial.fields); negative.set("revision", "-1"); malformed.push([negative]); const badId = new URLSearchParams(initial.fields); badId.set("submissionId", "00000000-0000-1000-8000-000000000001"); malformed.push([badId]); malformed.push([initial.fields, { "content-type": "text/plain" }]);
  for (const [fields, headers] of malformed) await unchanged([person], empty, () => http.post(person, fields, headers), 400, /Invalid request\./);
});

test("CIVIL_ACCEPT_DENIED signed-out, unknown-session, wrong-method and other principals cannot affect a person's row", async t => {
  const person = await fixture("denied-owner"), zero = await fixture("denied-zero"), other = await fixture("denied-other"), http = await browser(t, [person, zero, other]), civilNumber = number(); await add(http, person, civilNumber); const ownPage = await rendered(http, person), stored = await state(person); const signedOutGet = await http.get(); assert.equal(signedOutGet.status, 401); assert.match(await signedOutGet.text(), /Sign in again to continue safely\./); await unchanged([person], stored, () => http.post(undefined, ownPage.fields), 401, /Sign in again to continue safely\./);
  const unknown = { cookie: `__Host-studenthub_session=${"z".repeat(43)}` }; for (const request of [() => http.get(undefined, unknown), () => http.post(undefined, ownPage.fields, unknown)]) { const response = await request(); assert.equal(response.status, 401); assert.match(await response.text(), /Sign in again to continue safely\./); assert.deepEqual(await state(person), stored); }
  const put = await http.request(person, "PUT"); assert.equal(put.status, 405); assert.equal(put.headers.get("allow"), "GET, POST"); assert.deepEqual(await state(person), stored);
  for (const id of [zero, other]) { const page = await rendered(http, id); assert.equal(page.fields.get("revision"), "0"); assert.equal(page.fields.get("expiry"), ""); assert.doesNotMatch(page.page, new RegExp(stored.rows[0]!.expiry_date)); assert.doesNotMatch(page.page, new RegExp(civilNumber.slice(-4))); assert.doesNotMatch(page.page, new RegExp(civilNumber)); assert.deepEqual(await state(person), stored); }
});

test("CIVIL_ACCEPT_ORIGIN refused origins do not consume the submission", async t => {
  const noKeyPerson = await fixture("origin-no-key"); delete process.env.CIVIL_ID_ENCRYPTION_KEY; const noKeyHttp = await browser(t, [noKeyPerson]); const missing = await noKeyHttp.get(noKeyPerson); assert.equal(missing.status, 404); process.env.CIVIL_ID_ENCRYPTION_KEY = Buffer.alloc(32, 44).toString("base64");
  const person = await fixture("origin"), http = await browser(t, [person]), shown = await rendered(http, person), civilNumber = number(); shown.fields.set("number", civilNumber); shown.fields.set("expiry", future()); const empty = await state(person);
  await unchanged([person], empty, () => http.post(person, shown.fields, { origin: "https://foreign.test.invalid" }), 403, /We could not verify this request\./);
  await unchanged([person], empty, () => http.postWithoutOrigin(person, shown.fields), 403, /We could not verify this request\./);
  await unchanged([person], empty, () => http.post(person, shown.fields, { "sec-fetch-site": "cross-site" }), 403, /We could not verify this request\./);
  const saved = await http.post(person, shown.fields); assert.equal(saved.status, 303); assert.equal((await state(person)).rows.length, 1);
});

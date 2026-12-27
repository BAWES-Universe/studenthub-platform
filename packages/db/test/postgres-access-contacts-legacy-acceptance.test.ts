import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { DEFAULT_OPERATOR_ORG_IDS } from "@studenthub/organizations";
import { main, postgresTarget, type CliDeps } from "../../../tools/legacy-import/src/m4-cli.js";
import type { M4Table } from "../../../tools/legacy-import/src/m4-run.js";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { fixtureIds } from "./legacy-fixture-ids.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for A3 legacy parity (O4): legacy company contacts without access, shaped like the four
// legacy tables M-4 reads for them (company_contact, contact, contact_email, contact_phone), are imported through the
// M-4 operator CLI (plan, keycheck, write) and then opened on the real gateway's company contacts page. Each imported
// contact is listed on its company with the legacy name, position, phone numbers and email addresses, normalized by the
// contacts screen's own rules. A contact deleted in legacy is kept but not listed and does not open. A link with access
// (allow_access = 1), one with an unknown access value and one with a blank name are not contacts. One legacy person on
// two companies is a contact on each. No contact becomes a person who can sign in or gets a grant. An imported contact
// opens in the owner's edit form with its imported values, and the owner can change and remove it there. It is not
// release verification and reads no legacy copy: the rows are synthetic, and the row stays "built" until the separate
// release check signs it off.
//
// The CLI and the gateway (createGatewayServer over createRuntimeLoginFromEnv) run in a database of the suite's own
// (helpers/isolated-import-database): created on the DATABASE_URL server, proven new and empty, migrated, and dropped
// afterwards. Every write the suite causes lands in that database; this is not a claim about anything else on the
// server. The import runs once, in before(). Each journey reads its own companies (the edit journey has a company of its
// own), so each passes alone.

const URL = process.env.DATABASE_URL ?? "";
/**
 * The mutation harness's ownership ledger for this run (A3LEG_LEDGER, set only by the harness, with A3LEG_RUN): before each
 * CREATE the suite appends `INTENT <name>`, and once the CREATE has committed `CREATED <name>`, so the harness drops
 * exactly the databases this run made, and nothing it merely finds under the run's prefix. Run directly, nothing is
 * recorded.
 */
const LEDGER = process.env.A3LEG_LEDGER;
if (LEDGER !== undefined && (process.env.A3LEG_RUN === undefined || path.basename(LEDGER) !== `${process.env.A3LEG_RUN}.ledger` || !path.isAbsolute(LEDGER))) throw new Error("A3LEG_LEDGER is not this run's ledger");
/**
 * A3LEG_RECORD_DELAY_MS (set only by the harness's record-window controls) holds the suite, synchronously, between a
 * CREATE's commit and its `CREATED` record, so a control can kill the run inside that window every time.
 */
const RECORD_DELAY_MS = Number(process.env.A3LEG_RECORD_DELAY_MS ?? 0);
function holdBeforeRecord(): void {
  if (RECORD_DELAY_MS > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RECORD_DELAY_MS);
}
/** A database of the suite's own (helpers/isolated-import-database), recorded in the harness's ledger when there is one. */
function ownDatabase(label: string, cleanup: (drop: () => Promise<void>) => void, prefix: string): Promise<IsolatedImportDatabase> {
  if (!LEDGER) return isolatedImportDatabase(URL, label, cleanup, prefix);
  const name = `${prefix}${label}_${process.pid}_${randomBytes(6).toString("hex")}`;
  appendFileSync(LEDGER, `INTENT ${name}\n`);
  // The admin connection carries the run's admin tag (`<run prefix>admin`), so the harness's sweep can end it by that tag
  // even before its CREATE shows in pg_stat_activity (helpers/run-database-ledger).
  return isolatedImportDatabase(URL, label, cleanup, prefix, name, (created) => { holdBeforeRecord(); appendFileSync(LEDGER, `CREATED ${created}\n`); }, `${prefix}${label}_admin`);
}
const OPERATOR = DEFAULT_OPERATOR_ORG_IDS[0]!;
const ORIGIN = "https://studenthub-contacts-legacy.test.invalid";
const ACTOR = createHash("sha256").update("legacy-import:contacts-acceptance").digest("hex");
const KEYS = { digest: randomBytes(32), civilId: randomBytes(32) };
const R = randomUUID().slice(0, 8);

let db: IsolatedImportDatabase | undefined;
/** Teardown steps, each registered the moment its resource exists; run last-first, every one even if another fails. */
const cleanups: (() => Promise<unknown>)[] = [];
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore;
const sessions = {} as Record<string, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
let C = 0;
const ts = "2021-03-04 09:10:11";

type Row = Record<string, unknown>;
/**
 * Legacy-shaped company contact rows on three companies. Company C: Sara (position, sign-in email, an extra address, two
 * phones, one repeated), Omar (a number the screen refuses, dropped; a valid one kept), a contact deleted in legacy, a
 * member with access, a link whose access is unknown and a contact with a blank name. Company C+1: Sara again. Company
 * C+2: one contact for the edit journey.
 */
function legacy(): Record<M4Table, Row[]> {
  const none: Row[] = [];
  const person = (key: string, name: string, email: string | null, deleted = 0) => ({ contact_uuid: `${R}-${key}`, contact_name: name, contact_email: email, deleted });
  const link = (key: string, who: string, company: number, access: unknown, position: string | null = null) =>
    ({ company_contact_uuid: `${R}-${key}`, contact_uuid: `${R}-${who}`, company_id: company, contact_position: position, allow_access: access, created_at: ts, updated_at: ts });
  return {
    country: none, currency: none, bank: none, tag: none, brand: none, mall: none, university: none, area: none, store: none, store_manager: none, candidate: none,
    company: [
      { company_id: C, parent_company_id: null, deleted: 0, company_name: `Acme ${R}` },
      { company_id: C + 1, parent_company_id: null, deleted: 0, company_name: `Beta ${R}` },
      { company_id: C + 2, parent_company_id: null, deleted: 0, company_name: `Gamma ${R}` },
    ],
    contact: [
      person("sara", `Sara Ali ${R}`, " Sara.Ali@Acme.example "),
      person("omar", `Omar Saleh ${R}`, null),
      person("gone", `Former Contact ${R}`, "former@acme.example", 1),
      person("member", `Member Person ${R}`, "member@acme.example"),
      person("unknown", `Unknown Access ${R}`, "unknown@acme.example"),
      person("blank", "   ", "blank@acme.example"),
      person("edit", `Edit Me ${R}`, "edit.me@gamma.example"),
    ],
    company_contact: [
      link("l-sara", "sara", C, 0, "HR manager"),
      link("l-omar", "omar", C, "0", "Store supervisor"),
      link("l-gone", "gone", C, 0, "Former lead"),
      link("l-member", "member", C, 1, "Owner"),
      link("l-unknown", "unknown", C, null, "Unknown"),
      link("l-blank", "blank", C, 0, "Blank"),
      link("l-sara-beta", "sara", C + 1, 0),
      link("l-edit", "edit", C + 2, 0, "Buyer"),
    ],
    contact_email: [
      { email_uuid: `${R}-e1`, contact_uuid: `${R}-sara`, email_address: "sara.work@acme.example", email_created_datetime: ts },
      { email_uuid: `${R}-e2`, contact_uuid: `${R}-sara`, email_address: "SARA.ALI@acme.example", email_created_datetime: ts },
    ],
    contact_phone: [
      { phone_uuid: `${R}-p1`, contact_uuid: `${R}-sara`, phone_number: "+96522223333", phone_created_datetime: "2021-03-04 09:10:11" },
      { phone_uuid: `${R}-p2`, contact_uuid: `${R}-sara`, phone_number: "+96555556666", phone_created_datetime: "2021-03-05 09:10:11" },
      { phone_uuid: `${R}-p3`, contact_uuid: `${R}-sara`, phone_number: "+96522223333", phone_created_datetime: "2021-03-06 09:10:11" },
      { phone_uuid: `${R}-p4`, contact_uuid: `${R}-omar`, phone_number: "call me", phone_created_datetime: ts },
      { phone_uuid: `${R}-p5`, contact_uuid: `${R}-omar`, phone_number: "+96577778888", phone_created_datetime: ts },
      { phone_uuid: `${R}-p6`, contact_uuid: `${R}-edit`, phone_number: "+96599990000", phone_created_datetime: ts },
    ],
  } as Record<M4Table, Row[]>;
}

/** Drives the M-4 operator CLI against the suite's own database, with the synthetic rows as the legacy reader. */
async function importLegacy(): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "a3leg-"));
  cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
  const { rows: [marker] } = await pool.query<{ target_id: string }>("INSERT INTO legacy_import_target (environment) VALUES ('staging') RETURNING target_id::text");
  writeFileSync(path.join(dir, "refresh.json"), JSON.stringify({ ok: true, startedAt: "2026-12-19T01:00:00.000Z", finishedAt: "2026-12-19T01:05:00.000Z", totalRows: 1 }));
  const revision = "c".repeat(40), artifact = "e".repeat(64);
  const sources = legacy();
  const env = {
    M4_OUTPUT_DIR: path.join(dir, "out"), M4_REVISION: revision, M4_ARTIFACT_DIGEST: artifact, M4_TARGET_ID: marker!.target_id, M4_OPERATOR_ORG_ID: OPERATOR,
    LEGACY_REFRESH_REPORT: path.join(dir, "refresh.json"), LEGACY_REFRESH_LOCK: path.join(dir, "lock"), M4_IMPORT_ACTOR: ACTOR, M4_DATABASE_URL: db!.url,
    M4_CONTACT_DIGEST_KEY: KEYS.digest.toString("base64"), M4_CIVIL_ID_ENCRYPTION_KEY: KEYS.civilId.toString("base64"),
  };
  const deps = (extra: Record<string, string> = {}): CliDeps => ({
    env: { ...env, ...extra, M4_INVOCATION: randomUUID() },
    lock: async () => ({ held: true, release: () => undefined }),
    reader: () => ({ rows: async (sql) => sources[/FROM `([a-z_]+)`$/.exec(sql)![1] as M4Table] }),
    target: (e) => postgresTarget(db!.own(e.M4_DATABASE_URL), ACTOR, OPERATOR, { digest: KEYS.digest, civilId: Buffer.from(e.M4_CIVIL_ID_ENCRYPTION_KEY!, "base64") }),
    provenance: () => ({ head: revision, clean: true, artifact }),
    now: () => new Date("2026-12-19T06:00:00.000Z"),
    log: () => undefined,
    error: () => undefined,
  });
  const planDeps = deps();
  assert.equal(await main(["plan"], planDeps), 0, "import: plan");
  const plan = JSON.parse(readFileSync(path.join(dir, "out", `${planDeps.env.M4_INVOCATION}.plan.receipt.json`), "utf8")) as { plan: string };
  assert.equal(await main(["keycheck"], deps()), 0, "import: keycheck");
  assert.equal(await main(["write"], deps({ M4_EXPECTED_PLAN: plan.plan })), 0, "import: write");
}

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail.
  // A mutation harness names each child run (A3LEG_RUN), so its cleanup finds this run's database and no other.
  const run = process.env.A3LEG_RUN;
  if (run !== undefined && !/^(?:r[0-9a-f]{10}|s[0-9a-f]{11})$/.test(run)) throw Error("A3LEG_RUN is not a harness run token");
  db = await ownDatabase(run ?? "a3leg", (drop) => { cleanups.push(drop); }, "a3leg_");
  pool = db.pool;
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  const loginStore = logins;
  cleanups.push(async () => loginStore.close?.());
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM principals) AS p, (SELECT count(*)::int FROM company_contacts) AS c, (SELECT count(*)::int FROM legacy_id_maps) AS m")).rows,
    [{ p: 0, c: 0, m: 0 }], "the suite's own database starts with no person, contact or id map row");
  await authz.upsertOrganization(createOrganization({ id: OPERATOR, name: "StudentHub" }));
  C = await fixtureIds(pool);
  await importLegacy();
});
after(async () => {
  const errors: unknown[] = [];
  for (const step of cleanups.reverse()) { try { await step(); } catch (error) { errors.push(error); } }
  if (errors.length) throw errors[0];
});

/** The platform row the id map names for a legacy row. */
async function mapped(table: string, legacyId: string): Promise<{ platform_id: string; outcome: string } | undefined> {
  return (await pool.query<{ platform_id: string; outcome: string }>("SELECT platform_id, outcome FROM legacy_id_maps WHERE legacy_table = $1 AND legacy_id = $2", [table, legacyId])).rows[0];
}
/** The imported company for a legacy company id. */
async function company(n: number): Promise<string> {
  const row = await mapped("company", String(C + n));
  assert.ok(row, `company ${n}: mapped`);
  return row.platform_id;
}
/** An owner of this journey's own for an imported company. */
async function owner(label: string, orgId: string): Promise<string> {
  const person = `a3leg-${label}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id: person, pbuuids: [], displayName: `${label} owner`, email: `${label}.${R}@example.invalid` }));
  await authz.grantMany(person, [{ orgId, role: "org-owner", scope: "self" }]);
  sessions[person] = token();
  await logins.sessions.put({ id: sessions[person]!, personId: person });
  return person;
}

async function gateway(t: TestContext) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(db!.url), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`,
  };
  const saved = process.env.OPERATOR_READER_PAGES;
  delete process.env.OPERATOR_READER_PAGES;
  let runtime;
  try { runtime = createRuntimeLoginFromEnv(env)!; } finally { if (saved !== undefined) process.env.OPERATOR_READER_PAGES = saved; }
  assert.ok(runtime);
  let server: ReturnType<typeof createGatewayServer> | undefined;
  const loginRuntime = runtime;
  t.after(async () => { try { server?.closeAllConnections(); server?.close(); } finally { await loginRuntime.close(); } });
  server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  return async (target: string, as: string, body?: Record<string, string>) => {
    const res = await fetch(base + target, {
      method: body ? "POST" : "GET", redirect: "manual",
      headers: { accept: "text/html", cookie: `__Host-studenthub_session=${sessions[as]}`, origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" },
      ...(body ? { body: new URLSearchParams(body).toString() } : {}),
    });
    return { status: res.status, location: res.headers.get("location"), html: await res.text() };
  };
}

/** Row count and an order-independent hash of each public table in the suite's own database. */
async function snapshot(): Promise<Record<string, string>> {
  const { rows: tables } = await pool.query<{ t: string }>("SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
  const out: Record<string, string> = {};
  for (const { t } of tables) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(x::text, '|' ORDER BY x::text)) AS h FROM ${t} x`);
    out[t] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}
const changed = (a: Record<string, string>, b: Record<string, string>) => [...new Set([...Object.keys(a), ...Object.keys(b)])].sort().filter((k) => a[k] !== b[k]);

const unescape = (value: string) => value.replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
const contacts = (orgId: string, rest = "") => `/workspace/companies/${encodeURIComponent(orgId)}/contacts${rest}`;
/** The rows the contacts page lists, as [name, role title, phones cell, emails cell], tags stripped. */
const listed = (html: string) => [...html.matchAll(/<tr><th scope="row">([^<]*)<\/th><td>(.*?)<\/td><td>(.*?)<\/td><td>(.*?)<\/td>/g)]
  .map((m) => m.slice(1, 5).map((cell) => unescape(cell!.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim()));

test("A3LEG_ACCEPT_LIST each company's contacts page lists the imported legacy contacts with their position, phones and emails; deleted, member, unknown-access and blank-name links are not listed; reading writes nothing", async (t) => {
  const call = await gateway(t);
  const acme = await company(0), beta = await company(1);
  const acmeOwner = await owner("acme", acme), betaOwner = await owner("beta", beta);
  const before = await snapshot();
  const page = await call(contacts(acme), acmeOwner);
  assert.equal(page.status, 200, "acme: the contacts page opens");
  assert.deepEqual(listed(page.html), [
    [`Omar Saleh ${R}`, "Store supervisor", "+96577778888", "—"],
    [`Sara Ali ${R}`, "HR manager", "+96522223333 +96555556666", "sara.ali@acme.example sara.work@acme.example"],
  ], "acme: the imported contacts, as legacy held them");
  for (const hidden of ["Former Contact", "Member Person", "Unknown Access"]) assert.ok(!page.html.includes(`${hidden} ${R}`), `acme: ${hidden} is not listed`);
  const second = await call(contacts(beta), betaOwner);
  assert.equal(second.status, 200, "beta: the contacts page opens");
  assert.deepEqual(listed(second.html), [[`Sara Ali ${R}`, "—", "+96522223333 +96555556666", "sara.ali@acme.example sara.work@acme.example"]],
    "beta: the same legacy person is a contact here too");
  assert.deepEqual(changed(before, await snapshot()), [], "reading the pages changes no table");
});

/** The contact id behind each listed row's edit link, by name. */
const editIds = (html: string, orgId: string) => new Map([...html.matchAll(/<tr><th scope="row">([^<]*)<\/th>.*?href="([^"]*)\/edit"/g)]
  .map((m) => [unescape(m[1]!), unescape(m[2]!).slice(contacts(orgId).length + 1)]));

test("A3LEG_ACCEPT_MAP each listed contact is the row the id map names for its legacy link; a contact deleted in legacy is kept, removed, and does not open; links that are not contacts have no row; no contact can sign in or holds a grant", async (t) => {
  const call = await gateway(t);
  const acme = await company(0), beta = await company(1);
  const acmeOwner = await owner("map-acme", acme), betaOwner = await owner("map-beta", beta);
  const acmeIds = editIds((await call(contacts(acme), acmeOwner)).html, acme);
  const betaIds = editIds((await call(contacts(beta), betaOwner)).html, beta);
  for (const [ids, name, link] of [[acmeIds, `Sara Ali ${R}`, "l-sara"], [acmeIds, `Omar Saleh ${R}`, "l-omar"], [betaIds, `Sara Ali ${R}`, "l-sara-beta"]] as const) {
    const item = await mapped("company_contact", `${R}-${link}`);
    assert.deepEqual([ids.get(name), item?.outcome], [item?.platform_id, "imported"], `${link}: the listed contact is the row mapped for the legacy link`);
  }
  assert.notEqual(acmeIds.get(`Sara Ali ${R}`), betaIds.get(`Sara Ali ${R}`), "one legacy person on two companies: two contacts");
  const gone = await mapped("company_contact", `${R}-l-gone`);
  assert.ok(gone, "deleted in legacy: mapped");
  const { rows: [kept] } = await pool.query<{ org_id: string; name: string; removed: boolean }>(
    "SELECT org_id, name, removed_at IS NOT NULL AS removed FROM company_contacts WHERE id::text = $1", [gone.platform_id]);
  assert.deepEqual(kept, { org_id: acme, name: `Former Contact ${R}`, removed: true }, "deleted in legacy: the row is kept, removed");
  const page = await call(contacts(acme, `/${gone.platform_id}`), acmeOwner);
  assert.equal(page.status, 404, "deleted in legacy: the contact does not open");
  assert.ok(page.html.includes("This contact was removed or doesn’t exist."), "deleted in legacy: the page says so");
  for (const link of ["l-member", "l-unknown", "l-blank"]) assert.equal(await mapped("company_contact", `${R}-${link}`), undefined, `${link}: no contact row`);
  assert.deepEqual((await pool.query("SELECT name FROM company_contacts WHERE name LIKE $1 ORDER BY name", [`%Member Person%`])).rows, [], "the member link is not a contact");
  assert.deepEqual((await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM principals WHERE display_name LIKE $1 OR email LIKE '%@acme.example' OR email LIKE '%@gamma.example'", [`%${R}%`])).rows[0]!.n, 0,
    "no legacy contact became a person who can sign in");
  assert.deepEqual((await pool.query<{ principal_id: string }>("SELECT DISTINCT principal_id FROM grants WHERE org_id = ANY($1) ORDER BY 1", [[acme, beta, await company(2)]])).rows
    .every(({ principal_id }) => principal_id.startsWith("a3leg-")), true, "the imported companies' grants are only this suite's owners'");
});

/** The named form's fields, as posted by a browser: inputs by name and current value. */
function formFields(html: string, action: string): Record<string, string> {
  const form = [...html.matchAll(/<form [^>]*action="([^"]*)"[^>]*>(.*?)<\/form>/g)].find((m) => unescape(m[1]!) === action);
  assert.ok(form, `a form posts to ${action}`);
  return Object.fromEntries([...form[2]!.matchAll(/<input [^>]*name="([^"]*)"[^>]*value="([^"]*)"/g)].map((m) => [m[1]!, unescape(m[2]!)]));
}

test("A3LEG_ACCEPT_EDIT an imported contact opens in the owner's edit form with its legacy values, and the owner changes and removes it there", async (t) => {
  const call = await gateway(t);
  const gamma = await company(2);
  const gammaOwner = await owner("edit", gamma);
  const item = await mapped("company_contact", `${R}-l-edit`);
  assert.ok(item, "edit: mapped");
  const form = await call(contacts(gamma, `/${item.platform_id}/edit`), gammaOwner);
  assert.equal(form.status, 200, "edit: the form opens");
  const fields = formFields(form.html, contacts(gamma, `/${item.platform_id}`));
  assert.deepEqual([fields.name, fields.roleTitle, fields.phone0, fields.phoneLabel0, fields.email0, fields.phone1, fields.email1],
    [`Edit Me ${R}`, "Buyer", "+96599990000", "", "edit.me@gamma.example", "", ""], "edit: the form holds the imported values");
  const saved = await call(contacts(gamma, `/${item.platform_id}`), gammaOwner, { ...fields, roleTitle: "Head buyer" });
  assert.deepEqual([saved.status, saved.location], [303, contacts(gamma)], "edit: saved, back to the contacts");
  assert.deepEqual(listed((await call(contacts(gamma), gammaOwner)).html), [[`Edit Me ${R}`, "Head buyer", "+96599990000", "edit.me@gamma.example"]], "edit: the change is listed");
  const removed = await call(contacts(gamma, `/${item.platform_id}/remove`), gammaOwner, {});
  assert.deepEqual([removed.status, removed.location], [303, contacts(gamma)], "remove: back to the contacts");
  assert.deepEqual(listed((await call(contacts(gamma), gammaOwner)).html), [], "remove: no longer listed");
  assert.deepEqual((await pool.query("SELECT role_title, removed_at IS NOT NULL AS removed FROM company_contacts WHERE id::text = $1", [item.platform_id])).rows,
    [{ role_title: "Head buyer", removed: true }], "remove: the imported row is kept, changed and removed");
});

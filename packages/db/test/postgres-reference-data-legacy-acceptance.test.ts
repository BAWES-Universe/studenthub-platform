import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { DEFAULT_OPERATOR_ORG_IDS } from "@studenthub/organizations";
import { main, postgresTarget, type CliDeps } from "../../../tools/legacy-import/src/m4-cli.js";
import type { M4Table } from "../../../tools/legacy-import/src/m4-run.js";
import { createRuntimeCatalogueFromEnv } from "../../../apps/gateway/src/catalogue-runtime.js";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { fixtureIds } from "./legacy-fixture-ids.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for A-07 legacy parity: legacy catalogue rows, shaped like the eight legacy catalogue
// tables M-4 reads, are imported through the M-4 operator CLI (plan, keycheck, write) and then opened on the real
// gateway's reference data pages. Each imported entry is listed with its legacy name and code, banks and currencies show
// the payment and currency details legacy held, a deleted row is not listed and its entry page says Removed, a row M-4
// sets aside is not shown, and two legacy rows merged into one item are listed once. Each listed entry is the item the
// id map names for its legacy id. It is not release verification and reads no legacy copy: the rows are synthetic, and
// the row stays "built" until the separate release check signs it off.
//
// The CLI and the gateway (createGatewayServer over createRuntimeLoginFromEnv, and the PostgreSQL catalogue from
// createRuntimeCatalogueFromEnv) run in a database of the suite's own (helpers/isolated-import-database): created on the
// DATABASE_URL server, proven new and empty, migrated, and dropped afterwards. Every write the suite causes lands in that
// database; this is not a claim about anything else on the server. The import runs once, in before(); the journeys only
// read, so each passes alone.

const URL = process.env.DATABASE_URL ?? "";
const OPERATOR = DEFAULT_OPERATOR_ORG_IDS[0]!;
const ORIGIN = "https://studenthub-reference-legacy.test.invalid";
const ACTOR = createHash("sha256").update("legacy-import:reference-data-acceptance").digest("hex");
const KEYS = { digest: randomBytes(32), civilId: randomBytes(32) };
const R = randomUUID().slice(0, 8);

let db: IsolatedImportDatabase | undefined;
/** Teardown steps, each registered the moment its resource exists; run last-first, every one even if another fails. */
const cleanups: (() => Promise<unknown>)[] = [];
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore;
const sessions = {} as Record<string, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
let C = 0;
const id = (n: number) => String(C + n);

type Row = Record<string, unknown>;
/** Legacy-shaped catalogue rows: a clean core, a deleted row, rows M-4 keeps without their details, a row it sets aside and a duplicate it merges. */
function legacy(): Record<M4Table, Row[]> {
  const none: Row[] = [];
  return {
    country: [
      { country_id: C, country_name_en: `Kuwait ${R}`, country_nationality_name_en: `Kuwaiti ${R}` },
      { country_id: C + 1, country_name_en: "   ", country_nationality_name_en: null },
    ],
    currency: [
      { currency_id: C, title: `Kuwaiti dinar ${R}`, code: "KWD", currency_symbol: "KD", decimal_place: 3, status: 1, datetime: "2020-01-01 10:00:00" },
      { currency_id: C + 1, title: `Old dinar ${R}`, code: "OKD", currency_symbol: "OK", decimal_place: 3, status: 0, datetime: "2020-01-01 10:00:00" },
      { currency_id: C + 2, title: `Odd dollar ${R}`, code: "ODD", currency_symbol: "$", decimal_place: 9, status: 1, datetime: "2020-01-01 10:00:00" },
    ],
    bank: [
      { bank_id: C, bank_name: `Gulf Bank ${R}`, bank_swift_code: "gulbkwkw", bank_iban_code: "gulb", bank_code_abk: "7", bank_transfer_type: "LCL", deleted: 0 },
      { bank_id: C + 1, bank_name: `Closed Bank ${R}`, bank_swift_code: "clsdkwkw", bank_iban_code: "clsd", bank_code_abk: "9", bank_transfer_type: "SWF", deleted: 1 },
      { bank_id: C + 2, bank_name: `Partial Bank ${R}`, bank_swift_code: "PRTL", bank_iban_code: null, bank_code_abk: null, bank_transfer_type: null, deleted: 0 },
    ],
    tag: [{ tag_id: C, tag: `Retail ${R}`, created_at: "2020-01-01 10:00:00", updated_at: "2020-01-01 10:00:00" }],
    brand: [{ brand_uuid: `${R}-b1`, company_id: C, brand_name_en: `Brand ${R}`, brand_created_datetime: null, brand_updated_datetime: null }],
    mall: [{ mall_uuid: `${R}-m1`, mall_name_en: `Avenues ${R}`, mall_created_datetime: null, mall_updated_datetime: null }],
    university: [
      { university_id: C, university_name_en: `Kuwait University ${R}`, university_created_at: null, university_updated_at: null, deleted: 0 },
      // The same name again: M-4 maps it to the first row's item.
      { university_id: C + 1, university_name_en: `kuwait university ${R}`, university_created_at: null, university_updated_at: null, deleted: 0 },
      { university_id: C + 2, university_name_en: `Closed College ${R}`, university_created_at: null, university_updated_at: null, deleted: 1 },
    ],
    area: [{ area_uuid: `${R}-a1`, area_name_en: `Salmiya ${R}`, area_created_at: null, area_updated_at: null }],
    company: [{ company_id: C, parent_company_id: null, deleted: 0, company_name: `Company ${R}` }],
    store: none, store_manager: none, contact: none, company_contact: none, contact_email: none, contact_phone: none, candidate: none,
  } as Record<M4Table, Row[]>;
}

/** Drives the M-4 operator CLI against the suite's own database, with the synthetic rows as the legacy reader. */
async function importLegacy(): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "refleg-"));
  cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
  const { rows: [marker] } = await pool.query<{ target_id: string }>("INSERT INTO legacy_import_target (environment) VALUES ('staging') RETURNING target_id::text");
  writeFileSync(path.join(dir, "refresh.json"), JSON.stringify({ ok: true, startedAt: "2026-12-18T01:00:00.000Z", finishedAt: "2026-12-18T01:05:00.000Z", totalRows: 1 }));
  const revision = "b".repeat(40), artifact = "d".repeat(64);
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
    now: () => new Date("2026-12-18T06:00:00.000Z"),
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
  // A mutation harness names each child run (REFLEG_RUN), so its cleanup finds this run's database and no other.
  const run = process.env.REFLEG_RUN;
  if (run !== undefined && !/^(?:r[0-9a-f]{10}|s[0-9a-f]{11})$/.test(run)) throw Error("REFLEG_RUN is not a harness run token");
  db = await isolatedImportDatabase(URL, run ?? "refleg", (drop) => { cleanups.push(drop); }, "refdata_acceptance_");
  pool = db.pool;
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  const loginStore = logins;
  cleanups.push(async () => loginStore.close?.());
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM principals) AS p, (SELECT count(*)::int FROM catalogue_items) AS c, (SELECT count(*)::int FROM legacy_id_maps) AS m")).rows,
    [{ p: 0, c: 0, m: 0 }], "the suite's own database starts with no person, catalogue entry or id map row");
  await authz.upsertOrganization(createOrganization({ id: OPERATOR, name: "StudentHub" }));
  C = await fixtureIds(pool);
  await importLegacy();
});
after(async () => {
  const errors: unknown[] = [];
  for (const step of cleanups.reverse()) { try { await step(); } catch (error) { errors.push(error); } }
  if (errors.length) throw errors[0];
});

/** An operator staff member of this journey's own. */
async function staffMember(label: string): Promise<string> {
  const person = `refleg-${label}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id: person, pbuuids: [], displayName: `${label} staff`, email: `${label}.${R}@example.invalid` }));
  await authz.grantMany(person, [{ orgId: OPERATOR, role: "staff", scope: "subtree" }]);
  sessions[person] = token();
  await logins.sessions.put({ id: sessions[person]!, personId: person });
  return person;
}

async function gateway(t: TestContext) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(db!.url), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/reference-data`,
  };
  const runtime = createRuntimeLoginFromEnv(env)!;
  const catalogue = createRuntimeCatalogueFromEnv({ DATABASE_URL: db!.own(db!.url) })!;
  assert.ok(runtime && catalogue);
  let server: ReturnType<typeof createGatewayServer> | undefined;
  t.after(async () => { try { server?.closeAllConnections(); server?.close(); } finally { await catalogue.close(); await runtime.close(); } });
  server = createGatewayServer(undefined, undefined, undefined, runtime.application, undefined, undefined, undefined, catalogue.service);
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  return async (target: string, as: string) => {
    const res = await fetch(base + target, { redirect: "manual", headers: { accept: "text/html", cookie: `__Host-studenthub_session=${sessions[as]}` } });
    return { status: res.status, html: await res.text() };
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
/** The rows a catalogue page lists, as [entry id, name, code]. */
const listed = (html: string) => [...html.matchAll(/<tr><th scope="row"><a href="\/reference-data\/[a-z-]+\/([0-9a-f-]{36})">([^<]*)<\/a><\/th><td>([^<]*)<\/td><\/tr>/g)]
  .map((m) => [m[1]!, unescape(m[2]!), unescape(m[3]!)]);
/** An entry page's definition list, as label → value pairs, in order. */
const definitions = (html: string) => [...html.matchAll(/<dt>([^<]*)<\/dt><dd>([^<]*)<\/dd>/g)].map((m) => [m[1]!, unescape(m[2]!)]);
/** The platform item the id map names for a legacy row. */
async function mapped(table: string, legacyId: string): Promise<{ platform_id: string; outcome: string } | undefined> {
  return (await pool.query<{ platform_id: string; outcome: string }>("SELECT platform_id, outcome FROM legacy_id_maps WHERE legacy_table = $1 AND legacy_id = $2", [table, legacyId])).rows[0];
}

/** What each catalogue page must list from the import: legacy name and code, in the page's order. */
const EXPECTED_LISTS = () => ({
  country: [[`Kuwait ${R}`, "None"]],
  currency: [[`Kuwaiti dinar ${R}`, "KWD"], [`Odd dollar ${R}`, "ODD"]],
  bank: [[`Gulf Bank ${R}`, "None"], [`Partial Bank ${R}`, "None"]],
  tag: [[`Retail ${R}`, "None"]],
  brand: [[`Brand ${R}`, "None"]],
  mall: [[`Avenues ${R}`, "None"]],
  university: [[`Kuwait University ${R}`, "None"]],
  area: [[`Salmiya ${R}`, "None"]],
});

test("REFLEG_ACCEPT_LISTS each catalogue page lists the imported legacy entries by name and code; deleted, set-aside and merged rows are not listed again; reading writes nothing", async (t) => {
  const call = await gateway(t);
  const staff = await staffMember("lists");
  const before = await snapshot();
  for (const [type, expected] of Object.entries(EXPECTED_LISTS())) {
    const page = await call(`/reference-data/${type}`, staff);
    assert.equal(page.status, 200, `${type}: the list opens`);
    assert.deepEqual(listed(page.html).filter(([, name]) => name!.endsWith(R)).map(([, name, code]) => [name, code]), expected, `${type}: the imported entries, as legacy named them`);
  }
  assert.deepEqual(changed(before, await snapshot()), [], "reading the pages changes no table");
});

test("REFLEG_ACCEPT_DETAILS banks and currencies show the details legacy held; rows M-4 kept without details show Not set; a deleted row's entry page says Removed", async (t) => {
  const call = await gateway(t);
  const staff = await staffMember("details");
  const entry = async (type: string, table: string, legacyId: string) => {
    const item = await mapped(table, legacyId);
    assert.ok(item, `${table} ${legacyId}: mapped`);
    const page = await call(`/reference-data/${type}/${item.platform_id}`, staff);
    assert.equal(page.status, 200, `${table} ${legacyId}: the entry opens`);
    return definitions(page.html);
  };
  const pick = (rows: string[][], labels: string[]) => labels.map((label) => [label, rows.find(([l]) => l === label)?.[1]]);
  const BANK = ["State", "SWIFT code", "IBAN bank code", "ABK code", "Transfer type"];
  const CURRENCY = ["Code", "State", "Symbol", "Decimal places"];
  assert.deepEqual(pick(await entry("bank", "bank", id(0)), BANK),
    [["State", "Active"], ["SWIFT code", "GULBKWKW"], ["IBAN bank code", "GULB"], ["ABK code", "7"], ["Transfer type", "Local transfer"]], "bank: legacy payment codes, upper-cased, LCL as a local transfer");
  assert.deepEqual(pick(await entry("bank", "bank", id(2)), BANK),
    [["State", "Active"], ["SWIFT code", "Not set"], ["IBAN bank code", "Not set"], ["ABK code", "Not set"], ["Transfer type", "Not set"]], "partial bank: imported, its incomplete codes not set");
  assert.deepEqual(pick(await entry("bank", "bank", id(1)), ["State"]), [["State", "Removed"]], "deleted bank: Removed");
  assert.deepEqual(pick(await entry("currency", "currency", id(0)), CURRENCY),
    [["Code", "KWD"], ["State", "Active"], ["Symbol", "KD"], ["Decimal places", "3"]], "currency: legacy code, symbol and decimal places");
  assert.deepEqual(pick(await entry("currency", "currency", id(2)), CURRENCY),
    [["Code", "ODD"], ["State", "Active"], ["Symbol", "Not set"], ["Decimal places", "Not set"]], "odd currency: imported, its out-of-range details not set");
  assert.deepEqual(pick(await entry("currency", "currency", id(1)), ["State"]), [["State", "Removed"]], "deleted currency: Removed");
  assert.deepEqual(pick(await entry("university", "university", id(2)), ["State"]), [["State", "Removed"]], "deleted university: Removed");
});

test("REFLEG_ACCEPT_MAP each listed entry is the item the id map names for its legacy row; the merged duplicate maps to the listed item; the set-aside country has no item", async (t) => {
  const call = await gateway(t);
  const staff = await staffMember("map");
  const rows = (await call("/reference-data/university", staff)).html;
  const universities = listed(rows).filter(([, name]) => name!.endsWith(R));
  assert.equal(universities.length, 1, "university: one entry for the two same-name rows");
  const first = await mapped("university", id(0)), duplicate = await mapped("university", id(1));
  assert.deepEqual([first?.platform_id, first?.outcome], [universities[0]![0], "imported"], "university: the listed entry is the first row's item");
  assert.deepEqual([duplicate?.platform_id, duplicate?.outcome], [universities[0]![0], "merged"], "university: the duplicate maps to the same item");
  for (const [type, table, legacyId] of [["country", "country", id(0)], ["currency", "currency", id(0)], ["bank", "bank", id(0)], ["tag", "tag", id(0)],
    ["brand", "brand", `${R}-b1`], ["mall", "mall", `${R}-m1`], ["area", "area", `${R}-a1`]] as const) {
    const list = listed((await call(`/reference-data/${type}`, staff)).html).filter(([, name]) => name!.endsWith(R));
    const item = await mapped(table, legacyId);
    assert.ok(item && list.some(([entryId]) => entryId === item.platform_id), `${type}: the listed entry is the item mapped for legacy ${table} ${legacyId}`);
  }
  assert.equal(await mapped("country", id(1)), undefined, "country: the blank-name row has no item");
});

import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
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

// Synthetic acceptance evidence for A-06 legacy parity, dormant: with ORGANIZATION_SNAPSHOTS=imported (off by default),
// the company admin page reads the company data M-4 imported from legacy. Synthetic legacy `company` rows (a status
// override of 10, 9, 0 and an unusable value, the three activity counters, approved to hire, hourly rate, bonus
// commission and currency, and a sub-company with no terms of its own) are imported through the M-4 operator CLI (plan,
// keycheck, write). The page then shows each company's status as legacy derived it (an override wins, otherwise any
// positive counter makes it active), the imported override, approved to hire and terms (a sub-company shows its parent's
// rate and commission), and a status the platform stores later wins over the imported one, with a history line. With the
// variable unset, the same companies show nothing imported. It shows dormant behaviour only: no deployment sets the
// variable, and turning it on is a separate gate. It is not release verification and reads no legacy copy: the rows are
// synthetic, and the row stays "built" until the separate release check signs it off.
//
// The CLI and the gateway (createGatewayServer over createRuntimeLoginFromEnv) run in a database of the suite's own
// (helpers/isolated-import-database): created on the DATABASE_URL server, proven new and empty, migrated, and dropped
// afterwards. Every write the suite causes lands in that database; this is not a claim about anything else on the
// server. The import runs once, in before(). Each journey reads its own companies (the status change journey has a
// company of its own), so each passes alone.

const URL = process.env.DATABASE_URL ?? "";
/**
 * The mutation harness's ownership ledger for this run (ORGSNAP_LEDGER, set only by the harness, with ORGSNAP_RUN): before each
 * CREATE the suite appends `INTENT <name>`, and once the CREATE has committed `CREATED <name>`, so the harness drops
 * exactly the databases this run made, and nothing it merely finds under the run's prefix. Run directly, nothing is
 * recorded.
 */
const LEDGER = process.env.ORGSNAP_LEDGER;
if (LEDGER !== undefined && (process.env.ORGSNAP_RUN === undefined || path.basename(LEDGER) !== `${process.env.ORGSNAP_RUN}.ledger` || !path.isAbsolute(LEDGER))) throw new Error("ORGSNAP_LEDGER is not this run's ledger");
/**
 * ORGSNAP_RECORD_DELAY_MS (set only by the harness's record-window controls) holds the suite, synchronously, between a
 * CREATE's commit and its `CREATED` record, so a control can kill the run inside that window every time.
 */
const RECORD_DELAY_MS = Number(process.env.ORGSNAP_RECORD_DELAY_MS ?? 0);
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
const ORIGIN = "https://studenthub-org-snapshots.test.invalid";
const ACTOR = createHash("sha256").update("legacy-import:organization-snapshots-acceptance").digest("hex");
const KEYS = { digest: randomBytes(32), civilId: randomBytes(32) };
const R = randomUUID().slice(0, 8);

let db: IsolatedImportDatabase | undefined;
/** Teardown steps, each registered the moment its resource exists; run last-first, every one even if another fails. */
const cleanups: (() => Promise<unknown>)[] = [];
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore;
let rootAdmin = "";
const sessions = {} as Record<string, string>;
let C = 0;

type Row = Record<string, unknown>;
const zero = { total_candidate: 0, is_request_updates_in_30_days: 0, no_of_active_requests: 0 };
/**
 * Legacy-shaped companies: C an override of 10 (active), C+1 of 9 (under review), C+2 no override (0) with a positive
 * counter, C+3 no override and zero counters, C+4 an override legacy never used (7), C+5 no override and no counters, C+6
 * terms of its own, C+7 a sub-company of C+6 with none, C+8 an override of 9 for the status change journey.
 */
function legacy(): Record<M4Table, Row[]> {
  const none: Row[] = [];
  const company = (n: number, name: string, extra: Row) => ({ company_id: C + n, parent_company_id: null, deleted: 0, company_name: `${name} ${R}`, ...extra });
  return {
    country: none, currency: none, bank: none, tag: none, brand: none, mall: none, university: none, area: none, store: none, store_manager: none, candidate: none,
    contact: none, company_contact: none, contact_email: none, contact_phone: none,
    company: [
      company(0, "Override active", { company_status_override: 10, ...zero }),
      company(1, "Override review", { company_status_override: "9", ...zero }),
      company(2, "Counted active", { company_status_override: 0, ...zero, total_candidate: 3 }),
      company(3, "Counted inactive", { company_status_override: 0, ...zero }),
      company(4, "Odd override", { company_status_override: 7, ...zero }),
      company(5, "No counters", { company_status_override: null }),
      company(6, "Terms parent", { company_status_override: 10, ...zero, company_approved_to_hire: 1, company_hourly_rate: "1.500", company_bonus_commission: "10.00", currency_code: " kwd " }),
      { ...company(7, "Terms child", { company_status_override: 10, ...zero, company_approved_to_hire: 0, company_hourly_rate: null, company_bonus_commission: null }), parent_company_id: C + 6 },
      company(8, "Changed later", { company_status_override: 9, ...zero }),
    ],
  } as Record<M4Table, Row[]>;
}

/** Drives the M-4 operator CLI against the suite's own database, with the synthetic rows as the legacy reader. */
async function importLegacy(): Promise<void> {
  // Named after the harness run token, if any, so a harness can remove it after a child killed before its after hook.
  const dir = mkdtempSync(path.join(tmpdir(), `orgsnap-run-${process.env.ORGSNAP_RUN ?? "local"}-`));
  cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
  const { rows: [marker] } = await pool.query<{ target_id: string }>("INSERT INTO legacy_import_target (environment) VALUES ('staging') RETURNING target_id::text");
  writeFileSync(path.join(dir, "refresh.json"), JSON.stringify({ ok: true, startedAt: "2026-12-19T01:00:00.000Z", finishedAt: "2026-12-19T01:05:00.000Z", totalRows: 1 }));
  const revision = "a".repeat(40), artifact = "f".repeat(64);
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
  // A mutation harness names each child run (ORGSNAP_RUN), so its cleanup finds this run's database and no other.
  const run = process.env.ORGSNAP_RUN;
  if (run !== undefined && !/^(?:r[0-9a-f]{10}|s[0-9a-f]{11})$/.test(run)) throw Error("ORGSNAP_RUN is not a harness run token");
  db = await ownDatabase(run ?? "orgsnap", (drop) => { cleanups.push(drop); }, "orgsnap_");
  pool = db.pool;
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  const loginStore = logins;
  cleanups.push(async () => loginStore.close?.());
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM principals) AS p, (SELECT count(*)::int FROM legacy_company_snapshots) AS s, (SELECT count(*)::int FROM legacy_id_maps) AS m")).rows,
    [{ p: 0, s: 0, m: 0 }], "the suite's own database starts with no person, company snapshot or id map row");
  await authz.upsertOrganization(createOrganization({ id: OPERATOR, name: "StudentHub" }));
  rootAdmin = `orgsnap-admin-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id: rootAdmin, pbuuids: [], displayName: "Root Admin", email: `${rootAdmin}@example.invalid` }));
  await authz.grantMany(rootAdmin, [{ orgId: OPERATOR, role: "admin", scope: "subtree" }]);
  sessions[rootAdmin] = (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
  await logins.sessions.put({ id: sessions[rootAdmin]!, personId: rootAdmin });
  C = await fixtureIds(pool);
  await importLegacy();
});
after(async () => {
  const errors: unknown[] = [];
  for (const step of cleanups.reverse()) { try { await step(); } catch (error) { errors.push(error); } }
  if (errors.length) throw errors[0];
});

/** The imported organization for a legacy company. */
async function company(n: number): Promise<string> {
  const row = (await pool.query<{ platform_id: string }>("SELECT platform_id FROM legacy_id_maps WHERE legacy_table = 'company' AND legacy_id = $1", [String(C + n)])).rows[0];
  assert.ok(row, `company ${n}: mapped`);
  return row.platform_id;
}

/** The real gateway, with ORGANIZATION_SNAPSHOTS as given (undefined leaves it unset), signed in as the root admin. */
async function gateway(t: TestContext, snapshots: string | undefined) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(db!.url), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/workspace`, SAFE_WRITE_SIGNING_KEY: Buffer.alloc(32, 5).toString("base64"),
    ...(snapshots === undefined ? {} : { ORGANIZATION_SNAPSHOTS: snapshots }),
  };
  const runtime = createRuntimeLoginFromEnv(env);
  assert.ok(runtime, "the login runtime starts");
  // The runtime's close is registered before the server is built, so it runs even if building or listening fails.
  t.after(() => runtime.close());
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  t.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const cookie = `__Host-studenthub_session=${sessions[rootAdmin]}`;
  const get = async (target: string) => {
    const res = await fetch(base + target, { redirect: "manual", headers: { accept: "text/html", cookie } });
    return { status: res.status, html: await res.text() };
  };
  const post = async (target: string, body: URLSearchParams) => {
    const res = await fetch(base + target, { method: "POST", redirect: "manual", body,
      headers: { accept: "text/html", cookie, origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" } });
    return { status: res.status, location: res.headers.get("location"), html: await res.text() };
  };
  return { get, post };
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
const adminPath = (orgId: string) => `/workspace/companies/${encodeURIComponent(orgId)}/admin`;
/** What the company admin page shows: the effective status, the override select, approved to hire and the three terms. */
function adminView(html: string) {
  const effective = /<dl class="profile-fields"><div><dt>[^<]*<\/dt><dd class="read-only">([^<]*)<\/dd><\/div><\/dl>/.exec(html)?.[1];
  const selected = (field: string) => {
    const form = new RegExp(`<select id="admin-${field}" name="value"[^>]*>(.*?)</select>`).exec(html)?.[1] ?? "";
    const picked = [...form.matchAll(/<option value="([^"]*)" selected>/g)].map((m) => m[1]);
    return picked.length === 1 ? picked[0] : `${picked.length} selected`;
  };
  const box = (field: string) => {
    const boxes = [...html.matchAll(new RegExp(`<input id="admin-${field}" name="value" type="text" maxlength="[0-9]+" value="([^"]*)"`, "g"))];
    return boxes.length === 1 ? unescape(boxes[0]![1]!) : `${boxes.length} boxes`;
  };
  return { status: effective === undefined ? undefined : unescape(effective), override: selected("status"), approved: selected("approved_to_hire"),
    hourly: box("hourly_rate"), commission: box("bonus_commission"), currency: box("currency_code") };
}
/** The status history lines, as "from → to". */
const history = (html: string) => [...html.matchAll(/<li>([^<]*) → ([^<]*) <time/g)].map((m) => `${unescape(m[1]!)} → ${unescape(m[2]!)}`);
/** The review page's hidden confirm fields. */
function hidden(page: string): URLSearchParams {
  const out = new URLSearchParams();
  for (const match of page.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) out.set(match[1]!, unescape(match[2]!));
  return out;
}

test("ORGSNAP_ACCEPT_STATUS with ORGANIZATION_SNAPSHOTS=imported, each imported company's admin page shows the status legacy derived: the override wins, otherwise any positive activity counter; reading writes nothing", async (t) => {
  const http = await gateway(t, "imported");
  const ids = await Promise.all([0, 1, 2, 3, 4, 5].map(company));
  const before = await snapshot();
  const view = async (n: number) => {
    const page = await http.get(adminPath(ids[n]!));
    assert.equal(page.status, 200, `company ${n}: the admin page opens`);
    const { status, override } = adminView(page.html);
    return [status, override];
  };
  assert.deepEqual(await Promise.all([0, 1, 2, 3, 4, 5].map(view)), [
    ["Active", "active"],
    ["Under review", "under_review"],
    ["Active", "none"],
    ["Inactive", "none"],
    ["Inactive", "none"],
    ["Not set", "none"],
  ], "each company's status and imported override, as legacy derived them");
  assert.deepEqual(changed(before, await snapshot()), [], "reading the pages changes no table");
});

test("ORGSNAP_ACCEPT_TERMS with ORGANIZATION_SNAPSHOTS=imported, the admin page shows the imported approved to hire and terms; a sub-company with none of its own shows its parent's rate and commission", async (t) => {
  const http = await gateway(t, "imported");
  const view = async (n: number) => {
    const page = await http.get(adminPath(await company(n)));
    assert.equal(page.status, 200, `company ${n}: the admin page opens`);
    const { approved, hourly, commission, currency } = adminView(page.html);
    return { approved, hourly, commission, currency };
  };
  assert.deepEqual(await view(6), { approved: "true", hourly: "1.5", commission: "10", currency: "KWD" }, "parent: the imported terms, as legacy held them");
  assert.deepEqual(await view(7), { approved: "false", hourly: "1.5", commission: "10", currency: "" }, "sub-company: its parent's rate and commission");
});

test("ORGSNAP_ACCEPT_CHANGE with ORGANIZATION_SNAPSHOTS=imported, a status the admin stores later wins over the imported override, and clearing it leaves the counters, not the override, to decide", async (t) => {
  const http = await gateway(t, "imported");
  const orgId = await company(8);
  const before = await http.get(adminPath(orgId));
  assert.deepEqual([adminView(before.html).status, adminView(before.html).override, history(before.html)], ["Under review", "under_review", []], "before: the imported status and override, no history");
  const change = async (value: string, which: string) => {
    const review = await http.post(`${adminPath(orgId)}/preview`, new URLSearchParams({ field: "status", value }));
    assert.equal(review.status, 200, `${which}: preview status`);
    // The review and the history name the platform's own stored status; the imported override is not a stored status.
    const current = /<dt>Current value<\/dt><dd class="current-value">([^<]*)<\/dd>/.exec(review.html)?.[1];
    const done = await http.post(`${adminPath(orgId)}/confirm`, hidden(review.html));
    assert.deepEqual([done.status, done.location], [303, adminPath(orgId)], `${which}: confirm, back to the admin page`);
    return current;
  };
  assert.equal(await change("active", "active"), "Not set", "active: the review's current value is the platform's stored status (none yet)");
  const active = await http.get(adminPath(orgId));
  assert.deepEqual([adminView(active.html).status, adminView(active.html).override, history(active.html)], ["Active", "active", ["Not set → Active"]],
    "active: the stored status wins over the imported override, with a history line");
  assert.equal(await change("none", "clear"), "Active", "clear: the review's current value is the stored status");
  const cleared = await http.get(adminPath(orgId));
  assert.deepEqual([adminView(cleared.html).status, adminView(cleared.html).override, history(cleared.html)], ["Inactive", "none", ["Active → Not set", "Not set → Active"]],
    "clear: the imported override no longer applies, and the zero counters decide");
});

test("ORGSNAP_ACCEPT_OFF with ORGANIZATION_SNAPSHOTS unset or unconfigured, the same imported companies show nothing imported", async (t) => {
  for (const flag of [undefined, "unconfigured"]) {
    const http = await gateway(t, flag);
    for (const n of [0, 6]) {
      const page = await http.get(adminPath(await company(n)));
      assert.equal(page.status, 200, `${flag ?? "unset"}, company ${n}: the admin page opens`);
      assert.deepEqual(adminView(page.html), { status: "Not set", override: "none", approved: "false", hourly: "", commission: "", currency: "" },
        `${flag ?? "unset"}, company ${n}: nothing imported is shown`);
    }
  }
});

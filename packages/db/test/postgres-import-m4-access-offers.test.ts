import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { before, test, type TestContext } from "node:test";
import { main, postgresTarget, type CliDeps, type M4Receipt } from "../../../tools/legacy-import/src/m4-cli.js";
import { type M4Report, type M4Table } from "../../../tools/legacy-import/src/m4-run.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";
import { ROOT, authorizeDecision, rootOperator, decisionEnv, decisionOperators, DESK_URL, LINEAR_ID, SUCCESSOR_DESK_URL } from "./helpers/legacy-decision-operators.js";
// The package's own build (as the CLI and the stores use it), so the mutation harness's mutants reach these calls.
import { accessTerms, issueDecisionAuthorization } from "@studenthub/db/legacy-access-decisions";
import { recordAccessDecision } from "@studenthub/db/import";
import pg from "pg";


import { PostgresLegacyAccessOffers } from "@studenthub/db/legacy-access-offers";
import { activateLegacyAccess } from "@studenthub/db/import";
import { PostgresLegacyAccessReview, type LegacyReviewRequest } from "@studenthub/db/legacy-access-review";
import { PostgresAccessPausesStore, principalAuditRef, requestAuditRef } from "@studenthub/db/access";
import { mayOpenAccessAdmin } from "../../access/src/grant-catalogue.js";
import { legacyReviewWrites, mayAssignLegacyAccess } from "../../access/src/legacy-access-review.js";

// Synthetic CLI journeys. Ownership and interruption protocol follows the
// contact delta suite, so only this run's positively recorded DBs can be swept.
const URL = process.env.DATABASE_URL ?? "";
/**
 * The mutation harness's ownership ledger for this run (LEGACY_OFFERS_LEDGER, set only by the harness, with LEGACY_OFFERS_RUN): before each
 * CREATE the suite appends `INTENT <name>`, and once the CREATE has committed `CREATED <name>`, so the harness drops
 * exactly the databases this run made, and nothing it merely finds under the run's prefix. Run directly, nothing is
 * recorded.
 */
const LEDGER = process.env.LEGACY_OFFERS_LEDGER;
if (LEDGER !== undefined && (process.env.LEGACY_OFFERS_RUN === undefined || path.basename(LEDGER) !== `${process.env.LEGACY_OFFERS_RUN}.ledger` || !path.isAbsolute(LEDGER))) throw new Error("LEGACY_OFFERS_LEDGER is not this run's ledger");
/**
 * LEGACY_OFFERS_RECORD_DELAY_MS (set only by the harness's record-window controls) holds the suite, synchronously, between a
 * CREATE's commit and its `CREATED` record, so a control can kill the run inside that window every time.
 */
const RECORD_DELAY_MS = Number(process.env.LEGACY_OFFERS_RECORD_DELAY_MS ?? 0);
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
  return isolatedImportDatabase(URL, label, cleanup, prefix, name, (created) => { holdBeforeRecord(); appendFileSync(LEDGER, `CREATED ${created}\n`); }, `${prefix}admin`);
}
const RUN = process.env.LEGACY_OFFERS_RUN ?? "local";
assert.match(RUN, /^[a-z0-9]{1,12}$/, "LEGACY_OFFERS_RUN is a short lower-case token");
const PREFIX = `loff_${RUN}_`;
const ACTOR = createHash("sha256").update("legacy-import:access-offers").digest("hex");
const NOW = "2026-12-22T06:00:00.000Z";
const KEYS = { digest: randomBytes(32), civilId: randomBytes(32) };
const KEY_ENV = { M4_CONTACT_DIGEST_KEY: KEYS.digest.toString("base64"), M4_CIVIL_ID_ENCRYPTION_KEY: KEYS.civilId.toString("base64") };
type Row = Record<string, unknown>;
type Sources = Record<M4Table, Row[]>;

before(() => {
  assert.ok(URL, "DATABASE_URL is required for the legacy offer journeys");
});

/** A fresh database of the journey's own, with the operator organization. */
async function isolated(t: TestContext, stores: { close(): Promise<void> }[]): Promise<IsolatedImportDatabase & { operator: string }> {
  const db = await ownDatabase("access", (drop) => t.after(async () => { try { await Promise.all(stores.map((s) => s.close())); } finally { await drop(); } }), PREFIX);
  assert.deepEqual((await db.pool.query("SELECT (SELECT count(*)::int FROM legacy_id_maps) AS m, (SELECT count(*)::int FROM company_contacts) AS c, (SELECT count(*)::int FROM grants) AS g, (SELECT count(*)::int FROM store_manager_access) AS s")).rows,
    [{ m: 0, c: 0, g: 0, s: 0 }], "the journey's own database starts with no id map row, contact, grant or store manager access");
  const operator = `import-operator-${randomUUID()}`;
  await db.pool.query("INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, 'Operator', NULL)", [operator]);
  return Object.assign(db, { operator });
}

/** A staging-marked target, the CLI's deps over the current synthetic rows, and a plan + write pair. */
async function harness(t: TestContext, db: IsolatedImportDatabase & { operator: string }, sourcesOf: () => Sources) {
  const { pool, operator } = db;
  const selects: string[] = [];
  const dir = mkdtempSync(path.join(tmpdir(), `loff-${RUN}-`));
  // Its removal is registered as soon as it exists, before anything else can fail.
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { rows: [marker] } = await pool.query<{ target_id: string }>("INSERT INTO legacy_import_target (environment) VALUES ('staging') RETURNING target_id::text");
  writeFileSync(path.join(dir, "refresh.json"), JSON.stringify({ ok: true, startedAt: "2026-12-22T01:00:00.000Z", finishedAt: "2026-12-22T01:05:00.000Z", totalRows: 1 }));
  const revision = "b".repeat(40), artifact = "d".repeat(64);
  const env = {
    M4_OUTPUT_DIR: path.join(dir, "out"), M4_REVISION: revision, M4_ARTIFACT_DIGEST: artifact, M4_TARGET_ID: marker!.target_id, M4_OPERATOR_ORG_ID: operator,
    LEGACY_REFRESH_REPORT: path.join(dir, "refresh.json"), LEGACY_REFRESH_LOCK: path.join(dir, "lock"),
    M4_IMPORT_ACTOR: ACTOR, M4_DATABASE_URL: db.url, ...KEY_ENV,
  };
  const deps = (extra: Record<string, string> = {}): CliDeps => ({
    env: { ...env, ...extra, M4_INVOCATION: randomUUID() },
    lock: async () => ({ held: true, release: () => undefined }),
    // Every legacy SELECT is recorded, so a journey can show what M-4 reads.
    reader: () => ({ rows: async (sql) => { selects.push(sql); return sourcesOf()[/FROM `([a-z_]+)`$/.exec(sql)![1] as M4Table]; } }),
    // Every CLI connection is to the journey's own database, or the run fails.
    target: (e) => postgresTarget(db.own(e.M4_DATABASE_URL), ACTOR, operator, { digest: KEYS.digest, civilId: Buffer.from(e.M4_CIVIL_ID_ENCRYPTION_KEY!, "base64") }),
    provenance: () => ({ head: revision, clean: true, artifact }),
    // Scratch decisions only: the command is pinned dormant in code (ACCESS_DECISIONS_ENABLED).
    accessDecisions: true,
    now: () => new Date(NOW),
    log: () => undefined,
    error: () => undefined,
  });
  const file = (d: CliDeps, mode: string, what: "receipt" | "report") => JSON.parse(readFileSync(path.join(dir, "out", `${d.env.M4_INVOCATION}.${mode}.${what}.json`), "utf8"));
  const once = async (mode: string, extra: Record<string, string> = {}) => {
    const d = deps(extra);
    const exit = await main([mode], d);
    return { exit, receipt: file(d, mode, "receipt") as M4Receipt, report: () => file(d, mode, "report") as M4Report & { vanished?: Record<string, string[]> } };
  };
  /** A reviewed plan, then the write bound to it. */
  const write = async () => {
    const plan = await once("plan");
    assert.equal(plan.exit, 0, "the plan runs");
    return { plan, ...(await once("write", { M4_EXPECTED_PLAN: plan.receipt.plan! })) };
  };
  const receipts = () => readdirSync(path.join(dir, "out")).filter((name) => name.endsWith(".receipt.json")).map((name) => ({ name, text: readFileSync(path.join(dir, "out", name), "utf8") }));
  /** Every receipt and report the CLI wrote in this journey, by name. */
  const outputs = () => readdirSync(path.join(dir, "out")).filter((name) => name.endsWith(".json")).map((name) => ({ name, text: readFileSync(path.join(dir, "out", name), "utf8") }));
  /** Rewrites one receipt the CLI wrote, as a lost or interrupted publish would have left it. */
  const setReceipt = (name: string, change: (r: Record<string, unknown>) => void) => {
    const file = path.join(dir, "out", name);
    const r = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    change(r);
    writeFileSync(file, JSON.stringify(r));
  };
  return { once, write, receipts, outputs, selects, setReceipt };
}

/** Every public table, each as its rows' whole text, sorted. */
async function snapshot(pool: IsolatedImportDatabase["pool"]): Promise<Record<string, string[]>> {
  const { rows: all } = await pool.query<{ t: string }>("SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
  return Object.fromEntries(await Promise.all(all.map(async ({ t }) => [t, (await pool.query<{ r: string }>(`SELECT x::text AS r FROM ${t} x ORDER BY 1`)).rows.map((x) => x.r)] as const)));
}
/** The tables whose rows differ between two snapshots, and for each the rows added and removed. */
function diff(before: Record<string, string[]>, after: Record<string, string[]>) {
  const out: Record<string, { added: string[]; removed: string[] }> = {};
  for (const t of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const a = new Set(before[t] ?? []), b = new Set(after[t] ?? []);
    const added = [...b].filter((r) => !a.has(r)), removed = [...a].filter((r) => !b.has(r));
    if (added.length || removed.length) out[t] = { added, removed };
  }
  return out;
}
/** The latest-write stamp every write updates whatever legacy holds; journey() checks it apart, against each receipt. */
// The latest write and its access handoff (0417) name each invocation, so they change on every replay.
const BOOKKEEPING = new Set(["public.legacy_import_last_write", "public.legacy_access_handoff"]);
function changedTables(before: Record<string, string[]>, after: Record<string, string[]>) {
  return Object.fromEntries(Object.entries(diff(before, after)).filter(([t]) => !BOOKKEEPING.has(t)));
}

const person = (id: string, email = id + "@example.invalid", verified: unknown = 1): Row => ({
  contact_uuid: id, contact_name: "Synthetic " + id, contact_email: email, contact_email_verification: verified, deleted: 0,
});
const member = (id: string, company = 71): Row => ({
  contact_uuid: id, company_contact_uuid: "link-" + id, company_id: company, allow_access: 1, created_at: null, updated_at: null,
});
const store = (id: number, company: number, pointer: string | null): Row => ({
  store_id: id, company_id: company, store_name: "Test Store " + id, store_manager_uuid: pointer, deleted: 0,
  brand_uuid: null, mall_uuid: null, store_created_at: null, store_updated_at: null, store_location: null,
});
const manager = (id: string, storeId = 81): Row => ({
  store_manager_uuid: id, store_id: storeId, company_id: 71, email: id + "@example.invalid",
  email_verification: 1, name: "Synthetic Manager", updated_at: null,
});
const source = (): Sources => ({
  country: [], currency: [], bank: [], tag: [], brand: [], mall: [], university: [], area: [], contact_email: [], contact_phone: [], candidate: [],
  company: [71,72].map((c) => ({ company_id: c, parent_company_id: c === 71 ? null : 71, deleted: 0, company_name: "Company " + c })),
  contact: [person("alex")], company_contact: [member("alex")], store: [store(81, 72, null), store(82, 71, null)], store_manager: [],
});

async function fixture(t: TestContext) {
  const stores: { close(): Promise<void> }[] = [];
  const db = await isolated(t, stores);
  const { pool, operator } = db;
  const src = source();
  const cli = await harness(t, db, () => src);
  assert.equal((await cli.once("keycheck")).exit, 0, "fixture keys");
  const sql = async (query: string, ...values: unknown[]) => (await pool.query(query, values)).rows;
  await sql("INSERT INTO principals (id,email) SELECT id,id||'@example.invalid' FROM unnest($1::text[]) id",
    ["alex", "staff", "admin", "store", "other", "pointer"]);
  await sql("INSERT INTO grants (principal_id,org_id,role,scope) VALUES ('staff',$1,'staff','subtree'),('admin',$1,'admin','subtree')", operator);
  const oidc = async (who: string, source = "oidc", verified = true) => {
    await sql(`INSERT INTO principal_email_verifications (principal_id,email,source,verified)
      SELECT id,principal_email_key(email),$2,$3 FROM principals WHERE id=$1
      ON CONFLICT (principal_id,email) DO UPDATE SET source=excluded.source,verified=excluded.verified`, who, source, verified);
  };
  const logs: string[] = [];
  const offers = (key = KEYS.digest) => {
    const result = new PostgresLegacyAccessOffers({ connectionString: db.url, key, log: (c) => logs.push(c) });
    stores.push(result);
    return result;
  };
  const own = offers();
  const staff = new PostgresLegacyAccessReview({
    connectionString: db.url, mayOpen: (g) => mayOpenAccessAdmin(g, [operator]), mayAssign: (s) => mayAssignLegacyAccess(s, [operator]),
  });
  stores.push(staff);
  const review = legacyReviewWrites(staff, randomBytes(32));
  // Decisions come from one-time authorizations (0416) on root (0420): operator staff records D1 and D2, the root admin signs D3.
  const recorders = await decisionOperators(pool);
  const decide = async (decision: "D1" | "D2" | "D3", value: string) => {
    const token = await authorizeDecision(pool, recorders[decision === "D3" ? 1 : 0], decision, value);
    const result = await cli.once("accessdecision", decisionEnv(decision, value, token));
    assert.equal(result.exit, 0, "scratch decision " + decision + " " + (result.receipt.code ?? ""));
  };
  // A claim policy change, signed off again by the root admin: a D2 recorded after a sign-off voids it (0420).
  const policy = async (value: string) => {
    await decide("D2", value);
    await decide("D3", (await sql("SELECT value FROM legacy_access_decisions WHERE decision='D1' ORDER BY revision DESC LIMIT 1"))[0]!.value as string);
  };
  const sign = async (policy = "offer", value = "recruiter/self") => {
    await decide("D1", value); await decide("D2", policy); await decide("D3", value);
  };
  const write = async (expected = 0) => {
    const w = await cli.write();
    assert.equal(w.exit, expected, "write exit " + expected + " " + (w.receipt.code ?? ""));
    const stamp = await sql("SELECT invocation,status FROM legacy_import_last_write");
    assert.deepEqual(stamp, [{ invocation: w.receipt.invocation, status: expected === 1 ? "started" : w.receipt.status }]);
    if (expected === 1) return { ...w, step: w.receipt.steps[0]!, stats: [] };
    assert.equal(w.plan.receipt.accessPolicy, undefined, "no policy on the plan");
    const step = w.receipt.steps.find((s) => s.step === "legacy_access")!;
    assert.doesNotMatch(JSON.stringify(w.report()), /@example[.]invalid|Synthetic /, "report redaction");
    return { ...w, step, stats: [step.write!.inserted, step.write!.withdrawn, step.write!.unchanged] };
  };
  const replay = async (exit = 0) => {
    const before = await snapshot(pool);
    const w = await write(exit);
    assert.deepEqual(w.stats.slice(0, 2), [0, 0], "no replacement on replay");
    assert.deepEqual(changedTables(before, await snapshot(pool)), {}, "all public rows unchanged on replay except the write stamp");
    return w;
  };
  const actions = async () => sql("SELECT * FROM access_grant_events");
  const current = async () => sql(`SELECT c.legacy_table,c.legacy_id,c.kind,c.record_id AS id,
    coalesce(o.state,r.state) AS state,r.reason,coalesce(o.org_id,r.org_id) AS org
    FROM legacy_access_current c LEFT JOIN legacy_access_offers o ON c.offer_id=o.id
    LEFT JOIN legacy_access_review r ON c.review_id=r.id ORDER BY c.legacy_table,c.legacy_id`);
  const request = (id: string, target = "alex"): LegacyReviewRequest => ({
    id, target, action: "assign", reason: "Imported membership", evidence: "Confirmed by company owner",
  });
  const accept = (offer: { id: string; version: string }, principal = "alex") => own.respond(principal, offer.id, "accept", offer.version);
  const grantCount = async () => (await sql(`SELECT (SELECT count(*)::int FROM grants WHERE org_id<>$1 AND org_id<>'root') AS company,
    (SELECT count(*)::int FROM store_manager_access WHERE revoked_at IS NULL) AS store,
    (SELECT count(*)::int FROM authorization_mutation_audit) AS audit, (SELECT count(*)::int FROM access_grant_events) AS events`, operator))[0];
  return { ...cli, src, db, sql, sign, decide, policy, recorders, own, staff, review, oidc, write, replay, current, request, actions, accept, grantCount, offers, logs };
}
const none = { company: 0, store: 0, audit: 0, events: 0 };
const one = { company: 1, store: 0, audit: 1, events: 1 };

test("OFFERS_BASELINE sources, names, sub-company scope and privacy", async (t) => {
  const h = await fixture(t), { src } = h;
  await h.sign();
  src.contact.push(person("pointer"), { ...person("gone"), deleted: 1 }, person("unknown", undefined, null));
  src.company_contact.push(member("gone"), member("unknown"));
  src.store[1]!.store_manager_uuid = "pointer";
  src.store_manager.push({ ...manager("store"), store_manager_uuid: "link-alex" },
    { ...manager("bad"), email_verification: 0 }, { ...manager("blank"), name: null, email_verification: 0 });
  const w = await h.write();
  assert.deepEqual(w.step.rules, { "access.offered": 2, "access.pointerOnly": 1, "access.unverified": 3, "access.personDeleted": 1 }, "baseline rules");
  // A verified pointer alone goes to staff (access.pointerOnly), never an offer.
  assert.deepEqual(w.stats, [6,0,0], "one record per retained source");
  assert.deepEqual(await h.grantCount(), none, "no import grant");
  assert.equal((await h.current()).filter((r) => r.legacy_id === "link-alex").length, 2, "table separates ids");
  const rows = await h.staff.list("staff");
  assert.deepEqual(rows!.map((r) => r.contactDisplay).filter(Boolean).sort(),
    ["Synthetic Manager bad@example.invalid", "Synthetic pointer pointer@example.invalid", "Synthetic unknown unknown@example.invalid", "blank@example.invalid"], "staff names only");
  assert.deepEqual(rows!.filter((r) => r.reason === "access.pointerOnly").map((r) => [r.sourceRef, r.storeName]),
    [["store:82:pointer", "Test Store 82"]], "the pointer is a staff item on its store");
  assert.doesNotMatch(JSON.stringify(await h.sql("SELECT * FROM legacy_access_offers")), /@|Synthetic /, "offer privacy");
  assert.doesNotMatch(JSON.stringify(h.receipts()), /@|link-alex|Synthetic Manager|unknown@example|password/i, "receipt privacy");
  assert.doesNotMatch(h.selects.join(" "), /password|auth_key|reset|otp|token/i, "credential-free source projections");
  for (const id of ["alex","store","pointer"]) await h.oidc(id);
  const offer = (await h.own.list("store"))![0]!;
  assert.deepEqual([offer.orgName, offer.storeName], ["Company 72","Test Store 81"], "store belongs to child");
  assert.deepEqual(await h.own.list("pointer"), [], "a pointer alone is never claimable");
  assert.equal(await h.accept(offer, "store"), "accepted", "store claim");
  assert.deepEqual(await h.grantCount(), { ...one, company: 0, store: 1 }, "store transaction");
  assert.equal((await h.actions())[0]?.scope, "store");
  assert.equal((await h.sql("SELECT count(*)::int n FROM email_outbox"))[0]?.n, 0, "no notices");
  src.store_manager.splice(0,1);
  const held = await h.write(3);
  assert.equal(held.receipt.stale?.legacy_access, 1, "manager disappearance holds grant");
  await h.replay(3);
  // contact_display reaches only the staff review store (design §2): no receipt or report the CLI wrote names anyone.
  const outputs = h.outputs();
  assert.ok(outputs.some((o) => o.name.endsWith(".report.json")) && outputs.some((o) => o.name.endsWith(".receipt.json")), "reports and receipts were written");
  for (const o of outputs) assert.doesNotMatch(o.text, /@example[.]invalid|Synthetic |"(alex|store|pointer|gone|unknown|bad|blank)@/, "no fixture name or address in " + o.name);
});

test("OFFERS_EXPIRY an unclaimed offer lapses after 30 days and goes to staff until legacy changes", async (t) => {
  const h = await fixture(t), { src } = h;
  await h.sign();
  src.contact.push(person("other"));
  src.company_contact.push(member("other"));
  await h.write();
  const windows = await h.sql("SELECT DISTINCT round(extract(epoch FROM expires_at - created_at))::int AS seconds FROM legacy_access_offers");
  assert.deepEqual(windows, [{ seconds: 30 * 86400 }], "offers are written with a 30-day window");
  for (const id of ["alex", "other"]) await h.oidc(id);
  const kept = (await h.own.list("other"))![0]!;
  assert.equal(await h.accept(kept, "other"), "accepted", "a claim inside the window");
  const offer = (await h.own.list("alex"))![0]!;
  await h.sql("UPDATE legacy_access_offers SET expires_at=clock_timestamp() - interval '1 second' WHERE state='open'");
  assert.deepEqual(await h.own.list("alex"), [], "an expired offer is not listed");
  assert.equal(await h.accept(offer).catch((e: Error) => e.message), "notFound", "nor accepted");
  assert.equal(await h.own.respond("alex", offer.id, "decline", offer.version), "notFound", "nor declined");
  // Before the next write, staff see it as expired and get that answer, not a preview the database would refuse to confirm.
  const queued = (await h.staff.list("admin"))!.filter((r) => r.kind === "offer").map((r) => [r.id, r.state, r.expired ?? false]);
  assert.deepEqual(queued, [[offer.id, "open", true]], "the staff queue marks the lapsed offer expired");
  assert.equal((await h.staff.list("admin", kept.id))!.find((r) => r.id === kept.id)?.expired, undefined, "a claimed offer is not expired");
  // The exact-id preview's records CTE is inlined (no volatile function inside it), so it reads by id, not whole tables.
  const plan = JSON.stringify((await h.sql(`EXPLAIN (FORMAT JSON) ${PostgresLegacyAccessReview.staffRowsSql(false, offer.id, true)}`, offer.id))[0]);
  assert.ok(!plan.includes('"CTE Scan"') && !plan.includes('"Subplan Name":"CTE records"'), "the exact-id staff query inlines its records CTE");
  const expiredAnswer = { kind: "refused", reason: "access.offerExpired" };
  assert.deepEqual(await h.staff.act("admin", h.request(offer.id)), expiredAnswer, "no assignment preview for an expired offer");
  assert.deepEqual(await h.staff.act("admin", h.request(offer.id), { tokenId: "a".repeat(64), version: "b".repeat(64), expiresAt: Date.now() + 60_000 }),
    expiredAnswer, "nor a confirmation");
  assert.deepEqual(await h.sql("SELECT count(*)::int AS n FROM legacy_access_actions WHERE record_id=$1", offer.id), [{ n: 0 }], "and no staff action is recorded");
  assert.deepEqual(await h.grantCount(), one, "nothing granted");
  const lapsed = await h.write();
  assert.deepEqual([lapsed.stats[0], lapsed.stats[1], lapsed.step.rules["access.offerExpired"], lapsed.step.rules["access.claimed"]], [1, 1, 1, 1],
    "the next write hands the lapsed offer to staff and leaves the claimed one alone");
  assert.deepEqual(await h.sql("SELECT legacy_id,withdrawn_reason FROM legacy_access_offers WHERE state='withdrawn'"), [{ legacy_id: "link-alex", withdrawn_reason: "expired" }], "the lapsed offer is withdrawn as expired");
  assert.deepEqual((await h.current()).map((r) => [r.legacy_id, r.kind, r.state, r.reason]),
    [["link-alex", "review", "open", "access.offerExpired"], ["link-other", "offer", "claimed", null]], "staff item for the lapsed offer");
  assert.deepEqual(await h.grantCount(), one, "only the claim inside the window granted");
  await h.replay(); await h.replay();
  src.contact[0]!.contact_name = "Renamed alex";
  const renewed = await h.write();
  assert.deepEqual([renewed.stats[0], renewed.stats[1]], [1, 1], "a changed legacy row is new evidence: a fresh offer");
  const reopened = (await h.current()).find((r) => r.legacy_id === "link-alex")!;
  assert.deepEqual([reopened.kind, reopened.state], ["offer", "open"]);
  assert.equal((await h.own.list("alex"))?.length, 1, "with its own new window");
});

test("OFFERS_LAPSE_SOURCE an expiry is a fact about its source: no change of queue reason renews it, only a changed source", async (t) => {
  const h = await fixture(t), { src } = h;
  await h.sign();
  await h.oidc("alex");
  await h.write();
  const offer = (await h.current())[0]!;
  assert.deepEqual([offer.kind, offer.state], ["offer", "open"], "an open offer");
  await h.sql("UPDATE legacy_access_offers SET expires_at=clock_timestamp() - interval '1 second' WHERE state='open'");
  // The policy turns staff-only in the same write that sees the offer lapse: the queue reason is staff-only, but the
  // expiry is recorded against the source all the same.
  await h.policy("staffOnly");
  const lapsed = await h.write();
  assert.equal(lapsed.step.rules["access.staffOnlyPolicy"], 1, "the lapse under a staff-only policy goes to staff");
  assert.deepEqual(await h.sql("SELECT withdrawn_reason FROM legacy_access_offers WHERE id=$1", offer.id), [{ withdrawn_reason: "expired" }],
    "the lapsed offer is withdrawn as expired, though its staff item carries the policy reason");
  assert.deepEqual(await h.sql("SELECT offer_id::text,legacy_table,legacy_id FROM legacy_access_expiries"),
    [{ offer_id: offer.id, legacy_table: "company_contact", legacy_id: "link-alex" }], "the expiry is recorded against its source");
  await h.replay();
  // Back to offers: the source is unchanged, so it stays with staff, now under the expiry reason.
  await h.policy("offer");
  const back = await h.write();
  assert.deepEqual([back.stats[0], back.step.rules["access.offerExpired"]], [1, 1], "a policy change back to offers does not renew the expired source");
  assert.deepEqual((await h.current()).map((r) => [r.kind, r.state, r.reason]), [["review", "open", "access.offerExpired"]], "the staff item names the expiry");
  assert.deepEqual(await h.own.list("alex"), [], "nothing to accept");
  await h.replay();
  // A duplicate peer joins and leaves: the queue reason changes twice, and the source is still the expired one.
  src.contact.push(person("peer", "alex@example.invalid"));
  src.company_contact.push(member("peer"));
  assert.equal((await h.write()).step.rules["access.emailDuplicate"], 2, "the peer makes both duplicates");
  src.contact.pop(); src.company_contact.pop();
  const alone = await h.write();
  assert.equal(alone.step.rules["access.offerExpired"], 1, "a duplicate group that splits again does not renew the expired source");
  assert.deepEqual((await h.current()).map((r) => [r.legacy_id, r.kind, r.reason]), [["link-alex", "review", "access.offerExpired"]], "still with staff");
  await h.replay();
  await assert.rejects(h.sql("DELETE FROM legacy_access_expiries"), "an expiry cannot be erased");
  // Only the documented source change renews the invitation, with a fresh window.
  src.contact[0]!.contact_name = "Renamed alex";
  const renewed = await h.write();
  assert.deepEqual([renewed.stats[0], renewed.stats[1]], [1, 1], "a changed legacy row is new evidence");
  assert.deepEqual((await h.current()).map((r) => [r.kind, r.state]), [["offer", "open"]], "a fresh offer for the changed source");
  assert.equal((await h.own.list("alex"))?.length, 1, "with its own new window");
});

test("OFFERS_LAPSE_RESTORE a lapse seen together with a source change is recorded from the offer, so restoring that source stays with staff", async (t) => {
  const h = await fixture(t), { src } = h;
  await h.sign();
  src.contact.push(person("other"));
  src.company_contact.push(member("other"));
  await h.write();
  for (const id of ["alex", "other"]) await h.oidc(id);
  const kept = (await h.own.list("other"))![0]!;
  assert.equal(await h.accept(kept, "other"), "accepted", "a claim inside the window");
  const offer = (await h.own.list("alex"))![0]!;
  const original = { ...src.contact[0]! };
  await h.sql("UPDATE legacy_access_offers SET expires_at=clock_timestamp() - interval '1 second' WHERE state='open'");
  // The first reconciliation after the lapse already sees a different source.
  src.contact[0]!.contact_name = "Renamed alex";
  const changed = await h.write();
  assert.deepEqual([changed.stats[0], changed.stats[1]], [1, 1], "the changed source is new evidence");
  assert.deepEqual(await h.sql("SELECT offer_id::text,legacy_id FROM legacy_access_expiries"), [{ offer_id: offer.id, legacy_id: "link-alex" }],
    "the lapse is recorded from the lapsed offer, though the source changed in the same write");
  assert.deepEqual((await h.current()).map((r) => [r.legacy_id, r.kind, r.state]), [["link-alex", "offer", "open"], ["link-other", "offer", "claimed"]],
    "a fresh offer for the changed source, and the claim untouched");
  await h.replay();
  // Restoring the original source is not new evidence: it was offered and lapsed.
  Object.assign(src.contact[0]!, original);
  const restored = await h.write();
  assert.equal(restored.step.rules["access.offerExpired"], 1, "the restored source goes back to staff");
  assert.deepEqual((await h.current()).map((r) => [r.legacy_id, r.kind, r.state, r.reason]),
    [["link-alex", "review", "open", "access.offerExpired"], ["link-other", "offer", "claimed", null]], "held with staff, and the claim still untouched");
  assert.deepEqual(await h.own.list("alex"), [], "nothing to accept");
  assert.deepEqual(await h.grantCount(), one, "the claimed grant is unchanged");
  await h.replay();
});

test("OFFERS_LAPSE_GATES the database keeps a lapse whatever build reads it: no claim, no unrecorded retirement, no fresh offer, and old offers count from when they were written", async (t) => {
  const h = await fixture(t), { src } = h;
  await h.sign();
  await h.oidc("alex");
  await h.write();
  const offer = (await h.current())[0]!;
  // Offers written before 0415 count from when they were written: the migration's own backfill statement.
  const migration = readFileSync(new globalThis.URL("../../../../packages/db/migrations/0415_legacy_access_offer_expiry.sql", import.meta.url), "utf8");
  const backfill = /^UPDATE legacy_access_offers SET expires_at = created_at \+ interval '30 days' WHERE state = 'open';$/m.exec(migration)?.[0];
  assert.ok(backfill, "0415 backfills open offers from created_at");
  await h.db.pool.query("ALTER TABLE legacy_access_offers DISABLE TRIGGER legacy_offer_history_guard");
  await h.sql("UPDATE legacy_access_offers SET created_at = clock_timestamp() - interval '40 days' WHERE id=$1", offer.id);
  await h.db.pool.query("ALTER TABLE legacy_access_offers ENABLE TRIGGER legacy_offer_history_guard");
  await h.sql(backfill!);
  assert.deepEqual(await h.sql("SELECT expires_at <= clock_timestamp() AS lapsed FROM legacy_access_offers WHERE id=$1", offer.id), [{ lapsed: true }],
    "an offer written 40 days before the migration is already lapsed");
  // An older gateway that never reads expires_at still cannot claim or decline it.
  await assert.rejects(h.sql("UPDATE legacy_access_offers SET state='declined' WHERE id=$1", offer.id), /legacy access offer lapsed/, "no decline after the deadline");
  await assert.rejects(h.sql("UPDATE legacy_access_offers SET state='claimed' WHERE id=$1", offer.id), /legacy access offer lapsed/, "no claim after the deadline");
  // An older importer that never writes the ledger cannot retire it lapsed.
  const client = await h.db.pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET CONSTRAINTS legacy_offer_lapse_recorded IMMEDIATE");
    await assert.rejects(client.query("UPDATE legacy_access_offers SET state='withdrawn',withdrawn_at=now(),withdrawn_reason='changed' WHERE id=$1", [offer.id]),
      /retired lapsed without its lapse recorded/, "no retirement past the deadline without a lapse entry");
  } finally { await client.query("ROLLBACK"); client.release(); }
  // This build records it, and withdraws it as expired.
  await h.write();
  assert.deepEqual(await h.sql("SELECT withdrawn_reason FROM legacy_access_offers WHERE id=$1", offer.id), [{ withdrawn_reason: "expired" }]);
  // An older importer that never reads the ledger cannot offer the same source again.
  await assert.rejects(h.sql(`INSERT INTO legacy_access_offers (id,legacy_table,legacy_id,org_id,store_id,invocation,digest,group_digest,state,email_hmac)
    SELECT $2::uuid,legacy_table,legacy_id,org_id,store_id,invocation,digest,group_digest,'open',email_hmac FROM legacy_access_offers WHERE id=$1`, offer.id, randomUUID()),
    /legacy access offer source lapsed/, "no fresh offer for a lapsed source");
  assert.deepEqual(await h.sql(`SELECT count(*)::int AS n FROM legacy_access_offers o WHERE o.state='withdrawn' AND o.declined_by IS NULL
    AND o.withdrawn_at >= o.expires_at AND NOT EXISTS (SELECT 1 FROM legacy_access_expiries e WHERE e.offer_id=o.id)`), [{ n: 0 }], "every lapsed retirement is recorded");
  // A changed source is new evidence, and its fresh offer is allowed.
  src.contact[0]!.contact_name = "Renamed alex";
  await h.write();
  assert.deepEqual((await h.current()).map((r) => [r.kind, r.state]), [["offer", "open"]]);
});

test("OFFERS_LAPSE_DISMISSED a staff dismissal of a lapsed source stands through a reason-only change, and ends only when its source changes", async (t) => {
  const h = await fixture(t), { src } = h;
  await h.sign();
  await h.oidc("alex");
  await h.write();
  await h.sql("UPDATE legacy_access_offers SET expires_at=clock_timestamp() - interval '1 second' WHERE state='open'");
  await h.write();
  const item = (await h.current())[0]!;
  assert.deepEqual([item.kind, item.reason], ["review", "access.offerExpired"]);
  const dismissal = { id: item.id, action: "dismiss", reason: "notConfirmed" };
  const d = await h.review("staff", dismissal, false);
  assert.ok(d.kind === "preview");
  assert.equal((await h.review("staff", { ...dismissal, ...d.token }, true)).kind, "applied");
  // The policy turns staff-only: a reason-only change, so the dismissal stands.
  await h.policy("staffOnly");
  const policy = await h.write();
  assert.deepEqual([policy.stats[0], policy.stats[1]], [0, 0], "a reason-only change keeps the dismissed item");
  assert.deepEqual((await h.current()).map((r) => [r.id, r.state]), [[item.id, "dismissed"]], "dismissal kept on a reason-only change");
  await h.replay();
  await h.policy("offer");
  assert.deepEqual((await h.current()).map((r) => [r.id, r.state]), [[item.id, "dismissed"]]);
  assert.deepEqual((await h.write()).stats.slice(0, 2), [0, 0], "and back again");
  // Its own source changes: re-derived, and the dismissal stays in history.
  src.contact[0]!.contact_name = "Renamed alex";
  await h.write();
  const now = (await h.current())[0]!;
  assert.deepEqual([now.kind, now.state], ["offer", "open"], "a changed source is re-derived");
  assert.equal((await h.staff.list("staff", item.id))!.find((r) => r.id === item.id)?.staffReason, "notConfirmed", "the dismissal stays in history");
});

test("OFFERS_IDENTITY OIDC only, one explicit accept and one coupled audit", async (t) => {
  const h = await fixture(t);
  await h.sign();
  await h.write();
  const { id } = (await h.current())[0]!;
  await h.oidc("alex","legacy_import");
  assert.deepEqual(await h.own.list("alex"), [], "legacy verification hidden");
  assert.equal(await h.own.respond("alex",id,"accept","0".repeat(64)), "notFound", "legacy verification cannot claim");
  await h.oidc("alex","oidc",false);
  assert.deepEqual(await h.own.list("alex"), [], "negative oidc hidden");
  await h.oidc("other");
  assert.deepEqual(await h.own.list("other"), [], "wrong address hidden");
  await h.oidc("alex");
  const offer = (await h.own.list("alex"))![0]!;
  assert.equal(await h.accept(offer,"other"), "notFound", "different account");
  assert.equal(await h.accept({ ...offer, id: randomUUID() }), "notFound");
  await h.sql("UPDATE principals SET email='changed@example.invalid' WHERE id='alex'");
  assert.equal(await h.accept(offer), "notFound", "changed address invalidates preview");
  await h.sql("UPDATE principals SET email=' ALEX@EXAMPLE.invalid ' WHERE id='alex'");
  await h.oidc("alex");
  assert.equal((await h.own.list("alex"))?.[0]?.id, id, "current email uses the canonical key");
  const bad = h.offers(randomBytes(32));
  assert.equal(await bad.list("alex"), null, "wrong key hidden");
  assert.equal(await bad.respond("alex",id,"accept",offer.version), "unavailable", "wrong key refused");
  assert.deepEqual(h.logs, ["access.digestKeyMismatch","access.digestKeyMismatch"]);
  for (const status of ["started","refused_rows","incomplete"]) {
    await h.sql("UPDATE legacy_import_last_write SET status=$1",status);
    assert.equal(await h.accept(offer), "access.importNotAccepted", "pending run blocks claim");
    assert.deepEqual(await h.staff.act("admin",h.request(id)), { kind: "refused", reason: "access.importNotAccepted" }, "pending run blocks staff");
  }
  // 0417: an importer that never reconciles legacy access (an older build) still stamps its own write ok. That write
  // is not the one that reconciled access, so offers stay hidden, claims and staff refused.
  await h.sql("UPDATE legacy_import_last_write SET invocation=$1, status='ok'", randomUUID());
  assert.equal(await h.own.list("alex"), null, "a write that skipped access hides offers");
  assert.equal(await h.accept(offer), "access.importNotAccepted", "a write that skipped access blocks claim");
  assert.deepEqual(await h.staff.act("admin",h.request(id)), { kind: "refused", reason: "access.importNotAccepted" }, "a write that skipped access blocks staff");
  await h.write();
  // A write stamped ok and reconciled, but interrupted before its activation (after the ok, before the receipt):
  // access stays off until that same invocation is activated, and only while it is the latest ok write.
  const [{ invocation: latest }] = await h.sql("SELECT invocation::text AS invocation FROM legacy_import_last_write") as [{ invocation: string }];
  await h.sql("UPDATE legacy_access_handoff SET activated_invocation=NULL, activated_at=NULL");
  assert.equal(await h.accept(offer), "access.importNotAccepted", "an ok write not yet activated blocks claim");
  assert.equal(await activateLegacyAccess(h.db.pool, randomUUID()), false, "another invocation cannot activate it");
  await h.sql("UPDATE legacy_import_last_write SET status='incomplete'");
  assert.equal(await activateLegacyAccess(h.db.pool, latest), false, "an incomplete write cannot be activated");
  await h.sql("UPDATE legacy_import_last_write SET status='ok'");
  assert.equal(await activateLegacyAccess(h.db.pool, latest), true, "the latest ok, reconciled write is activated");
  assert.equal(await activateLegacyAccess(h.db.pool, latest), true, "activating it again changes nothing");
  // Reconciled from the durable row by `m4 accessstatus`, never by replaying the write. An activation that committed
  // but whose receipt still says pending: the row is kept as it is and the receipt is rewritten.
  const receiptName = `${latest}.write.receipt.json`;
  const handoff = async () => (await h.sql("SELECT activated_invocation::text AS a, activated_at FROM legacy_access_handoff"))[0];
  const committed = await handoff();
  h.setReceipt(receiptName, (r) => { r.access = "pending"; });
  const written = (await h.sql("SELECT invocation::text AS invocation, status FROM legacy_import_last_write"))[0];
  const status = await h.once("accessstatus", { M4_ACCESS_WRITE: latest });
  assert.deepEqual([status.exit, status.receipt.access, status.receipt.accessWrite], [0, "activated", latest], "accessstatus reads the committed activation");
  assert.deepEqual(await handoff(), committed, "the committed activation is kept as it is");
  assert.equal(JSON.parse(h.receipts().find((r) => r.name === receiptName)!.text).access, "activated", "and the write receipt says so");
  // An activation that never committed (the write failed with access unknown): accessstatus finishes it.
  await h.sql("UPDATE legacy_access_handoff SET activated_invocation=NULL, activated_at=NULL");
  h.setReceipt(receiptName, (r) => { r.access = "unknown"; r.code = "m4.accessActivation"; });
  assert.equal((await h.once("accessstatus", { M4_ACCESS_WRITE: latest })).exit, 0);
  assert.equal((await handoff())?.a, latest, "accessstatus activates the reconciled write");
  assert.deepEqual((await h.sql("SELECT invocation::text AS invocation, status FROM legacy_import_last_write"))[0], written, "no write was replayed");
  const settled = JSON.parse(h.receipts().find((r) => r.name === receiptName)!.text);
  assert.deepEqual([settled.access, settled.code], ["activated", undefined], "activated, with the settled code dropped");
  // A write that is no longer the latest can never be activated: accessstatus says superseded and changes nothing.
  const older = randomUUID();
  assert.equal((await h.once("accessstatus", { M4_ACCESS_WRITE: older })).receipt.access, "superseded", "another write is superseded");
  assert.equal((await handoff())?.a, latest, "and the active write is unchanged");
  assert.deepEqual(await h.grantCount(), none, "no automatic grant");
  // A failure after the grant and both audit inserts must roll all three back.
  await h.sql(`CREATE FUNCTION reject_fixture_claim() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'fixture claim failed'; END; $$;
    CREATE TRIGGER reject_fixture_claim BEFORE UPDATE ON legacy_access_offers
    FOR EACH ROW EXECUTE FUNCTION reject_fixture_claim()`);
  await assert.rejects(h.accept(offer), /fixture claim failed/, "claim cannot skip final transition");
  assert.deepEqual(await h.grantCount(), none, "failed claim rolls back grant and audit");
  assert.equal((await h.current())[0]?.state, "open");
  await h.sql("DROP TRIGGER reject_fixture_claim ON legacy_access_offers");
  assert.equal(await h.accept(offer), "accepted", "explicit claim succeeds");
  assert.equal(await h.accept(offer), "alreadyAccepted", "duplicate claim");
  assert.deepEqual(await h.grantCount(), one, "one grant with both audit rows");
  const event = (await h.actions())[0]!;
  assert.equal(event.reason, "legacy access, imported (" + id + ")", "event correlation");
  assert.deepEqual((await h.sql("SELECT actor_principal_ref,request_ref FROM authorization_mutation_audit")),
    [{ actor_principal_ref: principalAuditRef("alex"), request_ref: requestAuditRef(id) }], "audit correlation");
  await h.replay();
});

test("OFFERS_SIGNOFF closed until all references exist, including a current D3", async (t) => {
  const h = await fixture(t);
  await h.oidc("alex");
  let w = await h.write();
  assert.equal(w.receipt.accessPolicy, "staffOnly", "absent D2");
  const item = (await h.current())[0]!;
  assert.equal(item.reason, "access.staffOnlyPolicy", "undecided means staff review");
  assert.equal(await h.own.respond("alex",item.id,"accept","0".repeat(64)), "notFound", "review not an offer");
  await h.replay(); await h.replay();
  const blocked = { kind: "refused", reason: "access.notSignedOff" };
  assert.deepEqual(await h.staff.act("staff",h.request(item.id)), blocked, "missing approvals");
  await h.decide("D1","recruiter/self");
  await assert.rejects(authorizeDecision(h.db.pool, h.recorders[1], "D3", "recruiter/self", undefined, "1"), /noClaim/, "no sign-off without a claim decision");
  assert.deepEqual(await h.staff.act("staff",h.request(item.id)), blocked, "absent claim decision blocks staff");
  await h.decide("D2","offer");
  assert.deepEqual(await h.staff.act("staff",h.request(item.id)), blocked, "a claim decision without its sign-off blocks staff");
  await h.decide("D3","recruiter/self");
  w = await h.write();
  assert.deepEqual(w.stats, [1,1,0], "policy switch replaces open review");
  const f = (await h.own.list("alex"))![0]!;
  await h.decide("D1","org-owner/subtree");
  assert.equal(await h.accept(f), "access.notSignedOff", "old signoff invalid");
  assert.deepEqual(await h.staff.act("admin",h.request(f.id)), blocked, "old signoff blocks assignment");
  await h.decide("D1","recruiter/self");
  assert.equal(await h.accept(f), "access.notSignedOff", "changing back still requires new signoff");
  await h.decide("D3","recruiter/self");
  assert.equal(await h.accept(f), "notFound", "old terms invalid");
  await h.decide("D2","staffOnly");
  assert.equal(await h.accept(f), "access.notSignedOff", "a claim policy recorded after the sign-off voids it");
  await h.decide("D3","recruiter/self");
  assert.equal(await h.accept(f), "access.notSignedOff", "disabled policy");
  assert.deepEqual((await h.write()).stats, [1,1,0], "policy switch replaces open offer");
  const history = (await h.staff.list("admin",item.id))!;
  assert.deepEqual(history.map((r) => r.withdrawnReason), ["policy","policy",null], "policy history");
  const form = { ...h.request(history[2]!.id) };
  const preview = await h.review("staff",form,false);
  assert.ok(preview.kind === "preview");
  assert.equal((await h.review("staff",{...form,...preview.token},true)).kind, "applied", "staffOnly explicit assignment");
  await h.policy("offer");
  await h.replay();
  assert.deepEqual(await h.grantCount(), one, "policy does not touch granted item");
});

test("OFFERS_ASSIGN unverified person stays with staff, confirmed evidence and grant survive refresh", async (t) => {
  const h = await fixture(t);
  h.src.contact[0]!.contact_email_verification = 0;
  await h.sign();
  await h.oidc("alex");
  await h.write();
  const item = (await h.current())[0]!;
  assert.equal(item.reason, "access.unverified", "unverified to staff");
  assert.deepEqual(await h.own.list("alex"), [], "no claimant review results");
  assert.equal(await h.own.respond("alex",item.id,"accept","0".repeat(64)), "notFound");
  const form = { ...h.request(item.id) };
  assert.equal(await h.staff.list("other"), null, "staff only queue");
  assert.deepEqual(await h.staff.act("other",form), {kind:"refused",reason:"not_allowed"}, "staff only assignment");
  assert.deepEqual(await h.staff.act("staff",h.request(item.id,"staff")), {kind:"refused",reason:"self_change"}, "no self assignment");
  const preview = await h.review("staff",form,false);
  assert.ok(preview.kind === "preview");
  const body = { ...form, ...preview.token };
  assert.deepEqual(await h.review("staff",{ ...body, target: "other" },true), { kind:"refused", reason:"token_invalid" }, "bound target");
  await h.sql("UPDATE grants SET scope='self' WHERE principal_id='staff'");
  assert.deepEqual(await h.review("staff",body,true), {kind:"refused",reason:"not_allowed"}, "permission rechecked");
  await h.sql("UPDATE grants SET scope='subtree' WHERE principal_id='staff'");
  await h.sql("UPDATE principals SET email='updated@example.invalid' WHERE id='alex'");
  assert.deepEqual(await h.review("staff",body,true), {kind:"refused",reason:"state_changed"}, "changed target needs another preview");
  const fresh = await h.review("staff",form,false);
  assert.ok(fresh.kind === "preview");
  Object.assign(body, fresh.token);
  assert.deepEqual(await h.grantCount(), none, "preview is read only");
  assert.equal((await h.review("staff",body,true)).kind, "applied", "confirmed staff assignment");
  assert.deepEqual(await h.review("staff",body,true), {kind:"refused",reason:"token_already_used"}, "single use");
  assert.deepEqual(await h.grantCount(), one);
  assert.deepEqual(await h.sql("SELECT state,assigned_by,assigned_to,evidence,assignment_reason FROM legacy_access_review"),
    [{state:"assigned",assigned_by:"staff",assigned_to:"alex",evidence:form.evidence,assignment_reason:form.reason}], "assigned with evidence");
  const event = (await h.actions())[0]!;
  assert.deepEqual([event.actor_principal_id,event.target_principal_id,event.role,event.scope], ["staff","alex","recruiter","self"], "staff audit");
  assert.ok(event.reason.includes(form.evidence) && event.reason.includes(item.id));
  await h.replay(); await h.replay();
  h.src.contact[0]!.contact_email_verification = 1;
  const held = await h.write(3);
  assert.equal(held.receipt.stale?.legacy_access, 1, "assignment held");
  assert.deepEqual((held.report() as unknown as { stale: { legacy_access: string[] } }).stale.legacy_access, ["link-alex"]);
  assert.equal((await h.current())[0]?.id, item.id, "held leaves the record");
  assert.deepEqual(await h.grantCount(), one);
  await h.replay(3);
  // Held access with a conflict in another step: refused rows win, so neither dispose nor promote accepts the write.
  h.src.company[1] = { ...h.src.company[1]!, company_name: "Renamed Company 72" };
  const refused = await h.write(3);
  assert.deepEqual([refused.receipt.status, refused.receipt.stale?.legacy_access], ["refused_rows", 1], "a conflict with held access ends refused_rows");
  assert.deepEqual(refused.report().steps.find((s) => s.step === "company")!.write!.conflicts, ["72"], "the renamed company is held");
  const input = path.join(mkdtempSync(path.join(tmpdir(), "offers-dispose-")), "disposition.json");
  writeFileSync(input, JSON.stringify({ entries: [{ mode: "write", bucket: "stale", step: "legacy_access", legacyId: "link-alex",
    kind: null, decision: "exclude", reason: "deleted_in_legacy" }] }));
  const plan = refused.plan.receipt.plan!;
  const disposed = await h.once("dispose", { M4_DISPOSE_WRITE: refused.receipt.invocation!, M4_EXPECTED_PLAN: plan, M4_DISPOSE_INPUT: input, M4_DISPOSE_OPERATOR: "staff" });
  assert.deepEqual([disposed.exit, disposed.receipt.code], [2, "dispositionWrite"], "dispose refuses a refused_rows write");
  const promoted = await h.once("promote", { M4_ACCEPTED_WRITE: refused.receipt.invocation!, M4_EXPECTED_PLAN: plan });
  assert.deepEqual([promoted.exit, promoted.receipt.code], [2, "acceptedWrite"], "promote refuses it too");
  assert.equal((await h.current())[0]?.id, item.id, "the refused write leaves the record");
  assert.deepEqual(await h.grantCount(), one);
});

test("OFFERS_AUTHORITY grant catalogue, different address, dismissal and grant preservation", async (t) => {
  const h = await fixture(t);
  await h.sign("offer","org-owner/subtree");
  h.src.contact.push(person("unknown",undefined,0));
  h.src.company_contact.push(member("unknown"));
  await h.write();
  const [offer, item] = await h.current();
  assert.deepEqual(await h.staff.act("staff",h.request(offer!.id,"other")), {kind:"refused",reason:"not_allowed"}, "plain staff cannot assign subtree");
  const form = { ...h.request(offer!.id,"other") };
  const p = await h.review("admin",form,false);
  assert.ok(p.kind === "preview");
  assert.equal((await h.review("admin",{...form,...p.token},true)).kind, "applied", "admin assigns open offer");
  assert.deepEqual(await h.sql("SELECT role,scope FROM grants WHERE principal_id='other'"), [{role:"org-owner",scope:"subtree"}]);
  const dismissal = { id:item!.id,action:"dismiss",reason:"notConfirmed" };
  const d = await h.review("staff",dismissal,false);
  assert.ok(d.kind === "preview");
  assert.equal((await h.review("staff",{...dismissal,...d.token},true)).kind, "applied");
  assert.equal((await h.current())[1]?.state, "dismissed", "dismissal retained");
  await h.replay();
  assert.deepEqual(await h.grantCount(), one, "dismissal does not grant");
  h.src.contact[1]!.contact_email_verification = 1;
  await h.write();
  assert.equal((await h.current())[1]?.kind, "offer", "changed dismissal rederived");
  assert.equal((await h.staff.list("staff",item!.id))![0]?.staffReason, "notConfirmed");
});

test("OFFERS_ROUNDTRIP re-derive without patching, under each policy, preserve decline", async (t) => {
  const h = await fixture(t);
  const alex = h.src.contact[0]!;
  alex.contact_email_verification = 0;
  await h.sign();
  await h.oidc("alex");
  await h.write();
  const a = (await h.current())[0]!;
  alex.contact_email_verification = 1;
  assert.deepEqual((await h.write()).stats,[1,1,0],"verification replaces review");
  const b = (await h.own.list("alex"))![0]!;
  assert.equal((await h.staff.list("staff", a.id))![0]?.replacedBy, b.id, "first replacement link");
  await h.replay();
  alex.contact_email_verification = 0;
  assert.deepEqual((await h.write()).stats,[1,1,0],"lost verification replaces offer");
  const c = (await h.current())[0]!;
  assert.deepEqual((await h.staff.list("staff",a.id))!.map((r) => [r.id,r.kind,r.state,r.withdrawnReason,r.replacedBy]),
    [[a.id,"review","withdrawn","changed",b.id],[b.id,"offer","withdrawn","changed",c.id],[c.id,"review","open",null,null]], "round trip history");
  assert.equal(await h.accept(b), "notFound", "withdrawn cannot claim");
  assert.deepEqual(await h.staff.act("staff",h.request(a.id)), {kind:"refused",reason:"notFound"});
  assert.equal((await h.staff.act("staff",h.request(c.id))).kind, "preview");
  await h.replay();
  await h.policy("staffOnly");
  await h.replay();
  alex.contact_email_verification = 1;
  assert.deepEqual((await h.write()).stats,[1,1,0],"verification under staff policy");
  assert.equal((await h.current())[0]?.reason, "access.staffOnlyPolicy", "staffOnly never offers");
  await h.replay();
  alex.contact_email = "new@example.invalid";
  assert.deepEqual((await h.write()).stats,[1,1,0],"new address replaces staff item");
  alex.contact_email_verification = 0;
  assert.equal((await h.write()).step.rules["access.unverified"],1);
  await h.replay();
  await h.policy("offer");
  Object.assign(alex,person("alex"));
  await h.write();
  const f = (await h.own.list("alex"))![0]!;
  assert.equal(await h.own.respond("alex",f.id,"decline",f.version), "declined", "explicit decline");
  assert.deepEqual(await h.own.list("alex"), [], "decline hidden");
  assert.equal(await h.accept(f), "notFound", "decline final");
  await h.replay(); await h.replay();
  alex.contact_email = "fresh@example.invalid";
  await h.write();
  const changed = (await h.sql("SELECT state,declined_by,withdrawn_reason,replaced_by FROM legacy_access_offers WHERE id=$1",f.id))[0]!;
  assert.deepEqual(changed, {state:"withdrawn",declined_by:"alex",withdrawn_reason:"changed",replaced_by:(await h.current())[0]!.id}, "decline stays in history");
});

test("OFFERS_GROUPS pair collapse before grouping, duplicates join, move and split", async (t) => {
  const h = await fixture(t), { src } = h;
  await h.sign();
  src.store[0]!.store_manager_uuid = "pointer";
  src.contact.push(person("pointer","store@example.invalid"));
  src.store_manager.push(manager("store"));
  const first = await h.write();
  assert.deepEqual(first.step.rules, {"access.offered":2,"access.storeDuplicate":1}, "store pair collapses");
  assert.deepEqual((await h.current()).map((r) => r.legacy_table), ["company_contact","store_manager"], "manager retained");
  src.contact.push(person("second","store@example.invalid"));
  src.company_contact.push(member("second",72));
  const joined = await h.write();
  assert.deepEqual(joined.stats,[2,1,1],"join group changes peers");
  assert.equal(joined.step.rules["access.emailDuplicate"],2,"two retained duplicates");
  assert.equal((await h.sql("SELECT withdrawn_reason FROM legacy_access_offers WHERE state='withdrawn'"))[0]?.withdrawn_reason,"group","group cause");
  await h.replay();
  src.contact.push(person("third","store@example.invalid"));
  src.company_contact.push(member("third",72));
  assert.deepEqual((await h.write()).stats,[3,2,1],"membership changes even with identical reason");
  src.company_contact.pop();
  assert.deepEqual((await h.write()).stats,[2,3,1],"three back to two");
  src.company_contact[1]!.company_id = 71;
  assert.deepEqual((await h.write()).stats,[2,2,1],"move repairs both groups");
  await h.replay();
  src.company_contact.pop();
  src.store_manager.pop();
  const split = await h.write();
  assert.deepEqual(split.stats,[1,2,1],"pointer becomes independent");
  assert.deepEqual((await h.current()).map((r) => r.legacy_table), ["company_contact","store"]);
  await h.replay();
  src.store_manager.push(manager("store"));
  await h.write();
  assert.equal((await h.sql("SELECT withdrawn_reason FROM legacy_access_review WHERE legacy_table='store' AND state='withdrawn' ORDER BY created_at DESC"))[0]?.withdrawn_reason,"group","pointer collapses again");
  src.store_manager[0]!.email = "another@example.invalid";
  assert.deepEqual((await h.write()).stats,[2,1,1],"manager changed, pointer returns");
  await h.replay();
  await h.policy("staffOnly");
  await h.write();
  src.company_contact.push(member("second",72));
  await h.write();
  src.company_contact.pop();
  assert.deepEqual((await h.write()).stats,[1,2,2],"staff group split");
  const staffRows = await h.current();
  assert.ok(staffRows.some((r) => r.legacy_table === "store"), "the pointer is current");
  assert.ok(staffRows.every((r) => r.reason === (r.legacy_table === "store" ? "access.pointerOnly" : "access.staffOnlyPolicy")),
    "staffOnly items, and the pointer keeps its own reason under every policy");
});

test("OFFERS_RESTORE revoked source linked once on restore, unnormalisable addresses stay private", async (t) => {
  const h = await fixture(t), { src } = h;
  src.contact.push(person("long","a".repeat(255)+"@example.invalid"),person("unicode","ü@example.invalid"));
  src.company_contact.push(member("long"),member("unicode"));
  await h.sign();
  assert.equal((await h.write()).step.rules["access.unnormalisable"],2,"unnormalisable reviewed");
  const d = (await h.current())[0]!;
  src.company_contact[0]!.allow_access = 0;
  assert.deepEqual((await h.write()).stats,[0,1,2],"turned off revokes");
  assert.deepEqual(await h.sql("SELECT state,withdrawn_reason,replaced_by FROM legacy_access_offers"),
    [{state:"withdrawn",withdrawn_reason:"revoked",replaced_by:null}], "no replacement while revoked");
  await h.replay();
  src.company_contact[0]!.allow_access = 1;
  // The independently imported contact is now stale. The access ledger must
  // still restore the offer, which remains unusable until a clean write.
  const w = await h.write(3);
  assert.equal(w.receipt.stale?.company_contact,1,"contact hold independent");
  const e = (await h.current())[0]!;
  assert.notEqual(d.id,e.id);
  assert.equal((await h.staff.list("staff",d.id))![0]?.replacedBy,e.id,"restore fills missing link");
  await h.replay(3);
  await h.policy("staffOnly");
  assert.equal((await h.write(3)).step.rules["access.unnormalisable"],2);
});

test("OFFERS_HELD changed sources and peers never move or revoke the grant", async (t) => {
  const h = await fixture(t);
  await h.sign();
  await h.write();
  await h.oidc("alex");
  const f = (await h.own.list("alex"))![0]!;
  assert.equal(await h.accept(f), "accepted");
  const original = await h.current();
  const before = await snapshot(h.db.pool);
  for (const change of [
    () => { h.src.contact[0]!.contact_email_verification = null; },
    () => { h.src.contact[0]!.contact_email = "different@example.invalid"; },
    () => { h.src.company_contact[0]!.company_id = 72; },
    () => { h.src.company_contact[0]!.allow_access = null; },
    () => { h.src.contact[0]!.deleted = 1; },
    () => { h.src.company_contact.pop(); },
  ]) {
    Object.assign(h.src,source());
    change();
    const held = await h.write(3);
    assert.deepEqual([held.receipt.status,held.receipt.stale?.legacy_access],["incomplete",1],"changed claim holds");
    assert.deepEqual(await h.current(),original);
    assert.deepEqual(changedTables(before,await snapshot(h.db.pool)),{},"all held rows untouched");
    await h.replay(3);
  }
  Object.assign(h.src,source());
  h.src.contact.push(person("twin","alex@example.invalid"));
  h.src.company_contact.push(member("twin"));
  assert.equal((await h.write(3)).receipt.stale?.legacy_access,1,"held changed duplicate group");
  assert.deepEqual((await h.current())[0],original[0]);
  await h.replay(3);
  Object.assign(h.src,source());
  h.src.company_contact[0]!.allow_access = 0;
  assert.equal((await h.write(3)).receipt.status,"incomplete","held when link is off");
  assert.deepEqual(await h.grantCount(),one,"hold never revokes");
  await h.replay(3);
});

test("OFFERS_SERIAL concurrent claimants, double submit and existing wider grants", async (t) => {
  const h = await fixture(t);
  await h.sign();
  h.src.company_contact.push({ ...member("alex",72), company_contact_uuid:"second-link" });
  await h.write();
  await h.sql("UPDATE principals SET email='alex@example.invalid' WHERE id='other'");
  await h.oidc("alex"); await h.oidc("other");
  const [a,b] = (await h.own.list("alex"))!;
  const other = (await h.own.list("other"))![0]!;
  const concurrent = await Promise.all([h.accept(a!),h.accept(other,"other"),h.accept(a!)]);
  assert.equal(concurrent.filter((r) => r === "accepted").length,1,"at most one claimant wins");
  assert.deepEqual(await h.grantCount(),one,"one grant event in race");
  const child = (await h.current()).find((r) => r.id === b!.id)!;
  await h.sql("INSERT INTO grants (principal_id,org_id,role,scope) VALUES ('alex',$1,'recruiter','subtree')",child.org);
  const doubled = await Promise.all([h.accept(b!),h.accept(b!)]);
  assert.deepEqual(doubled.sort(),["accepted","alreadyAccepted"],"duplicate accept is idempotent");
  assert.equal((await h.sql("SELECT scope FROM grants WHERE org_id=$1",child.org))[0]?.scope,"subtree","wider grant not narrowed");
  assert.equal((await h.actions()).length,1,"no spurious event for already held access");

  // Direct self and inherited subtree overlap. Accept must not make the
  // inherited access permanent by widening the direct grant.
  await h.sign("offer", "org-owner/subtree");
  h.src.contact.push(person("pointer"));
  h.src.company_contact.push(member("pointer", 72));
  await h.write();
  await h.oidc("pointer");
  const parent = (await h.current()).find((r) => r.id === a!.id)!;
  const existing = await h.sql(`INSERT INTO grants (principal_id,org_id,role,scope)
    VALUES ('pointer',$1,'org-owner','subtree'),('pointer',$2,'org-owner','self') RETURNING id,org_id,scope`, parent.org, child.org);
  const [covered] = (await h.own.list("pointer"))!;
  assert.equal(await h.accept(covered!, "pointer"), "accepted");
  assert.deepEqual(await h.sql("SELECT id,org_id,scope FROM grants WHERE principal_id='pointer' ORDER BY scope DESC"),
    existing.sort((x,y) => y.scope.localeCompare(x.scope)), "inherited grant leaves direct scope alone");
  assert.equal((await h.sql("SELECT grant_ref FROM legacy_access_offers WHERE id=$1", covered!.id))[0]?.grant_ref,
    existing.find((g) => g.org_id === parent.org)!.id, "reference the grant providing subtree access");
  assert.equal((await h.actions()).length, 1, "no new grant event for inherited access");
});

test("OFFERS_LOCKS concurrent pointer integrity, pause, store removal and company deletion", async (t) => {
  const h = await fixture(t);
  h.src.store_manager.push(manager("store"));
  await h.sign(); await h.write(); await h.oidc("alex"); await h.oidc("store");
  const f = (await h.own.list("alex"))![0]!;
  const m = (await h.own.list("store"))![0]!;
  const two = await Promise.allSettled([1,2].map(async () => {
    // Neither a second current row nor an opposite-kind orphan may commit.
    await h.sql(`INSERT INTO legacy_access_review
      (id,legacy_table,legacy_id,org_id,invocation,digest,state,reason,contact_display)
      SELECT $1,legacy_table,legacy_id,org_id,invocation,digest,'open','access.staffOnlyPolicy','Synthetic'
      FROM legacy_access_offers WHERE id=$2`, randomUUID().replace(/^(.{14})./,"$18"), f.id);
  }));
  assert.deepEqual(two.map((r) => r.status === "rejected" && r.reason.code),["23503","23503"],"no orphan commits");
  await assert.rejects(h.sql("DELETE FROM legacy_access_current WHERE record_id=$1",f.id), { code:"23503" });
  const pause = new PostgresAccessPausesStore({pool:h.db.pool});
  let start!: () => void, finish!: () => void;
  const locked = new Promise<void>((r) => { start=r; }), release = new Promise<void>((r) => { finish=r; });
  const pausing = pause.apply({callerId:"admin", request:{targetPrincipalId:"alex",action:"pause",reason:"Test pause"},
    decide:() => ({kind:"apply"}), within:async () => { start(); await release; return undefined; }});
  await Promise.race([locked,pausing.then(() => assert.fail("pause did not reach barrier"))]);
  const accepting = h.accept(f);
  finish();
  assert.equal((await pausing).kind,"paused");
  assert.equal(await accepting,"notFound","paused recipient refused");
  assert.deepEqual(await h.staff.act("staff",h.request(f.id)),{kind:"refused",reason:"paused"});
  const c = await h.db.pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("UPDATE organization_stores SET status='deleted',deleted_at=now() WHERE id=(SELECT store_id FROM legacy_access_offers WHERE id=$1)",[m.id]);
    const race = h.accept(m,"store");
    await c.query("COMMIT");
    assert.equal(await race,"notFound","removed store refused");
  } finally { c.release(true); }
  await pause.apply({callerId:"admin",request:{targetPrincipalId:"alex",action:"resume",reason:"Test resume"},decide:() => ({kind:"apply"})});
  await h.sql("INSERT INTO organization_deletions (org_id,receipt_ref) SELECT org_id,'gone' FROM legacy_access_offers WHERE id=$1",f.id);
  assert.equal(await h.accept(f),"notFound","deleted organization refused");
  assert.equal((await h.actions()).length,0,"inactive targets have no grant");
  const removed = await h.write();
  assert.equal(removed.step.rules["access.noCompany"],1,"target deletion drops company");
  assert.equal(removed.step.rules["access.noStore"],1,"target deletion drops store");
});

test("OFFERS_RESTART kill inside access step, replay then race a withdrawal", async (t) => {
  const h = await fixture(t);
  await h.sign(); await h.oidc("alex");
  h.src.store_manager.push(manager("store"));
  const lock = await h.db.pool.connect();
  try {
    // A private trigger pauses before the second current pointer. Terminate
    // only the writer waiting on our barrier inside this isolated database.
    await h.sql(`CREATE FUNCTION wait_second() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.legacy_table='store_manager' THEN PERFORM pg_advisory_xact_lock(89271); END IF; RETURN NEW; END; $$`);
    await h.sql("CREATE TRIGGER hold_second BEFORE INSERT ON legacy_access_current FOR EACH ROW EXECUTE FUNCTION wait_second()");
    await lock.query("SELECT pg_advisory_lock(89271)");
    const pending = h.write(1);
    const deadline = Date.now()+15000;
    let killed = false;
    while (Date.now()<deadline && !killed) {
      const result = await lock.query(`SELECT pg_terminate_backend(pid) AS killed FROM pg_stat_activity
        WHERE datname=current_database() AND pg_backend_pid()=ANY(pg_blocking_pids(pid))
        AND query LIKE 'INSERT INTO legacy_access_current%'`);
      killed = result.rows[0]?.killed === true;
      if (!killed) await new Promise((r) => setTimeout(r,15));
    }
    await lock.query("SELECT pg_advisory_unlock(89271)");
    const failure = await pending;
    assert.equal(killed,true,"interrupted in access");
    assert.equal(failure.receipt.unconfirmed?.[0],"legacy_access");
    assert.deepEqual(await h.current(),[],"interruption rolls back all pointers");
    assert.deepEqual(await h.sql("SELECT id FROM legacy_access_offers"),[]);
    await h.sql("DROP TRIGGER hold_second ON legacy_access_current");
    const retry = await h.write();
    assert.deepEqual(retry.stats,[2,0,0],"recovered clean baseline");
    await h.replay();
    const offer = (await h.own.list("alex"))![0]!;
    h.src.company_contact = [];
    await lock.query("BEGIN");
    await lock.query("SELECT record_id FROM legacy_access_current WHERE record_id=$1 FOR UPDATE",[offer.id]);
    const blocker = (await lock.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    const removing = h.write();
    let blocked = false;
    const end = Date.now()+15000;
    while (!blocked && Date.now()<end) {
      blocked = (await h.sql("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))", blocker)).length > 0;
      if (!blocked) await new Promise((r) => setTimeout(r,15));
    }
    const claiming = h.accept(offer);
    await lock.query("COMMIT");
    const [gone, answer] = await Promise.all([removing,claiming]);
    assert.equal(blocked,true);
    assert.deepEqual([gone.stats,answer],[[0,1,1],"notFound"],"withdrawal wins race");
    assert.deepEqual(await h.grantCount(),none);
  } finally { lock.release(true); }
});

test("OFFERS_SIGNOFF_RACE a sign-off waits for an uncommitted member decision and then names the replaced one only to be refused; a sign-in that ages past five minutes while waiting is asked to sign in again", async (t) => {
  const h = await fixture(t), { db, sql, recorders: [a, b] } = h;
  const operator = ROOT;
  const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
  const latestD2 = async () => (await sql("SELECT max(revision)::text AS r FROM legacy_access_decisions WHERE decision='D2'"))[0]!.r as string;
  const latestD1 = async () => (await sql("SELECT max(revision)::text AS r FROM legacy_access_decisions WHERE decision='D1'"))[0]!.r as string;
  // The decision row an authorization allows, as a session past the CLI would write it.
  const rowFor = async (token: string) => (await sql(`SELECT id::text AS id, principal_id, decision, value, desk_url, linear_id, member_revision::text AS member_revision,
    claim_revision::text AS claim_revision FROM legacy_access_decision_authorizations WHERE token_hash=encode(sha256($1::bytea),'hex')`, token))[0]!;
  const insert = `INSERT INTO legacy_access_decisions (decision,value,desk_url,linear_id,member_revision,recorded_by,authorization_id,claim_revision) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`;
  const args = (r: Record<string, unknown>) => [r.decision, r.value, r.desk_url, r.linear_id, r.member_revision, r.principal_id, r.id, r.claim_revision];
  assert.equal((await h.once("accessdecision", decisionEnv("D1", "recruiter/self", await authorizeDecision(db.pool, a, "D1", "recruiter/self")))).exit, 0);
  assert.equal((await h.once("accessdecision", decisionEnv("D2", "offer", await authorizeDecision(db.pool, a, "D2", "offer")))).exit, 0);
  const signoff = await rowFor(await authorizeDecision(db.pool, b, "D3", "recruiter/self", await latestD1()));
  // A second D1, inserted and not yet committed, then B's sign-off of the first written straight to the table.
  const next = await rowFor(await authorizeDecision(db.pool, a, "D1", "recruiter/self"));
  const member = await db.pool.connect();
  let racing: Promise<string> | undefined;
  try {
    await member.query("BEGIN");
    await member.query(insert, args(next));
    racing = db.pool.query(insert, args(signoff)).then(() => "recorded", (e: Error) => e.message);
    let waiting = false;
    for (let i = 0; i < 50 && !waiting; i++) {
      await sleep(50);
      waiting = (await sql(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'
        AND query LIKE 'INSERT INTO legacy_access_decisions%'`))[0]!.n === 1;
    }
    assert.ok(waiting, "the sign-off waits for the uncommitted member decision");
    await member.query("COMMIT");
  } finally { member.release(); }
  assert.match(await racing!, /must name the latest member decision/, "and is then refused: it names a replaced member decision");
  assert.deepEqual((await sql("SELECT decision FROM legacy_access_decisions ORDER BY revision")).map((r) => r.decision), ["D1", "D2", "D1"], "no sign-off is recorded");

  // A sign-in fresh when the issue starts but past five minutes once the lock is free: reauthStale, never a CHECK error.
  const before = (await sql("SELECT count(*)::int AS n FROM legacy_access_decision_authorizations"))[0]!.n;
  const holder = await db.pool.connect();
  let issuing: Promise<unknown> | undefined;
  try {
    await holder.query("BEGIN");
    await holder.query("LOCK TABLE legacy_access_decisions IN SHARE ROW EXCLUSIVE MODE");
    issuing = issueDecisionAuthorization(db.pool, { principalId: b, authTime: Math.floor(Date.now() / 1000) - 298, operatorOrgId: operator,
      decision: "D3", value: "recruiter/self", memberRevision: await latestD1(), claimRevision: await latestD2(), deskUrl: DESK_URL, linearId: LINEAR_ID }).catch((e: Error) => ({ thrown: e.message }));
    await sleep(3500);
    await holder.query("COMMIT");
  } finally { holder.release(); }
  assert.deepEqual(await issuing, { kind: "refused", code: "reauthStale" }, "a sign-in that aged out while waiting is asked to sign in again");
  assert.equal((await sql("SELECT count(*)::int AS n FROM legacy_access_decision_authorizations"))[0]!.n, before, "and nothing is issued");
});

test("OFFERS_DESK_SUCCESSOR a decision backed by a comment on issue #1293 is issued, authorized and recorded end to end; #393 stays valid; no other link is accepted", async (t) => {
  const h = await fixture(t), { db, sql, recorders: [a] } = h;
  const operator = ROOT;
  const issue = (deskUrl: string, value = "offer") => issueDecisionAuthorization(db.pool, { principalId: a, authTime: Math.floor(Date.now() / 1000) - 1,
    operatorOrgId: operator, decision: "D2", value, deskUrl, linearId: LINEAR_ID });
  // Issue: the page's check takes the successor desk and the earlier one, and nothing else.
  const issued = await issue(SUCCESSOR_DESK_URL);
  assert.equal(issued.kind, "issued", "an issue #1293 comment is accepted by the issuer");
  for (const other of ["https://github.com/BAWES-Universe/studenthub-platform/issues/1294#issuecomment-1",
    "https://github.com/BAWES-Universe/studenthub-platform/pull/1293#issuecomment-1",
    "https://github.com/BAWES-Universe/studenthub-platform/issues/393#issuecomment-1",
    "https://github.com/BAWES-Universe/studenthub-platform/issues/1293#issuecomment-0",
    "https://github.com/BAWES-Universe/studenthub-platform/issues/1293"])
    // The issuer refuses it cleanly, before the table's CHECK would.
    assert.deepEqual(await issue(other).catch((e: Error) => ({ thrown: e.message })), { kind: "refused", code: "decisionValue" }, `the issuer refuses ${other}`);
  // Authorize and record: m4 accessdecision with the same link writes the row, and the database keeps the link.
  const token = issued.kind === "issued" ? issued.token : "";
  const recorded = await h.once("accessdecision", { ...decisionEnv("D2", "offer", token), M4_ACCESS_DESK_URL: SUCCESSOR_DESK_URL });
  assert.deepEqual([recorded.exit, recorded.receipt.status, recorded.receipt.decision?.recorder], [0, "ok", a], "recorded from the #1293 authorization");
  assert.deepEqual(await sql("SELECT decision,value,desk_url FROM legacy_access_decisions ORDER BY revision"),
    [{ decision: "D2", value: "offer", desk_url: SUCCESSOR_DESK_URL }], "the decision row carries the #1293 link");
  // The earlier desk stays valid for new and existing rows alike.
  const earlier = await authorizeDecision(db.pool, a, "D2", "staffOnly");
  assert.equal((await h.once("accessdecision", decisionEnv("D2", "staffOnly", earlier))).exit, 0, "a #393 comment is still recorded");
  assert.deepEqual((await sql("SELECT desk_url FROM legacy_access_decisions ORDER BY revision")).map((r) => r.desk_url), [SUCCESSOR_DESK_URL, DESK_URL]);
  // Every persisted check: a link to anything else is refused by both tables' constraints (0418), past the CLI.
  const bad = "https://github.com/BAWES-Universe/studenthub-platform/issues/1294#issuecomment-1";
  await assert.rejects(sql(`INSERT INTO legacy_access_decision_authorizations
      (id,token_hash,principal_id,operator_org_id,auth_time,target_id,decision,value,desk_url,linear_id,issued_at,expires_at)
    SELECT $1,repeat('a',64),$2,$3,now() - interval '1 second',target_id,'D2','offer',$4,$5,now(),now() + interval '10 minutes' FROM legacy_import_target`,
  randomUUID(), a, operator, bad, LINEAR_ID), /legacy_access_decision_authorizations_desk_url_check/, "an authorization for another link");
  await sql("ALTER TABLE legacy_access_decisions DISABLE TRIGGER USER");
  try {
    await assert.rejects(sql(`INSERT INTO legacy_access_decisions (decision,value,desk_url,linear_id,recorded_by,authorization_id)
      SELECT 'D2','offer',$1,$2,recorded_by,authorization_id FROM legacy_access_decisions ORDER BY revision LIMIT 1`, bad, LINEAR_ID),
      /legacy_access_decisions_desk_url_check/, "a decision row with another link, even with its triggers off");
  } finally { await sql("ALTER TABLE legacy_access_decisions ENABLE TRIGGER USER"); }
  assert.deepEqual(await accessTerms(db.pool), null, "no terms without D1 and a sign-off");
});

test("OFFERS_RECORDER decisions come only from one-time authorizations after a fresh sign-in, on root: operator staff proposes, only the root admin signs off, and replay, races, revocation, mismatch, a replaced claim policy and same-person sign-off are refused", async (t) => {
  const h = await fixture(t), { db, sql, recorders: [a, b] } = h;
  const operator = ROOT;
  const D2 = (value = "offer") => ({ decision: "D2", value, deskUrl: DESK_URL, linearId: LINEAR_ID });
  const unused = async (token: string) => (await sql("SELECT used_at IS NULL AS unused FROM legacy_access_decision_authorizations WHERE token_hash=encode(sha256($1::bytea),'hex')", token))[0]?.unused;
  const rows = async () => sql("SELECT decision,value,recorded_by,authorization_id IS NOT NULL AS authorized FROM legacy_access_decisions ORDER BY revision");
  const run = async (env: Record<string, string>) => h.once("accessdecision", env);
  // A hand-made authorization, as if issued past the page's checks: only the database guards it.
  const raw = async (fields: Record<string, unknown>) => {
    const token = randomBytes(32).toString("base64url");
    const target = (await sql("SELECT target_id::text AS id FROM legacy_import_target"))[0]!.id;
    const f = { principal: a, org: operator, target, decision: "D2", value: "offer", member: null, claim: null, ...fields };
    await sql(`WITH t AS (SELECT clock_timestamp() AS now) INSERT INTO legacy_access_decision_authorizations
      (id,token_hash,principal_id,operator_org_id,auth_time,target_id,decision,value,member_revision,desk_url,linear_id,issued_at,expires_at,claim_revision)
      SELECT $1,encode(sha256($2::bytea),'hex'),$3,$4,t.now - interval '1 second',$5,$6,$7,$8,$9,$10,t.now,t.now + interval '10 minutes',$11 FROM t`,
    randomUUID(), token, f.principal, f.org, f.target, f.decision, f.value, f.member, DESK_URL, LINEAR_ID, f.claim);
    return token;
  };
  // A decision row written straight to the table, from an authorization, as a session past the CLI could: only the
  // insert trigger guards it.
  const direct = async (token: string, over: { recorded_by?: string; value?: string; member_revision?: string; claim_revision?: string } = {}) => {
    const [r] = await sql(`SELECT id::text AS id, principal_id, decision, value, desk_url, linear_id, member_revision::text AS member_revision,
        claim_revision::text AS claim_revision
      FROM legacy_access_decision_authorizations WHERE token_hash=encode(sha256($1::bytea),'hex')`, token);
    const f = { ...r, recorded_by: r!.principal_id, ...over };
    return sql(`INSERT INTO legacy_access_decisions (decision,value,desk_url,linear_id,member_revision,recorded_by,authorization_id,claim_revision)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, f.decision, f.value, f.desk_url, f.linear_id, f.member_revision, f.recorded_by, f.id, f.claim_revision);
  };
  const latest = async (decision: "D1" | "D2") =>
    (await sql("SELECT max(revision)::text AS r FROM legacy_access_decisions WHERE decision=$1", decision))[0]!.r as string;
  // Operator staff at self scope on root: no operator member (0420).
  const selfStaff = await rootOperator(db.pool, "self", "staff", "self");

  // Issue: the page's checks, on the database clock.
  const issue = (over: Record<string, unknown>) => issueDecisionAuthorization(db.pool, { principalId: a, authTime: Math.floor(Date.now() / 1000) - 1,
    operatorOrgId: operator, ...D2(), ...over } as Parameters<typeof issueDecisionAuthorization>[1]);
  assert.deepEqual(await issue({ authTime: Math.floor(Date.now() / 1000) - 400 }), { kind: "refused", code: "reauthStale" }, "a sign-in over five minutes old");
  assert.deepEqual(await issue({ authTime: Math.floor(Date.now() / 1000) + 120 }), { kind: "refused", code: "reauthStale" }, "an auth_time in the future");
  assert.deepEqual(await issue({ principalId: "staff" }), { kind: "refused", code: "notOperator" }, "a staff member of another organization");
  assert.deepEqual(await issue({ principalId: selfStaff }), { kind: "refused", code: "notOperator" }, "operator staff at self scope is no operator member");
  await h.oidc("admin");
  assert.deepEqual(await issue({ principalId: "admin", operatorOrgId: db.operator }), { kind: "refused", code: "notOperator" },
    "a verified admin of an organization other than root");
  await h.oidc(a, "legacy_import");
  assert.deepEqual(await issue({}), { kind: "refused", code: "notOperator" }, "operator staff whose address was verified only by the legacy import");
  await h.oidc(a, "oidc", false);
  assert.deepEqual(await issue({}), { kind: "refused", code: "notOperator" }, "operator staff whose address the issuer did not verify");
  await h.oidc(a);
  assert.deepEqual(await issue({ value: "recruiter/self" }), { kind: "refused", code: "decisionValue" }, "a value outside the decision");
  assert.deepEqual(await issue({ principalId: b, decision: "D3", value: "recruiter/self", memberRevision: "1" }), { kind: "refused", code: "decisionValue" },
    "a sign-off that names no claim policy");
  assert.deepEqual(await issue({ principalId: b, decision: "D3", value: "recruiter/self", memberRevision: "1", claimRevision: "1" }), { kind: "refused", code: "noMember" },
    "a sign-off with no member decision");
  assert.equal(Number((await sql("SELECT count(*) AS n FROM legacy_access_decision_authorizations"))[0]!.n), 0, "no refused issue wrote a row");

  // Recording refusals: nothing written, the authorization left unused.
  const offer = await authorizeDecision(db.pool, a, "D2", "offer");
  const refusals: [string, Record<string, string>][] = [
    ["decision", (({ M4_ACCESS_AUTHORIZATION: _, ...rest }) => rest)(decisionEnv("D2", "offer", offer))],
    ["decisionAuthorization", decisionEnv("D2", "offer", randomBytes(32).toString("base64url"))],
    ["decisionAuthorization", decisionEnv("D2", "staffOnly", offer)],
    ["decisionAuthorization", { ...decisionEnv("D2", "offer", offer), M4_ACCESS_DESK_URL: DESK_URL + "2" }],
    ["decisionAuthorization", { ...decisionEnv("D2", "offer", offer), M4_ACCESS_LINEAR_ID: "TEST-11" }],
    ["decisionAuthorization", decisionEnv("D1", "recruiter/self", offer)],
  ];
  const elsewhere = await raw({ target: randomUUID() });
  refusals.push(["decisionAuthorization", decisionEnv("D2", "offer", elsewhere)]);
  await sql("INSERT INTO organizations (id,name) VALUES ($1,'Elsewhere')", `${operator}-other`);
  await sql("INSERT INTO grants (principal_id,org_id,role,scope) VALUES ($1,$2,'admin','self')", a, `${operator}-other`);
  const otherOrg = await raw({ org: `${operator}-other` });
  refusals.push(["decisionAuthorization", decisionEnv("D2", "offer", otherOrg)]);
  refusals.push(["decisionOperator", { ...decisionEnv("D2", "offer", otherOrg), M4_OPERATOR_ORG_ID: `${operator}-other` }]);
  for (const [code, env] of refusals) {
    const r = await run(env);
    assert.deepEqual([r.exit, r.receipt.code, r.receipt.decision], [2, code, undefined], `refused ${code} ${JSON.stringify(env).slice(-60)}`);
  }
  assert.deepEqual(await rows(), [], "no refusal wrote a decision");
  assert.equal(await unused(offer), true, "the real authorization is still unused");
  await assert.rejects(direct(elsewhere), /unused authorization for this target/, "the database refuses an authorization for another target");
  await assert.rejects(direct(otherOrg), /root operator organization/, "the database refuses an authorization on another organization, even its admin's");
  const selfD1 = await raw({ principal: selfStaff, decision: "D1", value: "recruiter/self" });
  assert.equal((await run(decisionEnv("D1", "recruiter/self", selfD1))).receipt.code, "decisionOperator", "operator staff at self scope, past the page");
  await assert.rejects(direct(selfD1), /not an operator member/, "operator staff at self scope is refused in the database");

  // Expired: issued 11 minutes ago (the row is backdated with its guard off, as only a test may).
  const old = await authorizeDecision(db.pool, a, "D2", "offer");
  await sql("ALTER TABLE legacy_access_decision_authorizations DISABLE TRIGGER legacy_access_authorization_use_once");
  await sql(`UPDATE legacy_access_decision_authorizations SET auth_time=auth_time-interval '11 minutes', issued_at=issued_at-interval '11 minutes',
    expires_at=expires_at-interval '11 minutes' WHERE token_hash=encode(sha256($1::bytea),'hex')`, old);
  await sql("ALTER TABLE legacy_access_decision_authorizations ENABLE TRIGGER legacy_access_authorization_use_once");
  assert.equal((await run(decisionEnv("D2", "offer", old))).receipt.code, "decisionAuthorization", "an expired authorization");

  // Revoked between issue and use: the operator check at record time refuses it.
  await sql("DELETE FROM grants WHERE principal_id=$1 AND org_id=$2", a, operator);
  assert.equal((await run(decisionEnv("D2", "offer", offer))).receipt.code, "decisionOperator", "an operator whose staff grant was removed");
  // Revoked inside the recording transaction, after the CLI's own check and before its insert: the trigger refuses it.
  await sql("INSERT INTO grants (principal_id,org_id,role,scope) VALUES ($1,$2,'staff','subtree')", a, operator);
  // Extra connections of the journey's own, closed before its database is dropped.
  const extra: pg.Pool[] = [];
  const own = () => { const p = new pg.Pool({ connectionString: db.url, max: 1 }); p.on("error", () => undefined); extra.push(p); return p; };
  const side = own(), racing = own();
  const revokeBeforeInsert = Object.assign(Object.create(racing), { connect: async () => {
    const client = await racing.connect();
    const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
    return Object.assign(Object.create(client), { query: async (...args: unknown[]) => {
      if (typeof args[0] === "string" && args[0].includes("INSERT INTO legacy_access_decisions")) await side.query("DELETE FROM grants WHERE principal_id=$1 AND org_id=$2", [a, operator]);
      return query(...args);
    }, release: (...r: unknown[]) => client.release(...(r as [])) });
  } }) as pg.Pool;
  assert.deepEqual(await recordAccessDecision(revokeBeforeInsert, offer, D2(), operator), { kind: "refused", code: "decisionOperator" }, "revoked at record time");
  assert.deepEqual(await rows(), []);
  assert.equal(await unused(offer), true, "still unused after every refusal");
  await sql("INSERT INTO grants (principal_id,org_id,role,scope) VALUES ($1,$2,'staff','subtree')", a, operator);
  // A first D1 while revisions are still one digit, so the sign-offs below pick the latest D1 by number, not text.
  assert.equal((await run(decisionEnv("D1", "recruiter/self", await authorizeDecision(db.pool, a, "D1", "recruiter/self")))).exit, 0);
  const first = await latest("D1");

  // Recorded, once: the receipt names the row's recorder and carries no token.
  const ok = await run(decisionEnv("D2", "offer", offer));
  assert.deepEqual([ok.exit, ok.receipt.status, ok.receipt.decision?.recorder], [0, "ok", a]);
  assert.ok(!JSON.stringify(h.outputs()).includes(offer), "no receipt or report carries a token");
  assert.equal(await unused(offer), false, "the authorization is used");
  assert.equal((await run(decisionEnv("D2", "offer", offer))).receipt.code, "decisionAuthorization", "replay is refused");
  await assert.rejects(direct(offer), /unused authorization for this target/, "the database refuses a used authorization");
  await assert.rejects(direct(old), /unused authorization for this target/, "the database refuses an expired authorization");
  const spare = await raw({});
  await assert.rejects(direct(spare, { recorded_by: b }), /does not match its authorization/, "the database refuses a recorder the authorization does not name");
  await assert.rejects(direct(spare, { value: "staffOnly" }), /does not match its authorization/, "the database refuses a value the authorization does not name");
  // A race on one token records one row.
  const twice = await authorizeDecision(db.pool, a, "D2", "staffOnly");
  const pools = [own(), own()];
  const raced = await Promise.all(pools.map((p) => recordAccessDecision(p, twice, D2("staffOnly"), operator)));
  assert.deepEqual(raced.map((r) => r.kind).sort(), ["recorded", "refused"], "one of two racing runs records");
  assert.deepEqual(raced.find((r) => r.kind === "refused"), { kind: "refused", code: "decisionAuthorization" });
  await Promise.all(extra.map((p) => p.end()));
  // Issued rows never change, apart from being used once, and are never deleted.
  await assert.rejects(sql("UPDATE legacy_access_decision_authorizations SET value='staffOnly'"), /used once and otherwise never changes/);
  await assert.rejects(sql("DELETE FROM legacy_access_decision_authorizations"), /used once and otherwise never changes/);
  await assert.rejects(sql("UPDATE legacy_access_decision_authorizations SET used_at=NULL WHERE used_at IS NOT NULL"), /used once and otherwise never changes/);
  await assert.rejects(sql(`UPDATE legacy_access_decision_authorizations SET value='staffOnly', used_at=issued_at + interval '1 second'
    WHERE token_hash=encode(sha256($1::bytea),'hex')`, spare), /used once and otherwise never changes/, "an unused authorization is never rewritten as it is used");

  // Sign-off: only by the root admin (0420), never of their own member decision, on the page or in the database.
  assert.equal((await run(decisionEnv("D1", "recruiter/self", await authorizeDecision(db.pool, b, "D1", "recruiter/self")))).exit, 0, "the root admin may record D1");
  const d1 = await latest("D1"), c1 = await latest("D2");
  assert.deepEqual(await issue({ decision: "D3", value: "recruiter/self", memberRevision: d1, claimRevision: c1 }), { kind: "refused", code: "signerNotAdmin" },
    "the page refuses a sign-off by operator staff");
  const staffSign = await raw({ decision: "D3", value: "recruiter/self", member: d1, claim: c1 });
  await assert.rejects(direct(staffSign), /not an operator member/, "the database refuses operator staff's sign-off");
  assert.equal((await run(decisionEnv("D3", "recruiter/self", staffSign))).receipt.code, "decisionOperator", "the recorder refuses operator staff's sign-off");
  assert.deepEqual(await issue({ principalId: b, decision: "D3", value: "recruiter/self", memberRevision: d1, claimRevision: c1 }), { kind: "refused", code: "signerIsRecorder" },
    "the page refuses the admin's sign-off of their own D1");
  const ownSign = await raw({ principal: b, decision: "D3", value: "recruiter/self", member: d1, claim: c1 });
  assert.equal((await run(decisionEnv("D3", "recruiter/self", ownSign))).receipt.code, "decisionSigner", "the database refuses the admin's own sign-off past the page");
  assert.equal(await accessTerms(db.pool), null, "no terms without a sign-off");
  // A D1 by operator staff; B's sign-off of it goes stale when A records another.
  assert.equal((await run(decisionEnv("D1", "recruiter/self", await authorizeDecision(db.pool, a, "D1", "recruiter/self")))).exit, 0);
  const d1b = await latest("D1");
  assert.deepEqual(await issue({ principalId: b, decision: "D3", value: "org-owner/subtree", memberRevision: d1b, claimRevision: c1 }), { kind: "refused", code: "noMember" }, "a sign-off with another value");
  assert.deepEqual(await issue({ principalId: b, decision: "D3", value: "recruiter/self", memberRevision: d1, claimRevision: c1 }), { kind: "refused", code: "memberChanged" }, "a sign-off of an older D1");
  assert.deepEqual(await issue({ principalId: b, decision: "D3", value: "recruiter/self", memberRevision: d1b, claimRevision: String(Number(c1) - 1) })
    .catch((e: Error) => ({ thrown: e.message })), { kind: "refused", code: "claimChanged" }, "a sign-off of an older claim policy");
  const stale = await authorizeDecision(db.pool, b, "D3", "recruiter/self");
  assert.equal((await run(decisionEnv("D1", "recruiter/self", await authorizeDecision(db.pool, a, "D1", "recruiter/self")))).exit, 0);
  const latestD1 = await latest("D1");
  await assert.rejects(direct(stale), /latest member decision/, "the database refuses a sign-off of a replaced D1");
  await assert.rejects(direct(stale, { member_revision: latestD1 }), /does not match its authorization/, "the database refuses a member revision the authorization does not name");
  assert.equal((await run(decisionEnv("D3", "recruiter/self", stale))).receipt.code, "decisionAuthorization", "a sign-off of a replaced D1");
  // The sign-off names the latest D1 by its number, not its text: revision 11 is later than 9.
  assert.ok(Number(first) < 10 && Number(latestD1) >= 10, `the journey crosses from a one-digit to a two-digit revision (${first}, ${latestD1})`);
  // And it names the latest claim policy: a D2 recorded after the authorization voids it.
  const early = await authorizeDecision(db.pool, b, "D3", "recruiter/self");
  assert.equal((await run(decisionEnv("D2", "offer", await authorizeDecision(db.pool, a, "D2", "offer")))).exit, 0);
  await assert.rejects(direct(early), /latest claim policy/, "the database refuses a sign-off of a replaced claim policy");
  await assert.rejects(direct(early, { claim_revision: await latest("D2") }), /does not match its authorization/,
    "the database refuses a claim revision the authorization does not name");
  assert.equal((await run(decisionEnv("D3", "recruiter/self", early))).receipt.code, "decisionAuthorization", "and so does the recorder");
  const bSign = await issue({ principalId: b, decision: "D3", value: "recruiter/self", memberRevision: latestD1, claimRevision: await latest("D2") });
  assert.equal(bSign.kind, "issued", "the root admin may sign off the latest D1 and D2, ordered by number");
  const signed = await run(decisionEnv("D3", "recruiter/self", (bSign as { token: string }).token));
  assert.deepEqual([signed.exit, signed.receipt.decision?.recorder], [0, b], "B signs off A's D1");
  assert.deepEqual(await accessTerms(db.pool), { policy: "offer", role: "recruiter", scope: "self", revision: [latestD1, await latest("D2"), signed.receipt.decision?.revision].join(".") },
    "the terms stand");
  assert.ok((await rows()).every((r) => r.authorized), "every row has its authorization");
  assert.ok((await rows()).filter((r) => r.decision === "D3").every((r) => r.recorded_by === b), "every sign-off is the root admin's");
  assert.ok((await rows()).filter((r) => r.decision !== "D3").some((r) => r.recorded_by === a), "operator staff recorded member and claim decisions");
  // A claim policy recorded after the sign-off voids the terms: operator staff cannot change D2 under a standing sign-off.
  assert.equal((await run(decisionEnv("D2", "staffOnly", await authorizeDecision(db.pool, a, "D2", "staffOnly")))).exit, 0);
  assert.equal(await accessTerms(db.pool), null, "a D2 recorded after the sign-off voids it");
  const again = await authorizeDecision(db.pool, b, "D3", "recruiter/self");
  assert.equal((await run(decisionEnv("D3", "recruiter/self", again))).exit, 0, "a new sign-off of the latest D2");
  assert.equal((await accessTerms(db.pool))?.policy, "staffOnly", "the terms stand again, with the new claim policy");

  // Rows written past the triggers (as only a superuser could) read as no terms.
  await sql("ALTER TABLE legacy_access_decisions DISABLE TRIGGER legacy_access_decision_from_authorization");
  const older = String(Number(await latest("D2")) - 1);
  const stalePolicy = await raw({ principal: b, decision: "D3", value: "recruiter/self", member: latestD1, claim: older });
  await sql(`INSERT INTO legacy_access_decisions (decision,value,desk_url,linear_id,member_revision,recorded_by,authorization_id,claim_revision)
    SELECT 'D3',value,desk_url,linear_id,member_revision,principal_id,id,claim_revision FROM legacy_access_decision_authorizations WHERE token_hash=encode(sha256($1::bytea),'hex')`, stalePolicy);
  assert.equal(await accessTerms(db.pool), null, "a sign-off naming a replaced claim policy reads as no terms");
  const forged = await raw({ decision: "D3", value: "recruiter/self", member: latestD1, claim: await latest("D2") });
  await sql(`INSERT INTO legacy_access_decisions (decision,value,desk_url,linear_id,member_revision,recorded_by,authorization_id,claim_revision)
    SELECT 'D3',value,desk_url,linear_id,member_revision,principal_id,id,claim_revision FROM legacy_access_decision_authorizations WHERE token_hash=encode(sha256($1::bytea),'hex')`, forged);
  await sql("ALTER TABLE legacy_access_decisions ENABLE TRIGGER legacy_access_decision_from_authorization");
  assert.equal(await accessTerms(db.pool), null, "a same-person sign-off reads as no terms");
});

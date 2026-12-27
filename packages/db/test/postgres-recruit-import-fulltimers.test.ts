import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { PostgresRecruitImportStore, runMigrations, type RecruitImportFulltimer } from "@studenthub/db";
import { catalogueKey, planFulltimers, type RecruitFulltimerSources } from "../../../tools/legacy-import/src/recruit-fulltimers.js";

// Synthetic rows only: every name, phone and email below is invented, and unique per run.
const URL = process.env.DATABASE_URL ?? "";
let pool: pg.Pool, store: PostgresRecruitImportStore;
const RUN = randomUUID().slice(0, 8);

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  store = new PostgresRecruitImportStore({ pool, links: null });
});
after(async () => pool.end());

let seq = 0;
const phone = () => `+9655${String(Math.floor(Math.random() * 1e9)).padStart(9, "0")}`;
const legacy = (extra: Record<string, unknown> = {}) => ({
  fulltimer_uuid: randomUUID(), fulltimer_name: `Import Test ${RUN} ${seq++}`, fulltimer_phone: phone(), fulltimer_email: null,
  nationality_id: 0, country_id: 0, university_id: 0, fulltimer_area_uuid: "", fulltimer_latitude: null, fulltimer_longitude: null,
  fulltimer_gender: 1, fulltimer_birth_date: "1999-05-01", fulltimer_employed: 1, fulltimer_driving_license: 2, fulltimer_current_salary: null,
  fulltimer_expected_salary: "500", currency_code: "KWD", fulltimer_pdf_cv: "cv/test.pdf", fulltimer_created_datetime: "2024-03-01 10:00:00", fulltimer_updated_datetime: null, ...extra,
});
const planOf = (rows: Record<string, unknown>[], tags: Record<string, unknown>[] = []) => {
  const sources: RecruitFulltimerSources = { fulltimer: rows, fulltimer_tags: tags, fulltimer_skill: [], fulltimer_experience: [] };
  return planFulltimers(sources, new Map([[catalogueKey("country", "1"), randomUUID()]]), "2026-12-03");
};

test("RECRUIT_IMPORT_FULLTIMERS: a planned full-timer is inserted once, a re-run is unchanged, a changed row is held", async () => {
  const row = legacy();
  const plan = planOf([row], [{ fulltimer_tags_id: 1, fulltimer_uuid: row.fulltimer_uuid, tag: "retail" }]);
  assert.equal(plan.fulltimers.length, 1);
  assert.deepEqual(await store.importFulltimers(plan.fulltimers), { inserted: 1, unchanged: 0, conflicts: [], refused: [] });
  const { rows } = await pool.query("SELECT name, gender, employed, driving_licence, tags, legacy_cv_reference, legacy_digest, created_at, created_by_principal_id FROM recruit_fulltimers WHERE legacy_fulltimer_uuid = $1", [row.fulltimer_uuid]);
  assert.equal(rows.length, 1);
  assert.deepEqual({ ...rows[0], created_at: (rows[0].created_at as Date).toISOString() }, {
    name: row.fulltimer_name, gender: "male", employed: true, driving_licence: false, tags: ["retail"], legacy_cv_reference: "cv/test.pdf",
    legacy_digest: plan.fulltimers[0]!.digest, created_at: "2024-03-01T07:00:00.000Z", created_by_principal_id: null,
  });
  assert.deepEqual(await store.importFulltimers(plan.fulltimers), { inserted: 0, unchanged: 1, conflicts: [], refused: [] });
  const changed = planOf([{ ...row, fulltimer_expected_salary: "550" }]).fulltimers;
  const r = await store.importFulltimers(changed);
  assert.deepEqual([r.inserted, r.unchanged, r.refused], [0, 0, []]);
  assert.deepEqual(r.conflicts, [{ legacyUuid: row.fulltimer_uuid, existingDigest: plan.fulltimers[0]!.digest, incomingDigest: changed[0]!.digest }]);
  const kept = await pool.query("SELECT expected_salary FROM recruit_fulltimers WHERE legacy_fulltimer_uuid = $1", [row.fulltimer_uuid]);
  assert.equal(kept.rows[0].expected_salary, "500");
  // Imported history writes nothing to the outbox: no row names this record (scoped, since other suites write theirs concurrently).
  assert.equal((await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM recruit_outbox WHERE subject_id IN (SELECT id FROM recruit_fulltimers WHERE legacy_fulltimer_uuid = $1)", [row.fulltimer_uuid])).rows[0]!.n, 0);
});

test("RECRUIT_IMPORT_FULLTIMERS_DUPLICATE: a live record with the same name or phone refuses the import row; the batch goes on", async () => {
  const live = legacy();
  await store.importFulltimers(planOf([live]).fulltimers);
  const sameName = legacy({ fulltimer_name: ` ${String(live.fulltimer_name).toUpperCase()} ` });
  const samePhone = legacy({ fulltimer_phone: live.fulltimer_phone });
  const fine = legacy();
  const plan = planOf([sameName, samePhone, fine]);
  assert.equal(plan.fulltimers.length, 3);
  const r = await store.importFulltimers(plan.fulltimers);
  assert.equal(r.inserted, 1);
  assert.deepEqual([...r.refused].sort((a, b) => a.code.localeCompare(b.code)),
    [{ legacyUuid: sameName.fulltimer_uuid, code: "duplicate_name" }, { legacyUuid: samePhone.fulltimer_uuid, code: "duplicate_phone" }]);
});

test("RECRUIT_IMPORT_FULLTIMERS_INVALID: a row the table refuses, or one it could never key, is refused without failing the batch", async () => {
  const good = planOf([legacy()]).fulltimers[0]!;
  const missingCatalogue: RecruitImportFulltimer = { ...good, legacyUuid: randomUUID(), nameKey: `x-${randomUUID()}`, fields: { ...good.fields, name: `x-${randomUUID()}`, phone: null, countryId: randomUUID() } };
  const badKey: RecruitImportFulltimer = { ...good, legacyUuid: " bad key", nameKey: `y-${randomUUID()}`, fields: { ...good.fields, phone: null } };
  const r = await store.importFulltimers([missingCatalogue, badKey, good]);
  assert.equal(r.inserted, 1);
  assert.deepEqual([...r.refused].sort((a, b) => a.legacyUuid.localeCompare(b.legacyUuid)),
    [{ legacyUuid: " bad key", code: "invalid" }, { legacyUuid: missingCatalogue.legacyUuid, code: "invalid" }].sort((a, b) => a.legacyUuid.localeCompare(b.legacyUuid)));
});

test("RECRUIT_IMPORT_FULLTIMERS_DIGEST: an imported record always carries its digest, and a staff record never does", async () => {
  await assert.rejects(pool.query(`INSERT INTO recruit_fulltimers(id, name, name_key, legacy_fulltimer_uuid) VALUES($1, 'x', $2, $3)`, [randomUUID(), `z-${randomUUID()}`, randomUUID()]),
    (e: unknown) => (e as { code?: string }).code === "23514");
  await assert.rejects(pool.query(`INSERT INTO recruit_fulltimers(id, name, name_key, legacy_digest) VALUES($1, 'x', $2, $3)`, [randomUUID(), `z-${randomUUID()}`, "a".repeat(64)]),
    (e: unknown) => (e as { code?: string }).code === "23514");
});

test("RECRUIT_IMPORT_FULLTIMERS_RECONCILE: the receipt and live parity are separate; edits, archives and other digests are each named", async () => {
  const a = legacy(), b = legacy(), c = legacy(), d = legacy(), e = legacy();
  const plan = planOf([a, b, d, e]);
  await store.importFulltimers(plan.fulltimers);
  const only = (uuids: string[]) => plan.fulltimers.filter((r) => uuids.includes(r.legacyUuid));
  const ok = await store.reconcileFulltimers(only([a.fulltimer_uuid, b.fulltimer_uuid]));
  // Other tests' imports in this database are extra to this run's cover; this run's own rows are clean.
  assert.deepEqual([ok.missing, ok.changed, ok.held, ok.edited, ok.archived, ok.present, ok.liveMatchesPlan], [[], [], [], [], [], 2, true]);
  // A staff edit after import: the receipt still matches, live parity does not.
  await pool.query("UPDATE recruit_fulltimers SET expected_salary = '999' WHERE legacy_fulltimer_uuid = $1", [d.fulltimer_uuid]);
  // A staff archive after import.
  await pool.query("UPDATE recruit_fulltimers SET archived_at = clock_timestamp() WHERE legacy_fulltimer_uuid = $1", [e.fulltimer_uuid]);
  // Legacy changed since an earlier run: the stored digest is not the planned one.
  const moved = planOf([{ ...b, fulltimer_expected_salary: "777" }]).fulltimers;
  const live = await store.reconcileFulltimers([...only([a.fulltimer_uuid, d.fulltimer_uuid, e.fulltimer_uuid]), ...moved]);
  assert.deepEqual([live.missing, live.changed, live.edited, live.archived, live.liveMatchesPlan],
    [[], [b.fulltimer_uuid], [d.fulltimer_uuid], [e.fulltimer_uuid], false]);
  const r = await store.reconcileFulltimers(only([a.fulltimer_uuid]).concat(planOf([c]).fulltimers), [b.fulltimer_uuid]);
  assert.deepEqual([r.missing, r.held, r.receiptMatchesPlan, r.liveMatchesPlan], [[c.fulltimer_uuid], [b.fulltimer_uuid], false, false]);
  // A uuid reported more than once (every row sharing it is reported) counts once.
  const twice = await store.reconcileFulltimers(only([a.fulltimer_uuid]), [b.fulltimer_uuid, b.fulltimer_uuid]);
  assert.deepEqual([twice.legacy, twice.held], [2, [b.fulltimer_uuid]]);
});

test("RECRUIT_IMPORT_FULLTIMERS_PRECISION: a coordinate finer than six decimals is refused, never rounded; refused rows leave no open savepoint", async () => {
  const a = legacy(), b = legacy(), c = legacy();
  const planned = planOf([a, b, c]).fulltimers, pick = (u: string) => planned.find((r) => r.legacyUuid === u)!;
  const [ra, rb, rc] = [pick(a.fulltimer_uuid), pick(b.fulltimer_uuid), pick(c.fulltimer_uuid)];
  const fine = { ...ra!, fields: { ...ra!.fields, latitude: 29.1234567 } };
  const res = await store.importFulltimers([fine, { ...rb!, fields: { ...rb!.fields, longitude: 47.12345678 } }, rc!]);
  assert.deepEqual([res.inserted, res.refused], [1, [{ legacyUuid: a.fulltimer_uuid, code: "invalid" }, { legacyUuid: b.fulltimer_uuid, code: "invalid" }]]);
  const { rows } = await pool.query("SELECT count(*)::int AS n FROM recruit_fulltimers WHERE legacy_fulltimer_uuid = ANY($1)", [[a.fulltimer_uuid, b.fulltimer_uuid]]);
  assert.equal(rows[0].n, 0);
  // Six decimals is held exactly and reconciles live.
  const d = legacy();
  const [rd] = planOf([d]).fulltimers;
  const six = { ...rd!, fields: { ...rd!.fields, latitude: 29.123456, longitude: -47.654321 } };
  assert.equal((await store.importFulltimers([six])).inserted, 1);
  const r = await store.reconcileFulltimers([rc!, six]);
  assert.deepEqual([r.missing, r.edited, r.liveMatchesPlan], [[], [], true]);
});

test("RECRUIT_IMPORT_FULLTIMERS_RECONCILE_INPUT: input that contradicts itself is refused, never reconciled clean", async () => {
  const a = legacy();
  const plan = planOf([a]);
  await store.importFulltimers(plan.fulltimers);
  const [row] = plan.fulltimers;
  const refused = (want: string) => (e: unknown) => (e as { code?: string }).code === want && (e as Error).message === want;
  // The same uuid planned twice with different digests: a Map would keep one and could report clean.
  await assert.rejects(store.reconcileFulltimers([row!, { ...row!, digest: "f".repeat(64) }]), refused("planned_ref_repeated"));
  // Even an identical repeat is refused: a plan never names a uuid twice.
  await assert.rejects(store.reconcileFulltimers([row!, row!]), refused("planned_ref_repeated"));
  // Planned and reported at once: a filter would drop the report and could report clean.
  await assert.rejects(store.reconcileFulltimers([row!], [a.fulltimer_uuid]), refused("planned_ref_reported"));
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAccessPausesStore, PostgresAuthzStore, runMigrations } from "@studenthub/db";
import { PostgresPersonMergeStore } from "@studenthub/db/access";
import { decidePause } from "../../access/src/index.js";

// A-02 slice 2: staff merge a duplicate person account into another, and restore it. Synthetic people only.
const URL = process.env.DATABASE_URL ?? "";
const OPS = `a02m-ops-${randomUUID()}`;
const REF = "a".repeat(64);
let pool: pg.Pool, authz: PostgresAuthzStore, pauses: PostgresAccessPausesStore, store: PostgresPersonMergeStore;

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  authz = new PostgresAuthzStore(pool);
  pauses = new PostgresAccessPausesStore({ pool });
  await authz.upsertOrganization(createOrganization({ id: OPS, name: "Operator" }));
  store = new PostgresPersonMergeStore({
    pool, pauses,
    decide: (caller, request, snapshot) => decidePause(caller, request, snapshot, [OPS]),
    staffDecision: (rows) => rows.some((r) => (r.role === "staff" || r.role === "admin") && r.scope === "subtree" && r.org_id === OPS),
  });
});
after(async () => pool.end());

async function person(grants: { orgId: string; role: string; scope: "self" | "subtree" }[], displayName: string) {
  const id = `a02m-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], email: `${id}@example.invalid`, displayName }));
  if (grants.length) await authz.grantMany(id, grants);
  return id;
}
async function setup() {
  const company = `a02m-org-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id: company, name: "Sultan Co", parentOrgId: OPS }));
  const staff = await person([{ orgId: OPS, role: "staff", scope: "subtree" }], "Sara Staff");
  const admin = await person([{ orgId: OPS, role: "admin", scope: "subtree" }], "Adel Admin");
  const owner = await person([{ orgId: company, role: "org-owner", scope: "self" }], "Owner");
  const duplicate = await person([], "Noor Duplicate");
  const keeper = await person([], "Noor");
  return { company, staff, admin, owner, duplicate, keeper };
}
const mergeId = async (result: Promise<{ kind: string; mergeId?: string }>) => { const r = await result; assert.equal(r.kind, "merged"); return r.mergeId!; };
const live = async (id: string) => (await pool.query("SELECT 1 FROM account_pauses WHERE principal_id = $1 AND resumed_at IS NULL", [id])).rowCount === 1;
const merges = async (id: string) => (await pool.query("SELECT count(*)::int AS n FROM person_merges WHERE source_principal_id = $1", [id])).rows[0]!.n as number;

test("A02M_MERGE staff merge a duplicate: it is paused and signed out, and the link reads both ways", async () => {
  const s = await setup();
  await pool.query("INSERT INTO login_sessions (id, person_id, expires_at) VALUES ($1, $2, now() + interval '1 hour')", [`a02m-session-${randomUUID()}`, s.duplicate]);
  assert.equal((await pool.query("SELECT 1 FROM login_sessions WHERE person_id = $1", [s.duplicate])).rowCount, 1);
  const result = await store.merge(s.staff, s.duplicate, s.keeper);
  assert.equal(result.kind, "merged", "staff may merge");
  assert.equal(await live(s.duplicate), true, "the source is paused");
  assert.equal(await live(s.keeper), false, "the destination is not");
  assert.equal((await pool.query("SELECT 1 FROM login_sessions WHERE person_id = $1", [s.duplicate])).rowCount, 0, "the source is signed out");
  assert.equal((await pool.query("SELECT reason FROM account_pauses WHERE principal_id = $1", [s.duplicate])).rows[0]!.reason, `Merged into ${s.keeper}`);
  const into = (await store.read(s.staff, s.duplicate))!;
  assert.deepEqual(into.into.map((m) => [m.principalId, m.name, m.mergedByName, m.state]), [[s.keeper, "Noor", "Sara Staff", "live"]], "the source reads where it went");
  assert.deepEqual(into.from, []);
  const from = (await store.read(s.admin, s.keeper))!;
  assert.deepEqual(from.from.map((m) => [m.principalId, m.name, m.state]), [[s.duplicate, "Noor Duplicate", "live"]], "the destination reads what was merged into it");
  assert.deepEqual(await store.merge(s.staff, s.duplicate, s.keeper), { kind: "refused", reason: "already_paused" }, "merged once");
  assert.equal(await merges(s.duplicate), 1);
});

test("A02M_REFUSE only operator staff or admin merge; never the same person, an unknown or paused destination, or an assigned source", async () => {
  const s = await setup();
  assert.deepEqual(await store.merge(s.owner, s.duplicate, s.keeper), { kind: "refused", reason: "not_allowed" }, "a company owner may not");
  assert.deepEqual(await store.merge(s.staff, s.duplicate, s.duplicate), { kind: "refused", reason: "same_person" });
  assert.deepEqual(await store.merge(s.staff, s.staff, s.keeper), { kind: "refused", reason: "self_change" }, "never oneself");
  assert.deepEqual(await store.merge(s.staff, s.admin, s.keeper), { kind: "refused", reason: "not_allowed" }, "an operator-role person only by an admin");
  assert.deepEqual(await store.merge(s.staff, `a02m-missing-${randomUUID()}`, s.keeper), { kind: "refused", reason: "unknown_person" });
  assert.deepEqual(await store.merge(s.staff, s.duplicate, `a02m-missing-${randomUUID()}`), { kind: "refused", reason: "unknown_destination" });
  const other = await setup();
  assert.equal((await pauses.apply({ callerId: s.staff, request: { targetPrincipalId: other.keeper, action: "pause", reason: "Held for review" },
    decide: (snap) => decidePause(s.staff, { targetPrincipalId: other.keeper, action: "pause", reason: "Held for review" }, snap, [OPS]) })).kind, "paused");
  assert.deepEqual(await store.merge(s.staff, s.duplicate, other.keeper), { kind: "refused", reason: "destination_paused" });
  const storeId = randomUUID();
  await pool.query("INSERT INTO organization_stores (id, org_id, name, location, created_by_ref, updated_by_ref) VALUES ($1, $2, 'Avenues', 'Hall 2', $3, $3)", [storeId, s.company, REF]);
  await pool.query(`INSERT INTO work_assignments (id, person_principal_id, org_id, store_id, contract_resolution, start_date, end_date, source, created_by)
    VALUES ($1, $2, $3, $4, '{}', '2026-01-01', NULL, 'staff', $5)`, [randomUUID(), s.duplicate, s.company, storeId, s.staff]);
  assert.deepEqual(await store.merge(s.staff, s.duplicate, s.keeper), { kind: "refused", reason: "source_assigned" }, "a source with a live assignment");
  assert.equal(await live(s.duplicate), false, "every refusal leaves the source unpaused");
  assert.equal(await merges(s.duplicate), 0, "and records nothing");
  const ended = await setup();
  const endedStore = randomUUID();
  await pool.query("INSERT INTO organization_stores (id, org_id, name, location, created_by_ref, updated_by_ref) VALUES ($1, $2, 'Avenues', 'Hall 2', $3, $3)", [endedStore, ended.company, REF]);
  await pool.query(`INSERT INTO work_assignments (id, person_principal_id, org_id, store_id, contract_resolution, start_date, end_date, source, created_by)
    VALUES ($1, $2, $3, $4, '{}', '2025-01-01', '2025-06-30', 'staff', $5)`, [randomUUID(), ended.duplicate, ended.company, endedStore, ended.staff]);
  assert.equal((await store.merge(ended.staff, ended.duplicate, ended.keeper)).kind, "merged", "an ended assignment does not block");
  assert.equal(await store.read(s.owner, s.keeper), null, "only staff read merges");
  assert.equal(await store.read(s.staff, `a02m-missing-${randomUUID()}`), null);
});

test("A02M_RESTORE restore resumes the merge pause and closes the merge; a pause no merge made is not resumed here", async () => {
  const s = await setup();
  await authz.grantMany(s.duplicate, [{ orgId: s.company, role: "recruiter", scope: "self" }]);
  const merged = await mergeId(store.merge(s.staff, s.duplicate, s.keeper));
  assert.equal((await pool.query("SELECT 1 FROM grants WHERE principal_id = $1", [s.duplicate])).rowCount, 0, "grants suspended while merged");
  assert.deepEqual(await store.restore(s.owner, s.duplicate, merged), { kind: "refused", reason: "not_allowed" }, "only staff restore");
  assert.deepEqual(await store.restore(s.admin, s.duplicate, merged), { kind: "restored", restored: 1, leftOut: 0 });
  assert.equal(await live(s.duplicate), false, "the source is active again");
  assert.equal((await pool.query("SELECT 1 FROM grants WHERE principal_id = $1 AND org_id = $2", [s.duplicate, s.company])).rowCount, 1, "its grants are back");
  const read = (await store.read(s.staff, s.duplicate))!;
  assert.deepEqual(read.into.map((m) => [m.state, m.undoneByName]), [["undone", "Adel Admin"]], "the merge reads as undone, with who");
  assert.deepEqual(await store.restore(s.admin, s.duplicate, merged), { kind: "refused", reason: "not_paused" }, "restored once");
  await assert.rejects(pool.query("UPDATE person_merges SET undone_at = clock_timestamp() WHERE source_principal_id = $1", [s.duplicate]), /undone, once/);
  await assert.rejects(pool.query("DELETE FROM person_merges WHERE source_principal_id = $1", [s.duplicate]), /never deleted/);

  const held = await setup();
  assert.equal((await pauses.apply({ callerId: held.staff, request: { targetPrincipalId: held.duplicate, action: "pause", reason: "Held for review" },
    decide: (snap) => decidePause(held.staff, { targetPrincipalId: held.duplicate, action: "pause", reason: "Held for review" }, snap, [OPS]) })).kind, "paused");
  assert.deepEqual(await store.restore(held.staff, held.duplicate, randomUUID()), { kind: "refused", reason: "not_merged" }, "an ordinary pause is not a merge");
  assert.equal(await live(held.duplicate), true, "and it stays paused");

  const again = await setup();
  assert.equal((await store.merge(again.staff, again.duplicate, again.keeper)).kind, "merged");
  assert.equal((await pauses.apply({ callerId: again.staff, request: { targetPrincipalId: again.duplicate, action: "resume", reason: "Resumed on Access" },
    decide: (snap) => decidePause(again.staff, { targetPrincipalId: again.duplicate, action: "resume", reason: "Resumed on Access" }, snap, [OPS]) })).kind, "resumed");
  assert.deepEqual((await store.read(again.staff, again.keeper))!.from.map((m) => m.state), ["resumed"], "a pause resumed on Access ends the merge");
  assert.equal((await store.merge(again.staff, again.duplicate, again.keeper)).kind, "merged", "and the account can be merged again");
});

test("A02M_CROSS two merges crossing each other cannot both commit", async () => {
  const s = await setup();
  // Both transactions hold their own source before either checks its destination.
  let arrived = 0, release!: () => void;
  const bothIn = new Promise<void>((resolve) => { release = resolve; });
  const crossing = new PostgresPersonMergeStore({ ...store.options, pauses: { apply: (input) => pauses.apply({ ...input,
    within: async (c, pauseId) => { if (++arrived === 2) release(); await bothIn; return input.within!(c, pauseId); } }) } });
  const results = await Promise.allSettled([crossing.merge(s.staff, s.duplicate, s.keeper), crossing.merge(s.admin, s.keeper, s.duplicate)]);
  assert.equal(arrived, 2, "both merges reached the destination check");
  assert.deepEqual(results.map((r) => r.status), ["fulfilled", "fulfilled"], "neither request fails with a raw error");
  const outcomes = results.map((r) => (r as PromiseFulfilledResult<{ kind: string; reason?: string }>).value);
  assert.ok(outcomes.every((o) => o.kind === "merged" || (o.kind === "refused" && (o.reason === "busy" || o.reason === "destination_paused"))), JSON.stringify(outcomes));
  const merged = outcomes.filter((o) => o.kind === "merged").length;
  assert.equal(merged, 1, "exactly one merge commits");
  assert.equal(Number(await live(s.duplicate)) + Number(await live(s.keeper)), 1, "one account paused, never both");
});

test("A02M_CHAIN an account others are merged into is not merged on, so no chain; a cycle is refused as a paused destination", async () => {
  const s = await setup();
  const third = await person([], "Noor Third");
  const merged = await mergeId(store.merge(s.staff, s.duplicate, s.keeper));
  assert.deepEqual(await store.merge(s.staff, s.keeper, third), { kind: "refused", reason: "source_is_destination" }, "no chain");
  assert.deepEqual(await store.merge(s.staff, s.keeper, s.duplicate), { kind: "refused", reason: "destination_paused" }, "no cycle");
  assert.equal(await live(s.keeper), false, "the refused source stays unpaused");
  assert.equal((await store.restore(s.staff, s.duplicate, merged)).kind, "restored");
  assert.equal((await store.merge(s.staff, s.keeper, third)).kind, "merged", "once restored, the account can be merged");
});

// Every single-column reference to principals, counted per account. Merge and restore change only these rows.
const PAUSE_OWNED = new Set(["account_pauses", "person_merges", "grants", "store_manager_access", "access_grant_events", "login_sessions"]);
async function owned(ids: readonly string[]) {
  const refs = (await pool.query<{ tbl: string; col: string }>(`SELECT c.conrelid::regclass::text AS tbl, a.attname AS col FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
     WHERE c.contype = 'f' AND c.confrelid = 'principals'::regclass AND array_length(c.conkey, 1) = 1 ORDER BY 1, 2`)).rows;
  const counts: Record<string, number> = {};
  for (const { tbl, col } of refs) {
    if (PAUSE_OWNED.has(tbl)) continue;
    for (const [i, id] of ids.entries()) counts[`${tbl}.${col}#${i}`] = (await pool.query(`SELECT count(*)::int AS n FROM ${tbl} WHERE ${col} = $1`, [id])).rows[0]!.n as number;
  }
  return { refs: refs.length, counts };
}

test("A02M_HISTORY merge and restore leave the source's work and pay history on the source, and the destination's on the destination", async () => {
  const s = await setup();
  const currency = randomUUID(), storeId = randomUUID(), assignment = randomUUID(), contract = randomUUID();
  await pool.query(`INSERT INTO catalogue_items(id,catalogue_type,name,normalized_name,status,created_by_ref,updated_by_ref,created_at,updated_at)
    VALUES($1,'currency',$2,$2,'active',$3,$3,clock_timestamp(),clock_timestamp())`, [currency, `A02M-${currency}`, REF]);
  await pool.query("INSERT INTO organization_stores (id, org_id, name, location, created_by_ref, updated_by_ref) VALUES ($1, $2, 'Avenues', 'Hall 2', $3, $3)", [storeId, s.company, REF]);
  await pool.query(`INSERT INTO work_assignments (id, person_principal_id, org_id, store_id, contract_resolution, start_date, end_date, source, created_by)
    VALUES ($1, $2, $3, $4, '{}', '2025-01-01', '2025-06-30', 'staff', $5)`, [assignment, s.duplicate, s.company, storeId, s.staff]);
  await pool.query(`INSERT INTO pay_contracts(id,candidate_principal_id,company_org_id,store_id,pay_model,start_date,end_date,currency_id,transfer_cost,auto_generate,status,candidate_hourly_rate,company_hourly_rate,created_at,updated_at)
    VALUES($1,$2,$3,$4,'hourly','2025-01-01','2025-06-30',$5,0,false,'inactive',1,2,clock_timestamp(),clock_timestamp())`, [contract, s.duplicate, s.company, storeId, currency]);
  const before = await owned([s.duplicate, s.keeper]);
  assert.ok(before.refs > 20, "the scan sees the schema's references to people");
  for (const ref of ["work_assignments.person_principal_id#0", "pay_contracts.candidate_principal_id#0", "pay_transfer_lines.person_id#0"]) assert.ok(ref in before.counts, `the scan covers ${ref}`);
  assert.equal(before.counts["work_assignments.person_principal_id#0"], 1, "the source owns an assignment");
  assert.equal(before.counts["pay_contracts.candidate_principal_id#0"], 1, "and a pay contract");
  const merged = await mergeId(store.merge(s.staff, s.duplicate, s.keeper));
  assert.deepEqual(await owned([s.duplicate, s.keeper]), before, "merging moves no row between the accounts");
  assert.equal((await pool.query("SELECT person_principal_id FROM work_assignments WHERE id = $1", [assignment])).rows[0]!.person_principal_id, s.duplicate);
  assert.equal((await pool.query("SELECT candidate_principal_id FROM pay_contracts WHERE id = $1", [contract])).rows[0]!.candidate_principal_id, s.duplicate);
  assert.equal((await store.restore(s.staff, s.duplicate, merged)).kind, "restored");
  assert.deepEqual(await owned([s.duplicate, s.keeper]), before, "restoring moves none either");
  assert.equal((await pool.query("SELECT 1 FROM login_sessions WHERE person_id = $1", [s.duplicate])).rowCount, 0, "restore re-creates no session");
});

test("A02M_STALE a restore form left open from an earlier merge cannot undo a later merge", async () => {
  const s = await setup();
  const first = await mergeId(store.merge(s.staff, s.duplicate, s.keeper));
  // Sara opens the page and sees merge 1; Adel restores it and merges the account again.
  assert.equal((await store.restore(s.admin, s.duplicate, first)).kind, "restored");
  const second = await mergeId(store.merge(s.admin, s.duplicate, s.keeper));
  assert.deepEqual(await store.restore(s.staff, s.duplicate, first), { kind: "refused", reason: "stale_merge" }, "Sara's stale form is refused");
  assert.equal(await live(s.duplicate), true, "the account stays paused");
  assert.deepEqual((await store.read(s.staff, s.duplicate))!.into.map((m) => [m.mergeId, m.state]), [[second, "live"], [first, "undone"]], "the newer merge stays live");
  assert.deepEqual(await store.restore(s.staff, s.duplicate, randomUUID()), { kind: "refused", reason: "stale_merge" }, "an unknown id is refused the same way");
  assert.equal((await store.restore(s.staff, s.duplicate, second)).kind, "restored", "the merge on the page now restores");
});

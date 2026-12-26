import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAccessPausesStore, PostgresAuthzStore, PostgresRecruitImportStore, PostgresRecruitRequestsStore, runMigrations, type RecruitImportRequest } from "@studenthub/db";
import { pipelineAuthority, pipelineLeadDecision, pipelineRecruiterEligible, recruitStaffDecision, requestCreateDecision, requestReadDecision, requestTransitionAllowed, requestTransitionDecision } from "../../recruit/src/index.js";
import { planRequests } from "../../../tools/legacy-import/src/recruit-requests.js";

// Synthetic rows only: every title and text below is invented, and unique per run.
const URL = process.env.DATABASE_URL ?? "";
const OPS = ["root"];
let pool: pg.Pool, store: PostgresRecruitImportStore, authz: PostgresAuthzStore, requests: PostgresRecruitRequestsStore;
let ORG = "", OWNER = "";

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  store = new PostgresRecruitImportStore({ pool, links: null });
  authz = new PostgresAuthzStore(pool);
  await authz.upsertOrganization(createOrganization({ id: "root", name: "StudentHub" }));
  ORG = `rimp-org-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id: ORG, name: `Company ${ORG}`, parentOrgId: "root" }));
  OWNER = `rimp-owner-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id: OWNER, pbuuids: [], email: `${OWNER}@example.invalid` }));
  await authz.grantMany(OWNER, [{ orgId: ORG, role: "org-owner", scope: "self" }]);
  requests = new PostgresRecruitRequestsStore({
    pool,
    createDecision: (r, o, a) => requestCreateDecision(r, o, a, OPS),
    readDecision: (r, o, a) => requestReadDecision(r, o, a, OPS),
    transitionDecision: (r, o, a) => requestTransitionDecision(r, o, a, OPS),
    staffDecision: (r) => recruitStaffDecision(r, OPS),
    transitionAllowed: requestTransitionAllowed,
    managedStores: async () => [], paused: (ids: readonly string[]) => new PostgresAccessPausesStore({ pool }).paused(ids),
    pipelineAuthority: (p, a, r) => pipelineAuthority(p, a, pipelineLeadDecision(r, OPS), pipelineRecruiterEligible(r, OPS)),
  });
});
after(async () => pool.end());

const legacy = (extra: Record<string, unknown> = {}) => ({
  request_uuid: `rq-${randomUUID()}`, company_id: 7, request_position_type: 1, request_position_title: "Import Test Cashier", request_job_description: "Front till\nweekends",
  request_compensation: "3 KWD an hour", request_number_of_employees: 2, request_location: null, request_status: "pending", request_priority: 1, gender: 2,
  request_created_datetime: "2024-03-01 10:00:00", request_updated_datetime: null, ...extra,
});
const planOf = (rows: Record<string, unknown>[]) => planRequests(rows, new Map([["7", ORG]])).requests;
/** Outbox rows on this file's own company only: other suites write theirs concurrently, so a global count would race. */
const OWN_OUTBOX = "SELECT count(*)::int AS n FROM recruit_outbox o JOIN recruit_requests r ON r.id = o.request_id WHERE r.org_id = $1";
const count = async (sql: string, params: unknown[] = []) => (await pool.query<{ n: number }>(sql, params)).rows[0]!.n;

test("RECRUIT_IMPORT_REQUESTS: a planned request is inserted once, company-level, as history; a re-run is unchanged; a changed row is held", async () => {
  const row = legacy();
  const plan = planOf([row]);
  assert.equal(plan.length, 1);
  const outbox = await count(OWN_OUTBOX, [ORG]);
  assert.deepEqual(await store.importRequests(plan), { inserted: 1, unchanged: 0, conflicts: [], refused: [] });
  const { rows } = await pool.query(`SELECT id, org_id, store_id, created_by_principal_id, assigned_recruiter_principal_id, position_title, position_type, headcount, gender, status,
    close_reason, legacy_request_id, legacy_digest, created_at, updated_at FROM recruit_requests WHERE legacy_request_uuid = $1`, [row.request_uuid]);
  assert.equal(rows.length, 1);
  const { id, ...r } = rows[0];
  assert.deepEqual({ ...r, created_at: (r.created_at as Date).toISOString(), updated_at: (r.updated_at as Date).toISOString() }, {
    org_id: ORG, store_id: null, created_by_principal_id: null, assigned_recruiter_principal_id: null, position_title: "Import Test Cashier", position_type: "full_time",
    headcount: 2, gender: "female", status: "open", close_reason: null, legacy_request_id: null, legacy_digest: plan[0]!.digest,
    created_at: "2024-03-01T07:00:00.000Z", updated_at: "2024-03-01T07:00:00.000Z",
  });
  // History: no request activity row, no outbox event.
  assert.equal(await count("SELECT count(*)::int AS n FROM recruit_request_events WHERE request_id = $1", [id]), 0);
  assert.equal(await count(OWN_OUTBOX, [ORG]), outbox);
  // The company reads it, as a company-level request.
  const seen = await requests.get(OWNER, id as string);
  assert.equal(seen?.request.store_id ?? null, null);

  assert.deepEqual(await store.importRequests(plan), { inserted: 0, unchanged: 1, conflicts: [], refused: [] });
  const changed = planOf([{ ...row, request_priority: 5 }]);
  const again = await store.importRequests(changed);
  assert.deepEqual([again.inserted, again.unchanged, again.refused], [0, 0, []]);
  assert.deepEqual(again.conflicts, [{ legacyUuid: row.request_uuid, existingDigest: plan[0]!.digest, incomingDigest: changed[0]!.digest }]);
  assert.equal(await count("SELECT priority AS n FROM recruit_requests WHERE legacy_request_uuid = $1", [row.request_uuid]), 1);
});

test("RECRUIT_IMPORT_REQUESTS_CLOSED: a closed legacy request lands closed with its reason, and stays read-only", async () => {
  const row = legacy({ request_status: "finished_by_recruitment" });
  assert.equal((await store.importRequests(planOf([row]))).inserted, 1);
  const { rows } = await pool.query("SELECT id, status, close_reason FROM recruit_requests WHERE legacy_request_uuid = $1", [row.request_uuid]);
  assert.deepEqual([rows[0].status, rows[0].close_reason], ["closed", "fulfilled"]);
  await assert.rejects(pool.query("UPDATE recruit_requests SET priority = 9 WHERE id = $1", [rows[0].id]), (e: unknown) => (e as { code?: string }).code === "23514");
});

test("RECRUIT_IMPORT_REQUESTS_INVALID: a row the table refuses, or one it could never key, is refused without failing the batch", async () => {
  const [good] = planOf([legacy()]);
  const noOrg: RecruitImportRequest = { ...good!, legacyUuid: `rq-${randomUUID()}`, fields: { ...good!.fields, orgId: `missing-${randomUUID()}` } };
  const badKey: RecruitImportRequest = { ...good!, legacyUuid: " bad key" };
  const badDigest: RecruitImportRequest = { ...good!, legacyUuid: `rq-${randomUUID()}`, digest: "x" };
  const r = await store.importRequests([noOrg, badKey, badDigest, good!]);
  assert.equal(r.inserted, 1);
  const by = (a: { legacyUuid: string }, b: { legacyUuid: string }) => a.legacyUuid.localeCompare(b.legacyUuid);
  assert.deepEqual([...r.refused].sort(by), [{ legacyUuid: " bad key", code: "invalid" }, { legacyUuid: badDigest.legacyUuid, code: "invalid" }, { legacyUuid: noOrg.legacyUuid, code: "invalid" }].sort(by));
  assert.equal(await count("SELECT count(*)::int AS n FROM recruit_requests WHERE legacy_request_uuid = ANY($1)", [[noOrg.legacyUuid, badDigest.legacyUuid]]), 0);
});

test("RECRUIT_IMPORT_REQUESTS_DIGEST: an imported request always carries its digest, a native one never does, and the digest is fixed", async () => {
  const insert = (uuid: string | null, digest: string | null) => pool.query(`INSERT INTO recruit_requests(id, org_id, store_id, position_title, description, compensation_text, position_type, headcount, status, legacy_request_uuid, legacy_digest)
    VALUES($1, $2, NULL, 'x', 'x', 'x', 'full_time', 1, 'open', $3, $4)`, [randomUUID(), ORG, uuid, digest]);
  const check = (e: unknown) => (e as { code?: string }).code === "23514";
  await assert.rejects(insert(`rq-${randomUUID()}`, null), check);
  await assert.rejects(insert(null, "a".repeat(64)), check);
  const row = legacy();
  await store.importRequests(planOf([row]));
  await assert.rejects(pool.query("UPDATE recruit_requests SET legacy_digest = $2 WHERE legacy_request_uuid = $1", [row.request_uuid, "b".repeat(64)]), check);
});

test("RECRUIT_IMPORT_REQUESTS_RECONCILE: the receipt and live parity are separate; a request moved on by the company is edited, another digest is changed", async () => {
  const a = legacy(), b = legacy(), c = legacy(), d = legacy();
  const plan = planOf([a, b, d]);
  await store.importRequests(plan);
  const only = (uuids: string[]) => plan.filter((r) => uuids.includes(r.legacyUuid));
  const ok = await store.reconcileRequests(only([a.request_uuid, b.request_uuid, d.request_uuid]));
  assert.deepEqual([ok.missing, ok.changed, ok.held, ok.edited, ok.archived, ok.present, ok.liveMatchesPlan], [[], [], [], [], [], 3, true]);
  // The company cannot move an imported request on (0462); a write that bypasses the rule still shows in live parity,
  // while the receipt still matches.
  const id = (await pool.query("SELECT id FROM recruit_requests WHERE legacy_request_uuid = $1", [d.request_uuid])).rows[0].id;
  assert.deepEqual(await requests.transition(OWNER, id, "closed", "cancelled"), { kind: "refused", status: "open" });
  const raw = await pool.connect();
  try {
    await raw.query("SET session_replication_role = replica");
    await raw.query("UPDATE recruit_requests SET status = 'closed', close_reason = 'cancelled' WHERE id = $1", [id]);
  } finally { await raw.query("RESET session_replication_role"); raw.release(); }
  const moved = planOf([{ ...b, request_priority: 4 }]);
  const live = await store.reconcileRequests([...only([a.request_uuid, d.request_uuid]), ...moved]);
  assert.deepEqual([live.missing, live.changed, live.edited, live.liveMatchesPlan], [[], [b.request_uuid], [d.request_uuid], false]);
  const r = await store.reconcileRequests(only([a.request_uuid]).concat(planOf([c])), [b.request_uuid, b.request_uuid]);
  assert.deepEqual([r.legacy, r.missing, r.held, r.receiptMatchesPlan, r.liveMatchesPlan], [3, [c.request_uuid], [b.request_uuid], false, false]);
  const refused = (want: string) => (e: unknown) => (e as { code?: string }).code === want && (e as Error).message === want;
  await assert.rejects(store.reconcileRequests([only([a.request_uuid])[0]!, only([a.request_uuid])[0]!]), refused("planned_ref_repeated"));
  await assert.rejects(store.reconcileRequests(only([a.request_uuid]), [a.request_uuid]), refused("planned_ref_reported"));
});

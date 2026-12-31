import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, runMigrations } from "@studenthub/db";
import { PostgresProfileReviewStore } from "@studenthub/db/access";
const PROFILE_REVIEW_PAGE_SIZE = PostgresProfileReviewStore.PAGE_SIZE;

// PD-04: the profile review queue (legacy candidate.approved = 0). Synthetic people and legacy ids only.
const URL = process.env.DATABASE_URL ?? "";
const OPS_ORG = `pd04-ops-${randomUUID()}`;
const REVISION = "0".repeat(40);
let pool: pg.Pool, authz: PostgresAuthzStore, store: PostgresProfileReviewStore;

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  authz = new PostgresAuthzStore(pool);
  await authz.upsertOrganization(createOrganization({ id: OPS_ORG, name: "Operator" }));
  store = new PostgresProfileReviewStore({ pool, staffDecision: (rows) => rows.some((r) => (r.role === "staff" || r.role === "admin") && r.scope === "subtree" && r.org_id === OPS_ORG) });
});
after(async () => pool.end());

async function person(grants: { orgId: string; role: string; scope: "self" | "subtree" }[]) {
  const id = `pd04-person-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [] }));
  await authz.grantMany(id, grants);
  return id;
}
/** A legacy id unique across runs (db rows persist between runs). */
const legacyId = () => `9${String(randomInt(1e9)).padStart(9, "0")}${String(randomInt(1e7)).padStart(7, "0")}`;
/** A unique name, so searches never meet another run's rows. */
const uniqueName = (label: string) => `${label} ${randomUUID().slice(0, 12)}`;
async function snapshot(id: string, name: string | null, nameAr: string | null = null) {
  await pool.query("INSERT INTO legacy_candidate_snapshots (legacy_candidate_id, snapshot, source_revision) VALUES ($1, $2::jsonb, $3)",
    [id, JSON.stringify({ candidate_id: id, candidate_name: name, candidate_name_ar: nameAr }), REVISION]);
}
async function setup() {
  const staff = await person([{ orgId: OPS_ORG, role: "staff", scope: "subtree" }]);
  const admin = await person([{ orgId: OPS_ORG, role: "admin", scope: "subtree" }]);
  const recruiter = await person([{ orgId: OPS_ORG, role: "recruiter", scope: "subtree" }]);
  const staffSelf = await person([{ orgId: OPS_ORG, role: "staff", scope: "self" }]);
  return { staff, admin, recruiter, staffSelf };
}

test("PD04_QUEUE the import queues legacy unapproved candidates once; a re-run changes nothing", async () => {
  const a = legacyId(), b = legacyId();
  const first = await PostgresProfileReviewStore.queueLegacyUnapproved(pool, "run-1", [{ legacyCandidateId: a }, { legacyCandidateId: b }, { legacyCandidateId: a }]);
  assert.deepEqual(first, { queued: 2, alreadyQueued: 0 });
  const again = await PostgresProfileReviewStore.queueLegacyUnapproved(pool, "run-2", [{ legacyCandidateId: a }]);
  assert.deepEqual(again, { queued: 0, alreadyQueued: 1 });
  const run = (await pool.query("SELECT queued_by_run FROM profile_review_queue WHERE legacy_candidate_id = $1", [a])).rows[0];
  assert.equal(run.queued_by_run, "run-1");
  await assert.rejects(PostgresProfileReviewStore.queueLegacyUnapproved(pool, "run-3", [{ legacyCandidateId: "0123" }]), /not canonical/);
  assert.deepEqual(await PostgresProfileReviewStore.queueLegacyUnapproved(pool, "run-4", []), { queued: 0, alreadyQueued: 0 });
});

test("PD04_LIST staff and admin see the open queue with legacy names and the linked person; others see nothing", async () => {
  const s = await setup();
  const name = uniqueName("Hessa");
  const linked = legacyId(), unlinked = legacyId(), arabic = legacyId(), unnamed = legacyId();
  await snapshot(linked, `${name} Linked`);
  await snapshot(unlinked, `${name} Waiting`);
  await snapshot(arabic, null, `${name} عربي`);
  const linkedPerson = await person([]);
  await pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'staff')", [linkedPerson, linked, "a".repeat(64)]);
  await PostgresProfileReviewStore.queueLegacyUnapproved(pool, "run", [linked, unlinked, arabic, unnamed].map((legacyCandidateId) => ({ legacyCandidateId })));

  for (const who of [s.staff, s.admin]) {
    const page = await store.page(who, { q: name, page: 1 });
    assert.ok(page);
    assert.equal(page.total, 3);
    const byId = new Map(page.rows.map((r) => [r.legacyCandidateId, r]));
    assert.equal(byId.get(linked)?.principalId, linkedPerson);
    assert.equal(byId.get(linked)?.name, `${name} Linked`);
    assert.equal(byId.get(unlinked)?.principalId, null);
    assert.equal(byId.get(arabic)?.name, `${name} عربي`, "the Arabic name stands in when there is no English one");
  }
  const one = await store.page(s.staff, { q: unnamed, page: 1 });
  assert.equal(one?.total, 1);
  assert.equal(one?.rows[0]?.name, null, "a queued candidate without a snapshot still shows, with no name");
  for (const who of [s.recruiter, s.staffSelf, "pd04-nobody"]) assert.equal(await store.page(who, { page: 1 }), null);
});

test("PD04_SEARCH a search matches its characters literally, and pages hold PROFILE_REVIEW_PAGE_SIZE rows", async () => {
  const s = await setup();
  const name = uniqueName("Page");
  const ids = Array.from({ length: PROFILE_REVIEW_PAGE_SIZE + 3 }, () => legacyId());
  for (const id of ids) await snapshot(id, `${name} ${id}`);
  await PostgresProfileReviewStore.queueLegacyUnapproved(pool, "run", ids.map((legacyCandidateId) => ({ legacyCandidateId })));
  const first = await store.page(s.staff, { q: name, page: 1 }), second = await store.page(s.staff, { q: name, page: 2 });
  assert.equal(first?.total, ids.length);
  assert.equal(first?.rows.length, PROFILE_REVIEW_PAGE_SIZE);
  assert.equal(second?.rows.length, 3);
  assert.equal(new Set([...first!.rows, ...second!.rows].map((r) => r.legacyCandidateId)).size, ids.length);
  const percent = await store.page(s.staff, { q: `${name.slice(0, 4)}%`, page: 1 });
  assert.equal(percent?.total, 0, "% is not a wildcard");
});

test("PD04_APPROVE an approval takes the candidate out of the queue once, kept with who approved", async () => {
  const s = await setup();
  const id = legacyId(), name = uniqueName("Approve");
  await snapshot(id, name);
  await PostgresProfileReviewStore.queueLegacyUnapproved(pool, "run", [{ legacyCandidateId: id }]);
  const before = (await PostgresProfileReviewStore.counts(pool)).toReview;
  assert.deepEqual(await store.approve(s.recruiter, id), { kind: "not_found" }, "only staff and admin approve");
  assert.deepEqual(await store.approve(s.admin, id), { kind: "approved" });
  assert.deepEqual(await store.approve(s.staff, id), { kind: "already_approved" });
  assert.deepEqual(await store.approve(s.staff, legacyId()), { kind: "not_found" }, "a candidate who was never queued");
  assert.deepEqual(await store.approve(s.staff, "12x"), { kind: "not_found" });
  assert.equal((await store.page(s.staff, { q: name, page: 1 }))?.total, 0);
  const row = (await pool.query("SELECT approved_by FROM profile_review_approvals WHERE legacy_candidate_id = $1", [id])).rows[0];
  assert.equal(row.approved_by, s.admin);
  const counts = await PostgresProfileReviewStore.counts(pool, { from: new Date(Date.now() - 60_000), to: new Date(Date.now() + 60_000) });
  assert.ok(counts.toReview <= before - 1, "the open count drops");
  assert.ok((counts.approvedInPeriod ?? 0) >= 1);
  // A re-run of the import never brings an approved candidate back.
  await PostgresProfileReviewStore.queueLegacyUnapproved(pool, "rerun", [{ legacyCandidateId: id }]);
  assert.equal((await store.page(s.staff, { q: name, page: 1 }))?.total, 0);
});

test("PD04_KEPT the queue and its approvals cannot be changed or deleted", async () => {
  const s = await setup();
  const id = legacyId();
  await PostgresProfileReviewStore.queueLegacyUnapproved(pool, "run", [{ legacyCandidateId: id }]);
  await store.approve(s.staff, id);
  await assert.rejects(pool.query("DELETE FROM profile_review_approvals WHERE legacy_candidate_id = $1", [id]), /kept as written/);
  await assert.rejects(pool.query("UPDATE profile_review_approvals SET approved_by = 'x' WHERE legacy_candidate_id = $1", [id]), /kept as written/);
  await assert.rejects(pool.query("DELETE FROM profile_review_queue WHERE legacy_candidate_id = $1", [id]), /kept as written/);
  await assert.rejects(pool.query("UPDATE profile_review_queue SET queued_by_run = 'x' WHERE legacy_candidate_id = $1", [id]), /kept as written/);
  await assert.rejects(pool.query("INSERT INTO profile_review_approvals (legacy_candidate_id, approved_by) VALUES ($1, 'x')", [legacyId()]), /foreign key/);
});

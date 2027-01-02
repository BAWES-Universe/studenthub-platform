import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, runMigrations } from "@studenthub/db";
import { PostgresStaffCivilExpiryStore } from "@studenthub/db/access";
import { PostgresPersonProfileStore } from "@studenthub/db/profile";
import { PostgresCivilIdReviewStore } from "../src/postgres-civil-id-review-store.js";
import { PostgresPeopleDirectoryStore } from "../src/postgres-people-directory-store.js";
import { PostgresPersonCivilIdStore } from "../src/postgres-person-civil-id-store.js";

// PD-33: staff set a candidate's civil ID expiry (migration 0425) and job search status. Synthetic people only.
const URL = process.env.DATABASE_URL ?? "";
const OPS = `pd33-ops-${randomUUID()}`;
const REF = "a".repeat(64);
let pool: pg.Pool, authz: PostgresAuthzStore, store: PostgresStaffCivilExpiryStore, profiles: PostgresPersonProfileStore;
const staffDecision = (rows: readonly { role: string; scope: string; org_id: string }[]) => rows.some((r) => (r.role === "staff" || r.role === "admin") && r.scope === "subtree" && r.org_id === OPS);

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  authz = new PostgresAuthzStore(pool);
  await authz.upsertOrganization(createOrganization({ id: OPS, name: "Operator" }));
  store = new PostgresStaffCivilExpiryStore({ pool, staffDecision });
  profiles = new PostgresPersonProfileStore({ pool, staffDecision });
});
after(async () => pool.end());

async function person(grants: { orgId: string; role: string; scope: "self" | "subtree" }[], displayName: string) {
  const id = `pd33-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], email: `${id}@example.invalid`, displayName }));
  if (grants.length) await authz.grantMany(id, grants);
  return id;
}
async function setup() {
  const company = `pd33-org-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id: company, name: "Sultan Co", parentOrgId: OPS }));
  const staff = await person([{ orgId: OPS, role: "staff", scope: "subtree" }], "Sara Staff");
  const owner = await person([{ orgId: company, role: "org-owner", scope: "self" }], "Owner");
  const noor = await person([], "Noor");
  return { company, staff, owner, noor };
}
/** A recorded civil ID, as the person's own save leaves it (number fields as stored bytes; none are read here). */
const civil = (id: string, expiry: string | null, needsReview = true) => pool.query(
  "INSERT INTO person_civil_ids (principal_id, country, number_ciphertext, number_hash, key_version, expiry_date, needs_review, revision) VALUES ($1, 'KW', '\\x01'::bytea, $2::bytea, 1, $3::date, $4, 1)",
  [id, randomBytes(32), expiry, needsReview]);
/** The person's own save through the real store (revision: the one their form was read at; 0 for none or released). */
const personSave = async (id: string, revision: number, expiry: string | null, occurredAt = new Date().toISOString()) => {
  const saved = await new PostgresPersonCivilIdStore({ pool }).save({ principalId: id, submissionId: randomUUID(), revision, country: "KW",
    sealed: { ciphertext: Buffer.from("0001xx"), hash: randomBytes(32), keyVersion: 1 }, expiry, changed: ["number", "expiry"], occurredAt });
  assert.equal(saved.ok, true, "the person's save goes through");
  return saved.ok ? saved.record.revision : 0;
};
/** The civil ID's version as a staff form reads it now ("none" when there is no recorded civil ID). */
const ver = async (staff: string, id: string) => { const v = await store.read(staff, id); return v?.kind === "recorded" ? v.version : "none"; };
const kuwaitToday = async () => (await pool.query<{ d: string }>("SELECT ((clock_timestamp() AT TIME ZONE 'Asia/Kuwait')::date)::text AS d")).rows[0]!.d;
const plusDays = (day: string, n: number) => { const d = new Date(`${day}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

test("PD33_EXPIRY staff set and clear a future expiry; number, country and review state stay; each change keeps one row", async () => {
  const s = await setup(), today = await kuwaitToday(), later = plusDays(today, 400);
  await civil(s.noor, "2026-01-01");
  const view = (await store.read(s.staff, s.noor))!;
  assert.equal(view.kind, "recorded"); if (view.kind !== "recorded") return;
  assert.match(view.version, /^1\.\d+$/, "the version is the revision and the write time");
  assert.deepEqual([view.expiry, view.edits], ["2026-01-01", []]);
  const saved = await store.set(s.staff, s.noor, { expiry: later, expectedVersion: view.version });
  assert.equal(saved.kind, "saved"); if (saved.kind !== "saved") return;
  assert.equal(saved.version, await ver(s.staff, s.noor), "the saved version is what the page reads next");
  const row = (await pool.query("SELECT country, number_ciphertext, expiry_date::text AS expiry, needs_review, revision FROM person_civil_ids WHERE principal_id = $1", [s.noor])).rows[0];
  assert.deepEqual(row, { country: "KW", number_ciphertext: Buffer.from([1]), expiry: later, needs_review: true, revision: 2 });
  assert.equal((await store.set(s.staff, s.noor, { expiry: null, expectedVersion: saved.version })).kind, "saved", "a clear");
  const after = (await store.read(s.staff, s.noor))!;
  assert.equal(after.kind, "recorded");
  if (after.kind !== "recorded") return;
  assert.equal(after.expiry, null);
  assert.deepEqual(after.edits.map((e) => [e.before, e.after, e.editedByName]), [[later, null, "Sara Staff"], ["2026-01-01", later, "Sara Staff"]], "newest first");
});

test("PD33_EXPIRY_REFUSE today or a past date, a stale revision, no civil ID and non-staff change nothing", async () => {
  const s = await setup(), today = await kuwaitToday();
  assert.deepEqual(await store.set(s.staff, s.noor, { expiry: plusDays(today, 30), expectedVersion: "0.0" }), { kind: "no_civil_id" });
  assert.deepEqual(await store.read(s.staff, s.noor), { kind: "none", edits: [] });
  await civil(s.noor, null);
  const v1 = await ver(s.staff, s.noor);
  assert.deepEqual(await store.set(s.staff, s.noor, { expiry: today, expectedVersion: v1 }), { kind: "not_future" }, "today is refused, as legacy");
  assert.deepEqual(await store.set(s.staff, s.noor, { expiry: plusDays(today, -1), expectedVersion: v1 }), { kind: "not_future" });
  assert.deepEqual(await store.set(s.staff, s.noor, { expiry: plusDays(today, 30), expectedVersion: "7.0" }), { kind: "stale" });
  assert.deepEqual(await store.set(s.staff, s.noor, { expiry: null, expectedVersion: v1 }), { kind: "unchanged" });
  assert.deepEqual(await store.set(s.owner, s.noor, { expiry: plusDays(today, 30), expectedVersion: v1 }), { kind: "not_found" }, "a company owner");
  assert.equal(await store.read(s.owner, s.noor), null);
  await pool.query("UPDATE person_civil_ids SET released_at = clock_timestamp(), revision = revision + 1 WHERE principal_id = $1", [s.noor]);
  assert.deepEqual(await store.set(s.staff, s.noor, { expiry: plusDays(today, 30), expectedVersion: v1 }), { kind: "no_civil_id" }, "a released civil ID");
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM civil_id_staff_expiry_edits WHERE principal_id = $1", [s.noor])).rows[0]!.n, 0);
  await assert.rejects(store.set(s.staff, s.noor, { expiry: "31/12/2027", expectedVersion: v1 }), /YYYY-MM-DD/);
});

test("PD33_EXPIRY_KEPT expiry edit rows can't be changed or deleted", async () => {
  const s = await setup(), today = await kuwaitToday();
  await civil(s.noor, null);
  await store.set(s.staff, s.noor, { expiry: plusDays(today, 60), expectedVersion: await ver(s.staff, s.noor) });
  await assert.rejects(pool.query("UPDATE civil_id_staff_expiry_edits SET after_expiry = NULL WHERE principal_id = $1", [s.noor]), /kept as written/);
  await assert.rejects(pool.query("DELETE FROM civil_id_staff_expiry_edits WHERE principal_id = $1", [s.noor]), /kept as written/);
});

test("PD33_JOB_STATUS staff can't set not looking while a current or future assignment exists; an ended one doesn't block", async () => {
  const s = await setup();
  const storeId = randomUUID();
  await pool.query("INSERT INTO organization_stores (id, org_id, name, location, created_by_ref, updated_by_ref) VALUES ($1, $2, 'Avenues', 'Hall 2', $3, $3)", [storeId, s.company, REF]);
  assert.deepEqual(await profiles.staffEdit(s.staff, s.noor, { field: "jobSearchStatus", value: "active", baseline: (await profiles.staffRead(s.staff, s.noor))!.fields.jobSearchStatus.baseline }), { kind: "saved" });
  const assignment = randomUUID();
  await pool.query(`INSERT INTO work_assignments (id, person_principal_id, org_id, store_id, contract_resolution, start_date, end_date, source, created_by)
    VALUES ($1, $2, $3, $4, '{}', '2026-01-01', NULL, 'staff', $5)`, [assignment, s.noor, s.company, storeId, s.staff]);
  assert.deepEqual(await profiles.staffEdit(s.staff, s.noor, { field: "jobSearchStatus", value: "not_looking", baseline: (await profiles.staffRead(s.staff, s.noor))!.fields.jobSearchStatus.baseline }), { kind: "assigned" });
  assert.deepEqual(await profiles.staffEdit(s.staff, s.noor, { field: "jobSearchStatus", value: "open_to_offers", baseline: (await profiles.staffRead(s.staff, s.noor))!.fields.jobSearchStatus.baseline }), { kind: "saved" }, "other statuses are fine");
  const ended = await setup();
  const endedStore = randomUUID();
  await pool.query("INSERT INTO organization_stores (id, org_id, name, location, created_by_ref, updated_by_ref) VALUES ($1, $2, 'Avenues', 'Hall 2', $3, $3)", [endedStore, ended.company, REF]);
  await pool.query(`INSERT INTO work_assignments (id, person_principal_id, org_id, store_id, contract_resolution, start_date, end_date, source, created_by)
    VALUES ($1, $2, $3, $4, '{}', '2025-01-01', '2025-06-30', 'staff', $5)`, [randomUUID(), ended.noor, ended.company, endedStore, ended.staff]);
  assert.deepEqual(await profiles.staffEdit(ended.staff, ended.noor, { field: "jobSearchStatus", value: "not_looking", baseline: (await profiles.staffRead(ended.staff, ended.noor))!.fields.jobSearchStatus.baseline }), { kind: "saved" });
});

test("PD33_REVIEW_KEPT a staff expiry edit keeps a confirmed or rejected review decision, through the real readers; a person's own write does not", async () => {
  const reviews = new PostgresCivilIdReviewStore({ pool }), directory = new PostgresPeopleDirectoryStore({ pool });
  const today = await kuwaitToday(), later = plusDays(today, 400);
  const decide = async (subject: string, reviewer: string, decision: "confirmed" | "rejected") => {
    const revision = (await pool.query<{ revision: number }>("SELECT revision FROM person_civil_ids WHERE principal_id = $1", [subject])).rows[0]!.revision;
    assert.deepEqual(await reviews.decide({ subjectPrincipalId: subject, reviewerPrincipalId: reviewer, decision, reason: decision === "rejected" ? "Photo unreadable" : null,
      civilRevision: revision, frontVersion: null, backVersion: null, confirmRef: randomBytes(32).toString("hex") }), { ok: true });
  };
  const civilState = async (id: string) => (await directory.person(id, today))?.civilState;
  for (const [decision, state, expected] of [["confirmed", { state: "checked" }, "checked"], ["rejected", { state: "rejected", reason: "Photo unreadable" }, "rejected"]] as const) {
    const s = await setup();
    await civil(s.noor, plusDays(today, 100));
    await decide(s.noor, s.staff, decision);
    assert.deepEqual(await reviews.stateFor(s.noor), state, `PD33_REVIEW_KEPT ${decision} before`);
    assert.equal(await civilState(s.noor), expected);
    // Two staff expiry edits in a row: the decision stays attached, and nothing goes back to the queue.
    assert.equal((await store.set(s.staff, s.noor, { expiry: later, expectedVersion: await ver(s.staff, s.noor) })).kind, "saved");
    assert.equal((await store.set(s.staff, s.noor, { expiry: plusDays(later, 1), expectedVersion: await ver(s.staff, s.noor) })).kind, "saved");
    assert.deepEqual(await reviews.stateFor(s.noor), state, `PD33_REVIEW_KEPT ${decision} after staff expiry edits`);
    assert.equal(await civilState(s.noor), expected, `PD33_REVIEW_KEPT ${decision} in the people directory`);
    assert.equal((await pool.query("SELECT needs_review FROM person_civil_ids WHERE principal_id = $1", [s.noor])).rows[0]!.needs_review, false, "PD33_REVIEW_KEPT not back in the queue");
    // A later change that isn't a staff expiry edit (here the person re-writes it) detaches the decision, as before.
    const current = (await pool.query<{ revision: number }>("SELECT revision FROM person_civil_ids WHERE principal_id = $1", [s.noor])).rows[0]!.revision;
    await personSave(s.noor, current, plusDays(today, 200));
    await pool.query("UPDATE person_civil_ids SET needs_review = false WHERE principal_id = $1", [s.noor]);
    assert.equal(await reviews.stateFor(s.noor), null, `PD33_REVIEW_KEPT ${decision} a person write is not covered`);
  }
});

test("PD33_REVIEW_RECORDING a staff edit of an earlier recording never keeps a later recording's decision past a person write", async () => {
  const s = await setup(), today = await kuwaitToday(), civilIds = new PostgresPersonCivilIdStore({ pool }), reviews = new PostgresCivilIdReviewStore({ pool });
  await personSave(s.noor, 0, plusDays(today, 100));
  assert.equal((await store.set(s.staff, s.noor, { expiry: plusDays(today, 120), expectedVersion: await ver(s.staff, s.noor) })).kind, "saved", "a staff edit at revision 2");
  await civilIds.release(s.noor, new Date().toISOString());
  assert.equal(await personSave(s.noor, 0, plusDays(today, 100)), 1, "recorded again at revision 1");
  assert.deepEqual(await reviews.decide({ subjectPrincipalId: s.noor, reviewerPrincipalId: s.staff, decision: "confirmed", reason: null,
    civilRevision: 1, frontVersion: null, backVersion: null, confirmRef: randomBytes(32).toString("hex") }), { ok: true });
  assert.deepEqual(await reviews.stateFor(s.noor), { state: "checked" });
  // The person writes it again (revision 2): the earlier recording's staff edit at revision 2 must not carry the decision.
  assert.equal(await personSave(s.noor, 1, plusDays(today, 150)), 2);
  await pool.query("UPDATE person_civil_ids SET needs_review = false WHERE principal_id = $1", [s.noor]);
  assert.equal(await reviews.stateFor(s.noor), null, "PD33_REVIEW_RECORDING the person's write detaches the decision");
  assert.equal((await new PostgresPeopleDirectoryStore({ pool }).person(s.noor, today))?.civilState === "checked", false, "PD33_REVIEW_RECORDING the directory too");
});

test("PD33_VERSION_RACE a release and re-record that commit while a staff save waits on the row lock leave the old form stale", async () => {
  const s = await setup(), today = await kuwaitToday();
  assert.equal(await personSave(s.noor, 0, null), 1);
  const before = await ver(s.staff, s.noor);
  const holder = await pool.connect();
  // Cleanup on any failure: roll the holder back (which lets a waiting save go on), settle the save, then release the
  // holder (dropped if its rollback failed). The save's own client is released by the store.
  let open = false, broken = false;
  let pending: Promise<unknown> | undefined;
  try {
    await holder.query("BEGIN");
    open = true;
    await holder.query("SELECT 1 FROM person_civil_ids WHERE principal_id = $1 FOR UPDATE", [s.noor]);
    pending = store.set(s.staff, s.noor, { expiry: plusDays(today, 30), expectedVersion: before });
    // Wait until the staff save is queued behind the row lock.
    let waiting = false;
    for (let i = 0; i < 200 && !waiting; i += 1) {
      waiting = (await pool.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%FROM person_civil_ids WHERE principal_id = $1%FOR UPDATE%' AND pid <> pg_backend_pid()")).rowCount! > 0;
      if (!waiting) await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(waiting, true, "the staff save waits on the row lock");
    // Released and recorded again in the holder's transaction, the way the person's store writes it (revision 1 again,
    // one more person write event).
    await holder.query("UPDATE person_civil_ids SET released_at = clock_timestamp(), revision = revision + 1 WHERE principal_id = $1", [s.noor]);
    await holder.query("UPDATE person_civil_ids SET released_at = NULL, revision = 1, number_hash = $2::bytea, needs_review = true WHERE principal_id = $1", [s.noor, randomBytes(32)]);
    await holder.query("INSERT INTO person_civil_id_events (principal_id, submission_id, kind, changed, occurred_at) VALUES ($1, $2, 'person_changed', ARRAY['number'], clock_timestamp())", [s.noor, randomUUID()]);
    await holder.query("COMMIT");
    open = false;
    assert.deepEqual(await pending, { kind: "stale" }, "PD33_VERSION_RACE the form read before the release is stale");
  } finally {
    if (open) { try { await holder.query("ROLLBACK"); } catch { broken = true; } }
    if (pending) await Promise.allSettled([pending]);
    holder.release(broken);
  }
  assert.equal((await pool.query("SELECT expiry_date FROM person_civil_ids WHERE principal_id = $1", [s.noor])).rows[0]!.expiry_date, null, "nothing was written");
  assert.notEqual(await ver(s.staff, s.noor), before);
});

test("PD33_VERSION a civil ID released and recorded again through the person's store doesn't match a staff form read before the release", async () => {
  const s = await setup(), today = await kuwaitToday(), civilIds = new PostgresPersonCivilIdStore({ pool });
  // The same write time both times: the version must not lean on the clock.
  const at = new Date().toISOString();
  assert.equal(await personSave(s.noor, 0, null, at), 1);
  const before = await ver(s.staff, s.noor);
  assert.match(before, /^1\.\d+$/);
  await civilIds.release(s.noor, at);
  assert.equal(await ver(s.staff, s.noor), "none", "released");
  assert.equal(await personSave(s.noor, 0, null, at), 1, "recorded again: revision 1 again");
  const again = await ver(s.staff, s.noor);
  assert.match(again, /^1\.\d+$/);
  assert.notEqual(again, before, "PD33_VERSION the same revision, a different version");
  assert.deepEqual(await store.set(s.staff, s.noor, { expiry: plusDays(today, 30), expectedVersion: before }), { kind: "stale" }, "PD33_VERSION the old form is stale");
  const saved = await store.set(s.staff, s.noor, { expiry: plusDays(today, 30), expectedVersion: again });
  assert.equal(saved.kind, "saved");
  // Released and recorded again once more, then staff-edited to the same revision: still no match with either old form.
  await civilIds.release(s.noor, at);
  await personSave(s.noor, 0, null, at);
  const third = await ver(s.staff, s.noor);
  assert.equal((await store.set(s.staff, s.noor, { expiry: plusDays(today, 30), expectedVersion: third })).kind, "saved");
  const now = await ver(s.staff, s.noor);
  assert.match(now, /^2\./);
  assert.notEqual(now, saved.kind === "saved" ? saved.version : "", "PD33_VERSION revision 2 of a later recording is a different version");
  // An edit of an earlier recording never carries a review decision over: the decision at this recording's revision 1
  // is gone with the release, and edits made before it don't count towards this one.
  const edits = (await pool.query<{ revision: number; generation: number }>("SELECT revision, generation FROM civil_id_staff_expiry_edits WHERE principal_id = $1 ORDER BY edited_at", [s.noor])).rows;
  assert.deepEqual(edits, [{ revision: 2, generation: 2 }, { revision: 2, generation: 3 }], "PD33_VERSION each edit keeps the recording it was made on");
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, runMigrations } from "@studenthub/db";
import { PostgresStaffCivilExpiryStore } from "@studenthub/db/access";
import { PostgresPersonProfileStore } from "@studenthub/db/profile";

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
  [id, Buffer.alloc(32, Math.floor(Math.random() * 255)), expiry, needsReview]);
const kuwaitToday = async () => (await pool.query<{ d: string }>("SELECT ((clock_timestamp() AT TIME ZONE 'Asia/Kuwait')::date)::text AS d")).rows[0]!.d;
const plusDays = (day: string, n: number) => { const d = new Date(`${day}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

test("PD33_EXPIRY staff set and clear a future expiry; number, country and review state stay; each change keeps one row", async () => {
  const s = await setup(), today = await kuwaitToday(), later = plusDays(today, 400);
  await civil(s.noor, "2026-01-01");
  const view = (await store.read(s.staff, s.noor))!;
  assert.deepEqual(view, { kind: "recorded", expiry: "2026-01-01", revision: 1, edits: [] });
  assert.deepEqual(await store.set(s.staff, s.noor, { expiry: later, expectedRevision: 1 }), { kind: "saved", revision: 2 });
  const row = (await pool.query("SELECT country, number_ciphertext, expiry_date::text AS expiry, needs_review, revision FROM person_civil_ids WHERE principal_id = $1", [s.noor])).rows[0];
  assert.deepEqual(row, { country: "KW", number_ciphertext: Buffer.from([1]), expiry: later, needs_review: true, revision: 2 });
  assert.deepEqual(await store.set(s.staff, s.noor, { expiry: null, expectedRevision: 2 }), { kind: "saved", revision: 3 }, "a clear");
  const after = (await store.read(s.staff, s.noor))!;
  assert.equal(after.kind, "recorded");
  if (after.kind !== "recorded") return;
  assert.equal(after.expiry, null);
  assert.deepEqual(after.edits.map((e) => [e.before, e.after, e.editedByName]), [[later, null, "Sara Staff"], ["2026-01-01", later, "Sara Staff"]], "newest first");
});

test("PD33_EXPIRY_REFUSE today or a past date, a stale revision, no civil ID and non-staff change nothing", async () => {
  const s = await setup(), today = await kuwaitToday();
  assert.deepEqual(await store.set(s.staff, s.noor, { expiry: plusDays(today, 30), expectedRevision: 0 }), { kind: "no_civil_id" });
  assert.deepEqual(await store.read(s.staff, s.noor), { kind: "none", edits: [] });
  await civil(s.noor, null);
  assert.deepEqual(await store.set(s.staff, s.noor, { expiry: today, expectedRevision: 1 }), { kind: "not_future" }, "today is refused, as legacy");
  assert.deepEqual(await store.set(s.staff, s.noor, { expiry: plusDays(today, -1), expectedRevision: 1 }), { kind: "not_future" });
  assert.deepEqual(await store.set(s.staff, s.noor, { expiry: plusDays(today, 30), expectedRevision: 7 }), { kind: "stale" });
  assert.deepEqual(await store.set(s.staff, s.noor, { expiry: null, expectedRevision: 1 }), { kind: "unchanged" });
  assert.deepEqual(await store.set(s.owner, s.noor, { expiry: plusDays(today, 30), expectedRevision: 1 }), { kind: "not_found" }, "a company owner");
  assert.equal(await store.read(s.owner, s.noor), null);
  await pool.query("UPDATE person_civil_ids SET released_at = clock_timestamp(), revision = revision + 1 WHERE principal_id = $1", [s.noor]);
  assert.deepEqual(await store.set(s.staff, s.noor, { expiry: plusDays(today, 30), expectedRevision: 2 }), { kind: "no_civil_id" }, "a released civil ID");
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM civil_id_staff_expiry_edits WHERE principal_id = $1", [s.noor])).rows[0]!.n, 0);
  await assert.rejects(store.set(s.staff, s.noor, { expiry: "31/12/2027", expectedRevision: 2 }), /YYYY-MM-DD/);
});

test("PD33_EXPIRY_KEPT expiry edit rows can't be changed or deleted", async () => {
  const s = await setup(), today = await kuwaitToday();
  await civil(s.noor, null);
  await store.set(s.staff, s.noor, { expiry: plusDays(today, 60), expectedRevision: 1 });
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

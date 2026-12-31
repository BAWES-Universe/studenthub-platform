import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, runMigrations } from "@studenthub/db";
import { PostgresPersonProfileStore } from "@studenthub/db/profile";

// PD-31: staff edit a person's profile fields (migration 0423). Synthetic people only.
const URL = process.env.DATABASE_URL ?? "";
const OPS_ORG = `pd31-ops-${randomUUID()}`;
const ACTOR = "a".repeat(64), NOW = "2026-12-31T00:00:00.000Z";
let pool: pg.Pool, authz: PostgresAuthzStore, store: PostgresPersonProfileStore, kuwait: string;

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  authz = new PostgresAuthzStore(pool);
  await authz.upsertOrganization(createOrganization({ id: OPS_ORG, name: "Operator" }));
  store = new PostgresPersonProfileStore({ pool, staffDecision: (rows) => rows.some((r) => (r.role === "staff" || r.role === "admin") && r.scope === "subtree" && r.org_id === OPS_ORG) });
  kuwait = (await pool.query("SELECT id::text FROM catalogue_items WHERE catalogue_type='country' AND code='KW' AND status='active' LIMIT 1")).rows[0]?.id;
  if (!kuwait) {
    kuwait = randomUUID();
    await pool.query(`INSERT INTO catalogue_items(id,catalogue_type,name,normalized_name,code,status,created_by_ref,updated_by_ref,created_at,updated_at)
      VALUES($1,'country','Kuwait','kuwait','KW','active',$2,$2,$3,$3)`, [kuwait, ACTOR, NOW]);
  }
});
after(async () => pool.end());

async function person(grants: { orgId: string; role: string; scope: "self" | "subtree" }[], displayName?: string) {
  const id = `pd31-person-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], email: `${id}@example.invalid`, ...(displayName ? { displayName } : {}) }));
  await authz.grantMany(id, grants);
  return id;
}
async function setup() {
  const company = `pd31-org-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id: company, name: "Sultan Co", parentOrgId: OPS_ORG }));
  const staff = await person([{ orgId: OPS_ORG, role: "staff", scope: "subtree" }], "Sara Staff");
  const admin = await person([{ orgId: OPS_ORG, role: "admin", scope: "subtree" }], "Adel Admin");
  const recruiter = await person([{ orgId: OPS_ORG, role: "recruiter", scope: "subtree" }]);
  const owner = await person([{ orgId: company, role: "org-owner", scope: "self" }]);
  const noor = await person([{ orgId: OPS_ORG, role: "candidate", scope: "self" }], "Noor");
  return { staff, admin, recruiter, owner, noor };
}
const edits = async (id: string) => (await pool.query("SELECT field, before_value, after_value, edited_by FROM person_profile_staff_edits WHERE principal_id=$1 ORDER BY edited_at, id", [id])).rows;
const phone = () => `+9655${String(Math.floor(Math.random() * 1e7)).padStart(7, "0")}`;

test("PD31_EDIT staff and admin set and clear fields; each change keeps one row with before, after and who", async () => {
  const s = await setup();
  assert.deepEqual(await store.staffEdit(s.staff, s.noor, { field: "displayName", value: "Noor Al-Sabah", expectedBefore: null }), { kind: "saved" });
  assert.deepEqual(await store.staffEdit(s.admin, s.noor, { field: "displayName", value: "Noor Al Sabah", expectedBefore: "Noor Al-Sabah" }), { kind: "saved" });
  assert.deepEqual(await store.staffEdit(s.staff, s.noor, { field: "birthDate", value: "2001-05-04", expectedBefore: null }), { kind: "saved" });
  assert.deepEqual(await store.staffEdit(s.staff, s.noor, { field: "drivingLicence", value: "true", expectedBefore: null }), { kind: "saved" });
  assert.deepEqual(await store.staffEdit(s.staff, s.noor, { field: "jobSearchStatus", value: "open_to_offers", expectedBefore: null }), { kind: "saved" });
  assert.deepEqual(await store.staffEdit(s.staff, s.noor, { field: "objective", value: "Retail work", expectedBefore: null }), { kind: "saved" });
  assert.deepEqual(await store.staffEdit(s.staff, s.noor, { field: "objective", value: "", expectedBefore: "Retail work" }), { kind: "saved" }, "a clear");
  const view = (await store.staffRead(s.staff, s.noor))!;
  assert.equal(view.values.displayName, "Noor Al Sabah");
  assert.equal(view.values.birthDate, "2001-05-04");
  assert.equal(view.values.drivingLicence, "true");
  assert.equal(view.values.jobSearchStatus, "open_to_offers");
  assert.equal(view.values.objective, null);
  assert.deepEqual(await edits(s.noor), [
    { field: "displayName", before_value: null, after_value: "Noor Al-Sabah", edited_by: s.staff },
    { field: "displayName", before_value: "Noor Al-Sabah", after_value: "Noor Al Sabah", edited_by: s.admin },
    { field: "birthDate", before_value: null, after_value: "2001-05-04", edited_by: s.staff },
    { field: "drivingLicence", before_value: null, after_value: "true", edited_by: s.staff },
    { field: "jobSearchStatus", before_value: null, after_value: "open_to_offers", edited_by: s.staff },
    { field: "objective", before_value: null, after_value: "Retail work", edited_by: s.staff },
    { field: "objective", before_value: "Retail work", after_value: null, edited_by: s.staff },
  ]);
  assert.deepEqual(view.edits.slice(0, 2).map((e) => [e.field, e.after]), [["objective", null], ["objective", "Retail work"]], "newest first");
  assert.ok(view.edits.some((e) => e.editedByName === "Adel Admin"), "the editor's name");
});

test("PD31_REFUSE nobody but operator staff or admin reads or edits; an unknown person is not found", async () => {
  const s = await setup();
  for (const actor of [s.recruiter, s.owner, s.noor]) {
    assert.equal(await store.staffRead(actor, s.noor), null);
    assert.deepEqual(await store.staffEdit(actor, s.noor, { field: "displayName", value: "Noor Al-Sabah", expectedBefore: null }), { kind: "not_found" });
  }
  assert.deepEqual(await store.staffEdit(s.staff, `pd31-missing-${randomUUID()}`, { field: "displayName", value: "Noor Al-Sabah", expectedBefore: null }), { kind: "not_found" });
  const unconfigured = new PostgresPersonProfileStore({ pool });
  assert.equal(await unconfigured.staffRead(s.staff, s.noor), null, "no staff decision means nobody");
  assert.deepEqual(await edits(s.noor), []);
});

test("PD31_STALE a value changed since the form was read is refused; the same value is unchanged; no row either way", async () => {
  const s = await setup();
  await store.staffEdit(s.staff, s.noor, { field: "preferredTime", value: "Evenings", expectedBefore: null });
  assert.deepEqual(await store.staffEdit(s.admin, s.noor, { field: "preferredTime", value: "Mornings", expectedBefore: null }), { kind: "stale" });
  assert.deepEqual(await store.staffEdit(s.admin, s.noor, { field: "preferredTime", value: "Evenings", expectedBefore: "Evenings" }), { kind: "unchanged" });
  assert.equal((await store.staffRead(s.staff, s.noor))!.values.preferredTime, "Evenings");
  assert.equal((await edits(s.noor)).length, 1);
});

test("PD31_RULES a phone or handle another person uses is taken; a missing catalogue choice is invalid; Kuwaiti mother follows nationality", async () => {
  const s = await setup(), other = await person([{ orgId: OPS_ORG, role: "candidate", scope: "self" }], "Other");
  const shared = phone();
  assert.deepEqual(await store.staffEdit(s.staff, other, { field: "phone", value: shared, expectedBefore: null }), { kind: "saved" });
  assert.deepEqual(await store.staffEdit(s.staff, s.noor, { field: "phone", value: shared, expectedBefore: null }), { kind: "taken" });
  assert.deepEqual(await store.staffEdit(s.staff, s.noor, { field: "nationality", value: randomUUID(), expectedBefore: null }), { kind: "invalid" });
  assert.deepEqual(await store.staffEdit(s.staff, s.noor, { field: "kuwaitiMother", value: "true", expectedBefore: null }), { kind: "saved" });
  assert.deepEqual(await store.staffEdit(s.staff, s.noor, { field: "nationality", value: kuwait, expectedBefore: null }), { kind: "saved" });
  const view = (await store.staffRead(s.staff, s.noor))!;
  assert.equal(view.values.nationality, kuwait);
  assert.equal(view.values.kuwaitiMother, null, "a Kuwaiti nationality clears the answer");
  assert.deepEqual(await store.staffEdit(s.staff, s.noor, { field: "kuwaitiMother", value: "false", expectedBefore: null }), { kind: "invalid" });
  assert.deepEqual((await edits(s.noor)).map((e) => [e.field, e.before_value, e.after_value]), [["kuwaitiMother", null, "true"], ["nationality", null, kuwait], ["kuwaitiMother", "true", null]], "the cleared answer is its own row");
  assert.equal((await store.staffRead(s.staff, s.noor))!.values.phone, null, "the taken phone wrote nothing");
});

test("PD31_KEPT staff edit rows can't be changed or deleted, and go only with the person", async () => {
  const s = await setup();
  await store.staffEdit(s.staff, s.noor, { field: "intro", value: "Hello", expectedBefore: null });
  await assert.rejects(pool.query("UPDATE person_profile_staff_edits SET after_value='x' WHERE principal_id=$1", [s.noor]), /kept as written/);
  await assert.rejects(pool.query("DELETE FROM person_profile_staff_edits WHERE principal_id=$1", [s.noor]), /kept as written/);
  await assert.rejects(pool.query("INSERT INTO person_profile_staff_edits (id, principal_id, field, before_value, after_value, edited_by) VALUES ($1,$2,'intro','a','a',$3)", [randomUUID(), s.noor, s.staff]), /check/i, "a no-op row is refused");
  await assert.rejects(pool.query("INSERT INTO person_profile_staff_edits (id, principal_id, field, before_value, after_value, edited_by) VALUES ($1,$2,'email',null,'a',$3)", [randomUUID(), s.noor, s.staff]), /check/i, "only profile fields");
  assert.equal((await edits(s.noor)).length, 1);
  await pool.query("DELETE FROM grants WHERE principal_id=$1", [s.noor]);
  await pool.query("DELETE FROM principals WHERE id=$1", [s.noor]);
  assert.deepEqual(await edits(s.noor), [], "cascade with the principal");
});

test("PD31_SHOWN the person's own profile read marks a field whose latest write was a staff edit, until the person writes it again", async () => {
  const s = await setup();
  await store.staffEdit(s.staff, s.noor, { field: "preferredTime", value: "Evenings", expectedBefore: null });
  await store.staffEdit(s.staff, s.noor, { field: "birthDate", value: "2001-05-04", expectedBefore: null });
  const own = (await store.readOwnPreferences(s.noor)) as Record<string, { value: unknown; editedBy?: string }>;
  assert.equal(own.preferredTime?.value, "Evenings");
  assert.equal(own.preferredTime?.editedBy, "staff", "a staff write is marked");
  assert.equal(own.birthDate?.editedBy, "staff");
  // The person's own write afterwards is theirs again (the same column write the self-edit commit makes).
  await pool.query("UPDATE person_profiles SET preferred_time='Mornings', preferred_time_written_at=clock_timestamp() WHERE principal_id=$1", [s.noor]);
  const again = (await store.readOwnPreferences(s.noor)) as Record<string, { value: unknown; editedBy?: string }>;
  assert.equal(again.preferredTime?.value, "Mornings");
  assert.equal(again.preferredTime?.editedBy, undefined, "a later write by the person is not marked");
  assert.equal(again.birthDate?.editedBy, "staff");
});

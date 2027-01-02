import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, runMigrations } from "@studenthub/db";
import { PostgresPersonProfileStore } from "@studenthub/db/profile";
import { InMemoryApprovedProfileAdapter, OwnProfileRepository, SYNTHETIC_PROFILE_FIXTURES, createPersonImportedFallbackReader } from "@studenthub/profile";
import { profileDocument, type BrowserLoginApplication } from "../../../apps/gateway/src/web-ui.js";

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
/** The field's baseline as staff read it now (a form just opened); "none" when the person is not readable. */
const base = async (id: string, field: string) => (await store.staffRead((await staffReader()), id))?.fields[field as "objective"].baseline ?? "none";
let reader: string | undefined;
const staffReader = async () => reader ??= await person([{ orgId: OPS_ORG, role: "staff", scope: "subtree" }], "Reader");
const edits = async (id: string) => (await pool.query("SELECT field, before_value, after_value, edited_by FROM person_profile_staff_edits WHERE principal_id=$1 ORDER BY edited_at, id", [id])).rows;
const phone = () => `+9655${String(Math.floor(Math.random() * 1e7)).padStart(7, "0")}`;

test("PD31_EDIT staff and admin set and clear fields; each change keeps one row with before, after and who", async () => {
  const s = await setup();
  assert.deepEqual(await store.staffEdit(s.staff, s.noor, { field: "displayName", value: "Noor Al-Sabah", baseline: await base(s.noor, "displayName") }), { kind: "saved" });
  assert.deepEqual(await store.staffEdit(s.admin, s.noor, { field: "displayName", value: "Noor Al Sabah", baseline: await base(s.noor, "displayName") }), { kind: "saved" });
  assert.deepEqual(await store.staffEdit(s.staff, s.noor, { field: "birthDate", value: "2001-05-04", baseline: await base(s.noor, "birthDate") }), { kind: "saved" });
  assert.deepEqual(await store.staffEdit(s.staff, s.noor, { field: "drivingLicence", value: "true", baseline: await base(s.noor, "drivingLicence") }), { kind: "saved" });
  assert.deepEqual(await store.staffEdit(s.staff, s.noor, { field: "jobSearchStatus", value: "open_to_offers", baseline: await base(s.noor, "jobSearchStatus") }), { kind: "saved" });
  assert.deepEqual(await store.staffEdit(s.staff, s.noor, { field: "objective", value: "Retail work", baseline: await base(s.noor, "objective") }), { kind: "saved" });
  assert.deepEqual(await store.staffEdit(s.staff, s.noor, { field: "objective", value: "", baseline: await base(s.noor, "objective") }), { kind: "saved" }, "a clear");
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
    assert.deepEqual(await store.staffEdit(actor, s.noor, { field: "displayName", value: "Noor Al-Sabah", baseline: await base(s.noor, "displayName") }), { kind: "not_found" });
  }
  assert.deepEqual(await store.staffEdit(s.staff, `pd31-missing-${randomUUID()}`, { field: "displayName", value: "Noor Al-Sabah", baseline: await base(`pd31-missing-${randomUUID()}`, "displayName") }), { kind: "not_found" });
  const unconfigured = new PostgresPersonProfileStore({ pool });
  assert.equal(await unconfigured.staffRead(s.staff, s.noor), null, "no staff decision means nobody");
  assert.deepEqual(await edits(s.noor), []);
});

test("PD31_STALE a value changed since the form was read is refused; the same value is unchanged; no row either way", async () => {
  const s = await setup();
  const old = await base(s.noor, "preferredTime");
  await store.staffEdit(s.staff, s.noor, { field: "preferredTime", value: "Evenings", baseline: old });
  assert.deepEqual(await store.staffEdit(s.admin, s.noor, { field: "preferredTime", value: "Mornings", baseline: old }), { kind: "stale" });
  assert.deepEqual(await store.staffEdit(s.admin, s.noor, { field: "preferredTime", value: "Evenings", baseline: await base(s.noor, "preferredTime") }), { kind: "unchanged" });
  assert.equal((await store.staffRead(s.staff, s.noor))!.values.preferredTime, "Evenings");
  assert.equal((await edits(s.noor)).length, 1);
});

test("PD31_RULES a phone or handle another person uses is taken; a missing catalogue choice is invalid; Kuwaiti mother follows nationality", async () => {
  const s = await setup(), other = await person([{ orgId: OPS_ORG, role: "candidate", scope: "self" }], "Other");
  const shared = phone();
  assert.deepEqual(await store.staffEdit(s.staff, other, { field: "phone", value: shared, baseline: await base(other, "phone") }), { kind: "saved" });
  assert.deepEqual(await store.staffEdit(s.staff, s.noor, { field: "phone", value: shared, baseline: await base(s.noor, "phone") }), { kind: "taken" });
  assert.deepEqual(await store.staffEdit(s.staff, s.noor, { field: "nationality", value: randomUUID(), baseline: await base(s.noor, "nationality") }), { kind: "invalid" });
  assert.deepEqual(await store.staffEdit(s.staff, s.noor, { field: "kuwaitiMother", value: "true", baseline: await base(s.noor, "kuwaitiMother") }), { kind: "saved" });
  assert.deepEqual(await store.staffEdit(s.staff, s.noor, { field: "nationality", value: kuwait, baseline: await base(s.noor, "nationality") }), { kind: "saved" });
  const view = (await store.staffRead(s.staff, s.noor))!;
  assert.equal(view.values.nationality, kuwait);
  assert.equal(view.values.kuwaitiMother, null, "a Kuwaiti nationality clears the answer");
  assert.deepEqual(await store.staffEdit(s.staff, s.noor, { field: "kuwaitiMother", value: "false", baseline: await base(s.noor, "kuwaitiMother") }), { kind: "invalid" });
  assert.deepEqual((await edits(s.noor)).map((e) => [e.field, e.before_value, e.after_value]), [["kuwaitiMother", null, "true"], ["nationality", null, kuwait], ["kuwaitiMother", "true", null]], "the cleared answer is its own row");
  assert.equal((await store.staffRead(s.staff, s.noor))!.values.phone, null, "the taken phone wrote nothing");
  // The dependent clear keeps a write time: the staff page shows it cleared, the person's own page names staff.
  assert.deepEqual([view.fields.kuwaitiMother.held, view.fields.kuwaitiMother.value], [true, null], "PD31_RULES the cleared answer is held as a clear");
  const own = (await store.readOwnPreferences(s.noor)) as Record<string, { value: unknown; editedBy?: string }>;
  assert.deepEqual([own.kuwaitiMother?.value, own.kuwaitiMother?.editedBy], [null, "staff"], "PD31_RULES the person's page shows the answer cleared by staff");
});

test("PD31_LOCK_ORDER a staff edit takes the person lock before the principal row, so it can't deadlock with a registration-style writer", async () => {
  const s = await setup();
  const writer = await pool.connect();
  try {
    // A writer that, like registration, takes the person's principal lock and then writes the principal row.
    await writer.query("BEGIN");
    await writer.query("SET LOCAL lock_timeout = '5s'");
    await writer.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 5959))", [s.noor]);
    const edit = store.staffEdit(s.staff, s.noor, { field: "preferredTime", value: "Mornings", baseline: await base(s.noor, "preferredTime") });
    await new Promise((r) => setTimeout(r, 300));
    await writer.query("UPDATE principals SET display_name = display_name WHERE id = $1", [s.noor]);
    await writer.query("COMMIT");
    assert.deepEqual(await edit, { kind: "saved" }, "PD31_LOCK_ORDER the edit waits for the writer, then saves");
  } finally { try { await writer.query("ROLLBACK"); } catch {} writer.release(); }
});

test("PD31_KEPT staff edit rows can't be changed or deleted, and go only with the person", async () => {
  const s = await setup();
  await store.staffEdit(s.staff, s.noor, { field: "intro", value: "Hello", baseline: await base(s.noor, "intro") });
  await assert.rejects(pool.query("UPDATE person_profile_staff_edits SET after_value='x' WHERE principal_id=$1", [s.noor]), /kept as written/);
  await assert.rejects(pool.query("DELETE FROM person_profile_staff_edits WHERE principal_id=$1", [s.noor]), /kept as written/);
  await assert.rejects(pool.query("INSERT INTO person_profile_staff_edits (id, principal_id, field, before_value, before_source, after_value, edited_by) VALUES ($1,$2,'intro','a','platform','a',$3)", [randomUUID(), s.noor, s.staff]), /check/i, "a no-op row is refused");
  await assert.rejects(pool.query("INSERT INTO person_profile_staff_edits (id, principal_id, field, before_value, before_source, after_value, edited_by) VALUES ($1,$2,'email',null,'platform','a',$3)", [randomUUID(), s.noor, s.staff]), /check/i, "only profile fields");
  assert.equal((await edits(s.noor)).length, 1);
  await pool.query("DELETE FROM grants WHERE principal_id=$1", [s.noor]);
  await pool.query("DELETE FROM principals WHERE id=$1", [s.noor]);
  assert.deepEqual(await edits(s.noor), [], "cascade with the principal");
});

test("PD31_SHOWN the person's own profile read marks a field whose latest write was a staff edit, until the person writes it again", async () => {
  const s = await setup();
  await store.staffEdit(s.staff, s.noor, { field: "preferredTime", value: "Evenings", baseline: await base(s.noor, "preferredTime") });
  await store.staffEdit(s.staff, s.noor, { field: "birthDate", value: "2001-05-04", baseline: await base(s.noor, "birthDate") });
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

test("PD31_IMPORTED staff clear an imported-only objective: both pages show it cleared by staff; again is unchanged; a changed import is stale", async () => {
  const s = await setup();
  const candidateRef = `candidate-${s.noor}`;
  let row: Record<string, unknown> = { ...SYNTHETIC_PROFILE_FIXTURES.populated };
  const source = { resolveLink: async (principal: string) => principal === s.noor ? { kind: "linked" as const, candidateRef } : { kind: "unconfigured" as const }, readCandidate: async () => row };
  const linked = new PostgresPersonProfileStore({ pool, staffDecision: (rows) => rows.some((r) => (r.role === "staff" || r.role === "admin") && r.scope === "subtree" && r.org_id === OPS_ORG),
    staffImported: createPersonImportedFallbackReader({ source, today: () => "2026-10-30" }) });
  const imported = String(SYNTHETIC_PROFILE_FIXTURES.populated.candidate_objective);
  const first = (await linked.staffRead(s.staff, s.noor))!.fields.objective;
  assert.deepEqual([first.held, first.value, first.imported?.value, first.imported?.sourceField], [false, null, imported, "candidate_objective"], "PD31_IMPORTED staff see the imported value");
  // A concurrent change to the imported baseline is refused, not overwritten.
  row = { ...row, candidate_objective: "Changed in legacy meanwhile" };
  assert.deepEqual(await linked.staffEdit(s.staff, s.noor, { field: "objective", value: "", baseline: first.baseline }), { kind: "stale" }, "PD31_IMPORTED a changed import is stale");
  assert.equal((await edits(s.noor)).length, 0);
  row = { ...SYNTHETIC_PROFILE_FIXTURES.populated };
  assert.deepEqual(await linked.staffEdit(s.staff, s.noor, { field: "objective", value: "", baseline: first.baseline }), { kind: "saved" }, "PD31_IMPORTED the clear is saved");
  assert.deepEqual((await pool.query("SELECT before_value, before_source, after_value, edited_by FROM person_profile_staff_edits WHERE principal_id=$1", [s.noor])).rows,
    [{ before_value: imported, before_source: "imported", after_value: null, edited_by: s.staff }], "PD31_IMPORTED kept as imported value -> cleared");
  const after = (await linked.staffRead(s.staff, s.noor))!;
  assert.deepEqual([after.fields.objective.held, after.fields.objective.value, after.fields.objective.imported], [true, null, null], "PD31_IMPORTED staff now see it cleared");
  assert.equal(after.edits[0]!.beforeSource, "imported");
  assert.deepEqual(await linked.staffEdit(s.admin, s.noor, { field: "objective", value: "", baseline: after.fields.objective.baseline }), { kind: "unchanged" }, "PD31_IMPORTED clearing again is unchanged");
  assert.equal((await edits(s.noor)).length, 1);
  // The person's own page: cleared, with staff provenance, and the imported value no longer shows.
  const profiles = new OwnProfileRepository({ principals: authz, source: new InMemoryApprovedProfileAdapter({ links: [{ principalId: s.noor, candidateRef }], rows: new Map([[candidateRef, SYNTHETIC_PROFILE_FIXTURES.populated]]) }),
    preferences: linked as never, today: () => "2026-10-30" });
  const found = await profiles.readOwn({ requesterPrincipalId: s.noor, targetPersonId: s.noor });
  assert.equal(found.kind, "found"); if (found.kind !== "found") return;
  const objective = found.profile.fields.objective as { state: string; freshness: { kind: string; editedBy?: string } };
  assert.deepEqual([objective.state, objective.freshness.editedBy], ["unavailable", "staff"], "PD31_IMPORTED own profile: cleared by staff");
  const html = (await profileDocument({ status: 200, body: found.profile }, { profileEdit: {} } as BrowserLoginApplication)).html;
  assert.doesNotMatch(html, new RegExp(imported), "PD31_IMPORTED the imported objective no longer shows");
  assert.match(html, /class="p-provenance"[^]*?(Updated by StudentHub staff on|آخر تحديث من فريق StudentHub في)/, "PD31_IMPORTED own page names staff");
  // Nothing imported and nothing held: clearing is unchanged, and no row is kept.
  const plain = (await linked.staffRead(s.staff, s.noor))!.fields.handle;
  assert.deepEqual([plain.held, plain.value, plain.imported], [false, null, null], "PD31_IMPORTED the handle has nothing imported and nothing held");
  const rowsBefore = (await edits(s.noor)).length;
  assert.deepEqual(await linked.staffEdit(s.staff, s.noor, { field: "handle", value: "", baseline: plain.baseline }), { kind: "unchanged" }, "PD31_IMPORTED clearing an empty field is unchanged");
  assert.equal((await edits(s.noor)).length, rowsBefore, "PD31_IMPORTED and keeps no row");
  assert.equal((await linked.staffRead(s.staff, s.noor))!.fields.handle.held, false, "PD31_IMPORTED and holds nothing");
  await assert.rejects(pool.query("INSERT INTO person_profile_staff_edits (id, principal_id, field, before_value, before_source, after_value, edited_by) VALUES ($1,$2,'objective',NULL,'imported','x',$3)", [randomUUID(), s.noor, s.staff]), /check/i, "PD31_IMPORTED an imported before needs a value");
});

test("PD31_RETIRED a saved university retired from the catalogue still reads by name; it is no longer offered as a choice", async () => {
  const s = await setup(), uni = randomUUID(), name = `Retired College ${uni.slice(0, 8)}`;
  await pool.query(`INSERT INTO catalogue_items(id,catalogue_type,name,normalized_name,code,status,created_by_ref,updated_by_ref,created_at,updated_at)
    VALUES($1,'university',$2,$3,NULL,'active',$4,$4,$5,$5)`, [uni, name, name.toLowerCase(), ACTOR, NOW]);
  assert.deepEqual(await store.staffEdit(s.staff, s.noor, { field: "university", value: uni, baseline: await base(s.noor, "university") }), { kind: "saved" });
  await pool.query("UPDATE catalogue_items SET status='deleted', deleted_at=now() WHERE id=$1", [uni]);
  const view = (await store.staffRead(s.staff, s.noor))!;
  assert.equal(view.values.university, uni);
  assert.equal(view.labels?.[uni], name, "PD31_RETIRED the held value and its history resolve to the name");
  assert.ok(!(await store.readOriginChoices()).universities.some((u) => u.id === uni), "PD31_RETIRED choices stay active-only");
});

test("PD31_MOTHER_KEPT a staff clear of Kuwaiti mother keeps its write time when nationality then becomes Kuwaiti; no null-to-null row", async () => {
  const s = await setup();
  assert.deepEqual(await store.staffEdit(s.staff, s.noor, { field: "kuwaitiMother", value: "true", baseline: await base(s.noor, "kuwaitiMother") }), { kind: "saved" });
  assert.deepEqual(await store.staffEdit(s.staff, s.noor, { field: "kuwaitiMother", value: "", baseline: await base(s.noor, "kuwaitiMother") }), { kind: "saved" });
  const at = (await pool.query("SELECT kuwaiti_mother_written_at AS at FROM person_profiles WHERE principal_id=$1", [s.noor])).rows[0].at as Date;
  assert.ok(at instanceof Date, "the clear is held");
  assert.deepEqual(await store.staffEdit(s.staff, s.noor, { field: "nationality", value: kuwait, baseline: await base(s.noor, "nationality") }), { kind: "saved" });
  const after = (await pool.query("SELECT kuwaiti_mother, kuwaiti_mother_written_at AS at FROM person_profiles WHERE principal_id=$1", [s.noor])).rows[0];
  assert.deepEqual([after.kuwaiti_mother, (after.at as Date | null)?.toISOString()], [null, at.toISOString()], "PD31_MOTHER_KEPT the held clear keeps its time");
  assert.deepEqual((await edits(s.noor)).map((e) => [e.field, e.before_value, e.after_value]), [["kuwaitiMother", null, "true"], ["kuwaitiMother", "true", null], ["nationality", null, kuwait]], "PD31_MOTHER_KEPT no null-to-null row");
  const own = (await store.readOwnPreferences(s.noor)) as Record<string, { value: unknown; editedBy?: string }>;
  assert.deepEqual([own.kuwaitiMother?.value, own.kuwaitiMother?.editedBy], [null, "staff"], "PD31_MOTHER_KEPT still cleared by staff on the person's page");
  const view = (await store.staffRead(s.staff, s.noor))!;
  assert.deepEqual([view.fields.kuwaitiMother.held, view.fields.kuwaitiMother.value], [true, null], "PD31_MOTHER_KEPT the staff page still shows it cleared");
});

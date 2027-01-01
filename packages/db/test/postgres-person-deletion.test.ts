import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAccessPausesStore, PostgresAuthzStore, runMigrations } from "@studenthub/db";
import { PostgresPersonDeletionStore, PostgresPersonMergeStore } from "@studenthub/db/access";
import { decidePause } from "../../access/src/index.js";

// PD-36: delete a candidate's account and restore it (migration 0424). Synthetic people only.
const URL = process.env.DATABASE_URL ?? "";
const OPS = `pd36-ops-${randomUUID()}`;
const REF = "a".repeat(64);
let pool: pg.Pool, authz: PostgresAuthzStore, pauses: PostgresAccessPausesStore, store: PostgresPersonDeletionStore, merges: PostgresPersonMergeStore;

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  authz = new PostgresAuthzStore(pool);
  pauses = new PostgresAccessPausesStore({ pool });
  await authz.upsertOrganization(createOrganization({ id: OPS, name: "Operator" }));
  const options = {
    pool, pauses,
    decide: (caller: string, request: Parameters<typeof decidePause>[1], snapshot: Parameters<typeof decidePause>[2]) => decidePause(caller, request, snapshot, [OPS]),
    staffDecision: (rows: readonly { role: string; scope: string; org_id: string }[]) => rows.some((r) => (r.role === "staff" || r.role === "admin") && r.scope === "subtree" && r.org_id === OPS),
  };
  store = new PostgresPersonDeletionStore(options);
  merges = new PostgresPersonMergeStore(options);
});
after(async () => pool.end());

async function person(grants: { orgId: string; role: string; scope: "self" | "subtree" }[], displayName: string) {
  const id = `pd36-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], email: `${id}@example.invalid`, displayName }));
  if (grants.length) await authz.grantMany(id, grants);
  return id;
}
async function setup() {
  const company = `pd36-org-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id: company, name: "Sultan Co", parentOrgId: OPS }));
  const staff = await person([{ orgId: OPS, role: "staff", scope: "subtree" }], "Sara Staff");
  const admin = await person([{ orgId: OPS, role: "admin", scope: "subtree" }], "Adel Admin");
  const owner = await person([{ orgId: company, role: "org-owner", scope: "self" }], "Owner");
  const noor = await person([{ orgId: OPS, role: "candidate", scope: "self" }], "Noor");
  return { company, staff, admin, owner, noor };
}
const live = async (id: string) => (await pool.query("SELECT 1 FROM account_pauses WHERE principal_id = $1 AND resumed_at IS NULL", [id])).rowCount === 1;
const grants = async (id: string) => (await pool.query("SELECT org_id, role, scope FROM grants WHERE principal_id = $1 ORDER BY org_id, role", [id])).rows;
const deleted = async (result: Promise<{ kind: string; deletionId?: string }>) => { const r = await result; assert.equal(r.kind, "deleted"); return r.deletionId!; };

test("PD36_DELETE staff delete an account: it is paused, signed out and its grants kept on the pause; nothing else is removed", async () => {
  const s = await setup();
  await pool.query("INSERT INTO login_sessions (id, person_id, expires_at) VALUES ($1, $2, now() + interval '1 hour')", [`pd36-session-${randomUUID()}`, s.noor]);
  await pool.query("INSERT INTO person_profiles (principal_id, objective, objective_written_at) VALUES ($1, 'Retail work', clock_timestamp())", [s.noor]);
  const before = await grants(s.noor);
  const id = await deleted(store.delete(s.staff, s.noor));
  assert.equal(await live(s.noor), true, "the account is paused");
  assert.deepEqual(await grants(s.noor), [], "its grants are taken away");
  assert.equal((await pool.query("SELECT 1 FROM login_sessions WHERE person_id = $1", [s.noor])).rowCount, 0, "it is signed out");
  assert.equal((await pool.query("SELECT reason FROM account_pauses WHERE principal_id = $1", [s.noor])).rows[0]!.reason, "Account deleted");
  await assert.rejects(pool.query("INSERT INTO login_sessions (id, person_id, expires_at) VALUES ($1, $2, now() + interval '1 hour')", [`pd36-session-${randomUUID()}`, s.noor]), "sign-in is refused while deleted");
  assert.equal((await pool.query("SELECT objective FROM person_profiles WHERE principal_id = $1", [s.noor])).rows[0]!.objective, "Retail work", "the profile is kept");
  assert.equal((await pool.query("SELECT 1 FROM principals WHERE id = $1", [s.noor])).rowCount, 1, "the principal is kept");
  const view = (await store.read(s.admin, s.noor))!;
  assert.deepEqual(view.deletions.map((d) => [d.deletionId, d.deletedByName, d.state]), [[id, "Sara Staff", "live"]]);
  assert.equal(view.pausedOtherwise, false);
  assert.deepEqual(await store.delete(s.admin, s.noor), { kind: "refused", reason: "already_paused" }, "deleted once");
  assert.equal(before.length, 1);
});

test("PD36_RESTORE restoring resumes the deletion's own pause and gives the grants back; a stale form changes nothing", async () => {
  const s = await setup();
  const before = await grants(s.noor);
  const first = await deleted(store.delete(s.staff, s.noor));
  assert.deepEqual(await store.restore(s.admin, s.noor, randomUUID()), { kind: "refused", reason: "stale_deletion" }, "another deletion's id");
  assert.equal(await live(s.noor), true, "still deleted");
  const restored = await store.restore(s.admin, s.noor, first);
  assert.equal(restored.kind, "restored");
  assert.equal(await live(s.noor), false, "no longer paused");
  assert.deepEqual(await grants(s.noor), before, "the same grants are back");
  const second = await deleted(store.delete(s.staff, s.noor));
  assert.deepEqual(await store.restore(s.staff, s.noor, first), { kind: "refused", reason: "stale_deletion" }, "the first deletion's form after a second delete");
  const view = (await store.read(s.staff, s.noor))!;
  assert.deepEqual(view.deletions.map((d) => [d.deletionId, d.state, d.restoredByName]), [[second, "live", null], [first, "restored", "Adel Admin"]], "newest first");
  assert.deepEqual(await store.restore(s.staff, s.owner, first), { kind: "refused", reason: "not_paused" }, "an account that isn't deleted");
});

test("PD36_REFUSE only operator staff or admin; never oneself; a staff account only by an admin; an assigned account is refused", async () => {
  const s = await setup();
  assert.deepEqual(await store.delete(s.owner, s.noor), { kind: "refused", reason: "not_allowed" }, "a company owner may not");
  assert.equal(await store.read(s.owner, s.noor), null, "nor read");
  assert.deepEqual(await store.delete(s.staff, s.staff), { kind: "refused", reason: "self_change" }, "never oneself");
  assert.deepEqual(await store.delete(s.staff, s.admin), { kind: "refused", reason: "not_allowed" }, "an operator account only by an admin");
  assert.deepEqual(await store.delete(s.staff, `pd36-missing-${randomUUID()}`), { kind: "refused", reason: "unknown_person" });
  const storeId = randomUUID();
  await pool.query("INSERT INTO organization_stores (id, org_id, name, location, created_by_ref, updated_by_ref) VALUES ($1, $2, 'Avenues', 'Hall 2', $3, $3)", [storeId, s.company, REF]);
  await pool.query(`INSERT INTO work_assignments (id, person_principal_id, org_id, store_id, contract_resolution, start_date, end_date, source, created_by)
    VALUES ($1, $2, $3, $4, '{}', '2026-01-01', NULL, 'staff', $5)`, [randomUUID(), s.noor, s.company, storeId, s.staff]);
  assert.deepEqual(await store.delete(s.staff, s.noor), { kind: "refused", reason: "assigned" }, "a current assignment");
  assert.equal(await live(s.noor), false, "every refusal leaves the account active");
  const ended = await setup();
  const endedStore = randomUUID();
  await pool.query("INSERT INTO organization_stores (id, org_id, name, location, created_by_ref, updated_by_ref) VALUES ($1, $2, 'Avenues', 'Hall 2', $3, $3)", [endedStore, ended.company, REF]);
  await pool.query(`INSERT INTO work_assignments (id, person_principal_id, org_id, store_id, contract_resolution, start_date, end_date, source, created_by)
    VALUES ($1, $2, $3, $4, '{}', '2025-01-01', '2025-06-30', 'staff', $5)`, [randomUUID(), ended.noor, ended.company, endedStore, ended.staff]);
  assert.equal((await store.delete(ended.staff, ended.noor)).kind, "deleted", "an ended assignment does not block");
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM person_deletions WHERE principal_id = $1", [s.noor])).rows[0]!.n, 0);
});

test("PD36_OTHER_PAUSE a merge or Access-page pause is never resumed here, and the page says the account is paused otherwise", async () => {
  const s = await setup(), keeper = await person([], "Noor Keeper");
  const merge = await merges.merge(s.staff, s.noor, keeper);
  assert.equal(merge.kind, "merged");
  const view = (await store.read(s.staff, s.noor))!;
  assert.deepEqual(view.deletions, []);
  assert.equal(view.pausedOtherwise, true);
  assert.deepEqual(await store.restore(s.staff, s.noor, randomUUID()), { kind: "refused", reason: "not_deleted" });
  assert.equal(await live(s.noor), true, "the merge pause stays");
  assert.deepEqual(await store.delete(s.staff, s.noor), { kind: "refused", reason: "already_paused" });
});

test("PD36_KEPT deletion rows are restored once, never deleted, and need the person's own live pause", async () => {
  const s = await setup(), other = await setup();
  const id = await deleted(store.delete(s.staff, s.noor));
  await assert.rejects(pool.query("DELETE FROM person_deletions WHERE id = $1", [id]), /never deleted/);
  await assert.rejects(pool.query("UPDATE person_deletions SET deleted_by = 'x' WHERE id = $1", [id]), /only be restored, once/);
  const pause = (await pool.query("SELECT pause_id FROM person_deletions WHERE id = $1", [id])).rows[0]!.pause_id as string;
  await assert.rejects(pool.query("INSERT INTO person_deletions (id, principal_id, pause_id, deleted_by) VALUES ($1, $2, $3, $4)", [randomUUID(), other.noor, pause, s.staff]), /own live pause|duplicate key/);
  await store.restore(s.staff, s.noor, id);
  await assert.rejects(pool.query("UPDATE person_deletions SET restored_at = clock_timestamp() WHERE id = $1", [id]), /only be restored, once/);
});

// PD-29 (migration 0426): the person deletes their own account, after signing in again.
const nowSeconds = async () => Number((await pool.query<{ s: string }>("SELECT extract(epoch FROM clock_timestamp())::text AS s")).rows[0]!.s);

test("PD29_SELF a person deletes their own account with a fresh sign-in; staff see it as theirs and can restore it", async () => {
  const s = await setup();
  await pool.query("INSERT INTO login_sessions (id, person_id, expires_at) VALUES ($1, $2, now() + interval '1 hour')", [`pd29-session-${randomUUID()}`, s.noor]);
  const at = Math.floor(await nowSeconds()) - 60;
  const id = await deleted(store.selfDelete(s.noor, at));
  assert.equal(await live(s.noor), true, "PD29_SELF paused");
  assert.equal((await pool.query("SELECT 1 FROM login_sessions WHERE person_id = $1", [s.noor])).rowCount, 0, "PD29_SELF signed out everywhere");
  const row = (await pool.query<{ deleted_by: string; at: string }>("SELECT deleted_by, extract(epoch FROM self_auth_time)::bigint::text AS at FROM person_deletions WHERE id = $1", [id])).rows[0]!;
  assert.deepEqual(row, { deleted_by: s.noor, at: String(at) }, "PD29_SELF the person and their sign-in time are recorded");
  assert.equal((await pool.query("SELECT reason FROM account_pauses WHERE principal_id = $1 AND resumed_at IS NULL", [s.noor])).rows[0]!.reason, "Account deleted by the person");
  const view = await store.read(s.staff, s.noor);
  assert.equal(view!.deletions[0]!.bySelf, true, "PD29_SELF staff see who deleted it");
  assert.deepEqual(await store.selfDelete(s.noor, at), { kind: "refused", reason: "already_paused" }, "PD29_SELF once");
  assert.equal((await store.restore(s.staff, s.noor, id)).kind, "restored", "PD29_SELF staff can restore it");
  await assert.rejects(pool.query("UPDATE person_deletions SET self_auth_time = now() WHERE id = $1", [id]), /only be restored, once/, "PD29_SELF the sign-in time is kept as written");
  const other = await setup();
  assert.equal(((await store.read(other.staff, other.noor))!.deletions.length), 0);
  await deleted(store.delete(other.staff, other.noor));
  assert.equal((await store.read(other.staff, other.noor))!.deletions[0]!.bySelf, false, "PD29_SELF a staff deletion is not the person's");
});

test("PD29_REFUSE an old sign-in, work access beyond the candidate role, a store grant, or an assignment change nothing", async () => {
  const s = await setup();
  const now = await nowSeconds();
  assert.deepEqual(await store.selfDelete(s.noor, Math.floor(now) - 400), { kind: "refused", reason: "reauth_stale" }, "PD29_REFUSE older than five minutes (and skew)");
  assert.deepEqual(await store.selfDelete(s.noor, Math.floor(now) + 120), { kind: "refused", reason: "reauth_stale" }, "PD29_REFUSE in the future");
  assert.deepEqual(await store.selfDelete(s.staff, Math.floor(now)), { kind: "refused", reason: "has_roles" }, "PD29_REFUSE a staff account");
  assert.deepEqual(await store.selfDelete(s.owner, Math.floor(now)), { kind: "refused", reason: "has_roles" }, "PD29_REFUSE a company owner");
  assert.deepEqual(await store.selfDelete(`pd29-missing-${randomUUID()}`, Math.floor(now)), { kind: "refused", reason: "unknown_person" });
  const manager = await person([], "Manager");
  const storeId = randomUUID();
  await pool.query("INSERT INTO organization_stores (id, org_id, name, location, created_by_ref, updated_by_ref) VALUES ($1, $2, 'Avenues', 'Hall 2', $3, $3)", [storeId, s.company, REF]);
  await pool.query("INSERT INTO store_manager_access (id, org_id, store_id, principal_id, granted_by) VALUES ($1, $2, $3, $4, $5)", [randomUUID(), s.company, storeId, manager, s.admin]);
  assert.deepEqual(await store.selfDelete(manager, Math.floor(now)), { kind: "refused", reason: "has_roles" }, "PD29_REFUSE a store manager");
  assert.equal((await pool.query("SELECT 1 FROM store_manager_access WHERE principal_id = $1 AND revoked_at IS NULL", [manager])).rowCount, 1, "PD29_REFUSE the store access is kept");
  await pool.query(`INSERT INTO work_assignments (id, person_principal_id, org_id, store_id, contract_resolution, start_date, end_date, source, created_by)
    VALUES ($1, $2, $3, $4, '{}', '2026-01-01', NULL, 'staff', $5)`, [randomUUID(), s.noor, s.company, storeId, s.staff]);
  assert.deepEqual(await store.selfDelete(s.noor, Math.floor(now)), { kind: "refused", reason: "assigned" }, "PD29_REFUSE a current assignment");
  for (const who of [s.noor, s.staff, s.owner, manager]) assert.equal(await live(who), false, "PD29_REFUSE nobody is paused");
  const pause = randomUUID();
  await pool.query("INSERT INTO account_pauses (id, principal_id, paused_by, reason, suspended_grants, suspended_stores) VALUES ($1, $2, $3, 'test pause', '[]', '[]')", [pause, s.owner, s.staff]);
  await assert.rejects(pool.query("INSERT INTO person_deletions (id, principal_id, pause_id, deleted_by) VALUES ($1, $2, $3, $2)", [randomUUID(), s.owner, pause]), /person_deletions_self_auth/, "PD29_REFUSE a self deletion without a sign-in time");
  await assert.rejects(pool.query("INSERT INTO person_deletions (id, principal_id, pause_id, deleted_by, self_auth_time) VALUES ($1, $2, $3, $4, now())", [randomUUID(), s.owner, pause, s.staff]), /person_deletions_self_auth/, "PD29_REFUSE a staff deletion with one");
});

import assert from "node:assert/strict";
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { createOrganization } from "@studenthub/contracts";
import { PostgresAuthzStore, runMigrations } from "@studenthub/db";
import { PostgresLegacyHeldPeople, principalAuditRef } from "@studenthub/db/access";

// Step 5a: held people for payable legacy candidates who have not signed in. Synthetic ids only.
const URL = process.env.DATABASE_URL ?? "";
const ROOT = `held-root-${randomUUID()}`;
let pool: pg.Pool, authz: PostgresAuthzStore;

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  authz = new PostgresAuthzStore(pool);
  await authz.upsertOrganization(createOrganization({ id: ROOT, name: "Operator" }));
});
after(async () => pool.end());

/** A legacy id unique across runs (db rows persist between runs). */
const legacyId = () => `8${String(randomInt(1e9)).padStart(9, "0")}${String(randomInt(1e7)).padStart(7, "0")}`;
async function inTx<T>(work: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try { await c.query("BEGIN"); const r = await work(c); await c.query("COMMIT"); return r; } catch (e) { await c.query("ROLLBACK"); throw e; } finally { c.release(); }
}
async function linkedTo(legacy: string) {
  const id = `held-real-${randomUUID()}`;
  await pool.query("INSERT INTO principals (id, display_name, email) VALUES ($1, 'Real', NULL)", [id]);
  await pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'legacy_login')", [id, legacy, "b".repeat(64)]);
  return id;
}

test("HELD_HOLD a payable unlinked candidate gets a held person once; linked ones are skipped; re-runs change nothing", async () => {
  const a = legacyId(), b = legacyId(), linked = legacyId();
  const real = await linkedTo(linked);
  const first = await inTx((c) => PostgresLegacyHeldPeople.hold(c, "sync-1", [{ legacyCandidateId: a, displayName: "  Noor  " }, { legacyCandidateId: b, displayName: null }, { legacyCandidateId: linked, displayName: "Real" }, { legacyCandidateId: a, displayName: "dup" }]));
  assert.deepEqual(first, { held: 2, alreadyHeld: 0, linked: 1 });
  const row = (await pool.query("SELECT p.display_name, p.email, h.created_by_run FROM principals p JOIN legacy_held_people h ON h.principal_id = p.id WHERE p.id = $1", [`legacy-candidate-${a}`])).rows[0];
  assert.deepEqual(row, { display_name: "Noor", email: null, created_by_run: "sync-1" });
  const again = await inTx((c) => PostgresLegacyHeldPeople.hold(c, "sync-2", [{ legacyCandidateId: a, displayName: "Changed" }, { legacyCandidateId: linked, displayName: null }]));
  assert.deepEqual(again, { held: 0, alreadyHeld: 1, linked: 1 });
  assert.equal((await pool.query("SELECT display_name FROM principals WHERE id = $1", [`legacy-candidate-${a}`])).rows[0].display_name, "Noor", "a re-run leaves the held person as it is");
  assert.equal(await PostgresLegacyHeldPeople.personFor(pool, a), `legacy-candidate-${a}`);
  assert.equal(await PostgresLegacyHeldPeople.personFor(pool, linked), real);
  assert.equal(await PostgresLegacyHeldPeople.personFor(pool, legacyId()), undefined);
  assert.equal(await PostgresLegacyHeldPeople.personFor(pool, "007"), undefined);
});

test("HELD_REFUSE a bad id or run name throws before anything is written; a rolled-back run leaves nothing", async () => {
  const a = legacyId();
  await assert.rejects(inTx((c) => PostgresLegacyHeldPeople.hold(c, "sync", [{ legacyCandidateId: a, displayName: null }, { legacyCandidateId: "0123", displayName: null }])), /not canonical/);
  await assert.rejects(inTx((c) => PostgresLegacyHeldPeople.hold(c, "", [{ legacyCandidateId: a, displayName: null }])), /run name/);
  await assert.rejects(inTx(async (c) => { await PostgresLegacyHeldPeople.hold(c, "sync", [{ legacyCandidateId: a, displayName: null }]); throw new Error("writer lost"); }), /writer lost/);
  assert.equal(await PostgresLegacyHeldPeople.personFor(pool, a), undefined);
});

test("HELD_GRANT held people get candidate/self on root through the audited store, once, and a stopped run is repaired", async () => {
  const a = legacyId(), b = legacyId();
  await inTx((c) => PostgresLegacyHeldPeople.hold(c, "sync", [{ legacyCandidateId: a, displayName: null }, { legacyCandidateId: b, displayName: null }]));
  const pending = await PostgresLegacyHeldPeople.ungranted(pool, ROOT);
  assert.ok(pending.includes(`legacy-candidate-${a}`) && pending.includes(`legacy-candidate-${b}`));
  assert.ok(await PostgresLegacyHeldPeople.grantCandidate(pool, authz, ROOT) >= 2);
  assert.equal((await PostgresLegacyHeldPeople.ungranted(pool, ROOT)).length, 0);
  const grants = (await pool.query("SELECT role, scope FROM grants WHERE principal_id = $1 AND org_id = $2", [`legacy-candidate-${a}`, ROOT])).rows;
  assert.deepEqual(grants, [{ role: "candidate", scope: "self" }]);
  const audits = Number((await pool.query("SELECT count(*)::int AS n FROM authorization_mutation_audit WHERE target_principal_ref = $1 AND operation = 'grants.grant'", [principalAuditRef(`legacy-candidate-${a}`)])).rows[0].n);
  assert.equal(audits, 1, "the grant is audited once");
  assert.equal(await PostgresLegacyHeldPeople.grantCandidate(pool, authz, ROOT), 0, "a second run grants nothing");
});

test("HELD_LOCKED nobody signs in as a held person, it takes no email, and the held row is only taken over once", async () => {
  const a = legacyId(), p = `legacy-candidate-${a}`;
  await inTx((c) => PostgresLegacyHeldPeople.hold(c, "sync", [{ legacyCandidateId: a, displayName: null }]));
  await assert.rejects(pool.query("INSERT INTO external_identities (issuer, subject, person_id) VALUES ('https://issuer.invalid', $1, $2)", [randomUUID(), p]), /nobody signs in/);
  await assert.rejects(pool.query("INSERT INTO login_sessions (id, person_id, expires_at) VALUES ($1, $2, now() + interval '1 hour')", [randomBytes(16).toString("hex"), p]), /nobody signs in/);
  await assert.rejects(pool.query("UPDATE principals SET email = 'x@example.invalid' WHERE id = $1", [p]), /no email/);
  await assert.rejects(pool.query("DELETE FROM legacy_held_people WHERE principal_id = $1", [p]), /kept/);
  await assert.rejects(pool.query("UPDATE legacy_held_people SET created_by_run = 'x' WHERE principal_id = $1", [p]), /taken over, once/);
  await assert.rejects(pool.query("INSERT INTO legacy_held_people (principal_id, legacy_candidate_id, created_by_run) VALUES ($1, $2, 'x')", [`legacy-candidate-${legacyId()}`, legacyId()]), /check|foreign key/i);
  await pool.query("UPDATE legacy_held_people SET taken_over_by = 'someone', taken_over_at = clock_timestamp() WHERE principal_id = $1", [p]);
  await assert.rejects(pool.query("UPDATE legacy_held_people SET taken_over_by = 'other', taken_over_at = clock_timestamp() WHERE principal_id = $1", [p]), /taken over, once/);
  // After a takeover the person signs in as themselves, on this principal.
  await pool.query("INSERT INTO external_identities (issuer, subject, person_id) VALUES ('https://issuer.invalid', $1, $2)", [randomUUID(), p]);
});

test("HELD_STRAY a principal with the held id but no held row is never adopted: the run fails and writes nothing", async () => {
  const stray = legacyId(), other = legacyId();
  await pool.query("INSERT INTO principals (id, display_name, email) VALUES ($1, 'Someone', $2)", [`legacy-candidate-${stray}`, `${stray}@example.invalid`]);
  await assert.rejects(inTx((c) => PostgresLegacyHeldPeople.hold(c, "sync", [{ legacyCandidateId: other, displayName: null }, { legacyCandidateId: stray, displayName: null }])),
    new RegExp(`principal legacy-candidate-${stray} exists without a held row`));
  assert.equal(await PostgresLegacyHeldPeople.personFor(pool, stray), undefined, "HELD_STRAY not held");
  assert.equal(await PostgresLegacyHeldPeople.personFor(pool, other), undefined, "HELD_STRAY the whole run rolled back");
  assert.equal((await pool.query("SELECT email FROM principals WHERE id = $1", [`legacy-candidate-${stray}`])).rows[0]!.email, `${stray}@example.invalid`, "HELD_STRAY the principal is untouched");
});

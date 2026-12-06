import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal, listEffectiveContexts, resolveActiveContext, ROLES } from "@studenthub/contracts";
import { PostgresAccessGrantsStore, PostgresAuthzStore, runMigrations } from "@studenthub/db";
import {
  createOperatorReaderService,
  decideOperatorReader,
  mayOpenAccessAdmin,
  reportAccess,
  type OperatorReaderRequest,
} from "../../access/src/index.js";

// Access lane A-20: read-only admin (operator_read_access, migration 0412).

const URL = process.env.DATABASE_URL ?? "";
const SECRET = Buffer.alloc(32, 13);
let pool: pg.Pool, authz: PostgresAuthzStore, grants: PostgresAccessGrantsStore;
let root: string;

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  authz = new PostgresAuthzStore(pool);
  grants = new PostgresAccessGrantsStore({ pool });
  root = `a20-root-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id: root, name: `Operator ${root}` }));
});
after(async () => pool.end());

async function company(name = "Acme") {
  const id = `a20-org-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id, name: `${name} ${id}`, parentOrgId: root }));
  return id;
}
async function person(held: { orgId: string; role: string; scope?: "self" | "subtree" }[] = []) {
  const id = `a20-person-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], displayName: `Person ${id}`, email: `${id}@example.invalid` }));
  if (held.length) await authz.grantMany(id, held);
  return id;
}
const writes = () => createOperatorReaderService({ store: grants, secret: SECRET, operatorOrgIds: [root] });
const change = (over: Partial<OperatorReaderRequest> & Pick<OperatorReaderRequest, "targetPrincipalId">): OperatorReaderRequest =>
  ({ action: "grant", reason: "Reads reports for the audit", ...over });
async function events(target: string) {
  return (await pool.query("SELECT org_id, role, scope, action, actor_principal_id, reason, store_id, token_id FROM access_grant_events WHERE target_principal_id = $1 ORDER BY id", [target])).rows;
}
async function rows(target: string) {
  return (await pool.query("SELECT granted_by, revoked_by, revoked_at IS NOT NULL AS revoked FROM operator_read_access WHERE principal_id = $1 ORDER BY created_at", [target])).rows;
}
async function giveDirectly(target: string, by: string) {
  await pool.query("INSERT INTO operator_read_access (id, principal_id, granted_by) VALUES ($1, $2, $3)", [randomUUID(), target, by]);
}
async function pause(target: string, by: string) {
  await pool.query("INSERT INTO account_pauses (id, principal_id, paused_by, reason, suspended_grants, suspended_stores) VALUES ($1, $2, $3, 'Reported misuse', '[]', '[]')",
    [randomUUID(), target, by]);
}

test("A20_STORE_ATOMIC one confirm writes the row and its event; the reader sees it; revoke ends it; a replay changes nothing", async () => {
  const admin = await person([{ orgId: root, role: "admin", scope: "self" }]);
  const target = await person();
  const request = change({ targetPrincipalId: target });
  assert.equal(await grants.operatorReadAccess(target), false);
  const preview = await writes().preview(admin, request);
  if (!preview.ok || preview.kind !== "change") throw new Error(`expected a change: ${JSON.stringify(preview)}`);
  assert.deepEqual(await rows(target), [], "a preview writes nothing");
  assert.deepEqual(await events(target), []);
  assert.deepEqual(await writes().confirm(admin, request, preview.token), { kind: "applied", before: false, after: true });
  assert.deepEqual(await rows(target), [{ granted_by: admin, revoked_by: null, revoked: false }]);
  assert.deepEqual(await events(target), [{ org_id: root, role: "operator-reader", scope: "self", action: "grant", actor_principal_id: admin, reason: "Reads reports for the audit", store_id: null, token_id: preview.token.tokenId }]);
  assert.equal(await grants.operatorReadAccess(target), true);
  const shown = await grants.operatorReader(target);
  assert.equal(shown?.grantedBy.principalId, admin);
  assert.equal(shown?.grantedBy.displayName, `Person ${admin}`);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM grants WHERE principal_id = $1", [target])).rows[0].n, 0, "no role and no scope is added");

  const revoke = change({ targetPrincipalId: target, action: "revoke", reason: "Audit finished" });
  const review = await writes().preview(admin, revoke);
  if (!review.ok || review.kind !== "change") throw new Error("expected a change");
  assert.deepEqual(await writes().confirm(admin, revoke, review.token), { kind: "applied", before: true, after: false });
  assert.deepEqual(await rows(target), [{ granted_by: admin, revoked_by: admin, revoked: true }], "the row stays, with revoked_at");
  assert.equal(await grants.operatorReadAccess(target), false);
  assert.equal(await grants.operatorReader(target), null);
  // The person page history shows both, as the read-only admin value.
  assert.deepEqual((await grants.history(target)).map((row) => [row.action, row.role, row.scope, row.reason, "storeName" in row]),
    [["revoke", "operator-reader", "self", "Audit finished", false], ["grant", "operator-reader", "self", "Reads reports for the audit", false]]);
  // Replaying the first token is refused and changes nothing.
  assert.deepEqual(await writes().confirm(admin, request, preview.token), { kind: "refused", reason: "token_already_used" });
  assert.equal((await events(target)).length, 2);
  assert.equal(await grants.operatorReadAccess(target), false);
  // Given again later: a second row, one live row at a time.
  const again = await writes().preview(admin, request);
  if (!again.ok || again.kind !== "change") throw new Error("expected a change");
  assert.equal((await writes().confirm(admin, request, again.token)).kind, "applied");
  assert.deepEqual((await rows(target)).map((row) => row.revoked), [true, false]);
});

test("A20_STORE_ATOMIC a failure of the event write rolls back the row", async () => {
  const admin = await person([{ orgId: root, role: "admin", scope: "subtree" }]);
  const target = await person();
  // A one-character reason passes the decision but fails the events CHECK, which runs last.
  const request = change({ targetPrincipalId: target, reason: "x" });
  await assert.rejects(grants.applyReader({ callerId: admin, request, tokenId: "e".repeat(64), expectedHeld: false,
    decide: (snapshot) => decideOperatorReader(admin, request, snapshot, [root]), expiresAt: Date.now() + 60_000, now: () => Date.now() }),
  { code: "23514", table: "access_grant_events" });
  assert.deepEqual(await rows(target), []);
  assert.deepEqual(await events(target), []);
});

test("A20_STORE_GUARDS the caller's right and the pause are read again inside the confirm; a change meanwhile is state_changed; one token applies once", async () => {
  const admin = await person([{ orgId: root, role: "admin", scope: "subtree" }]);
  const staff = await person([{ orgId: root, role: "staff", scope: "subtree" }]);
  const acme = await company();
  const companyAdmin = await person([{ orgId: acme, role: "admin", scope: "subtree" }]);
  const target = await person();
  // Operator staff open the Access pages but don't give read-only admin; a company admin does neither.
  assert.deepEqual(await writes().preview(staff, change({ targetPrincipalId: target })), { ok: false, reason: "not_allowed" });
  assert.deepEqual(await writes().preview(companyAdmin, change({ targetPrincipalId: target })), { ok: false, reason: "not_allowed" });

  // The admin grant is taken away between preview and confirm.
  const lapsed = await person([{ orgId: root, role: "admin", scope: "self" }]);
  const first = await writes().preview(lapsed, change({ targetPrincipalId: target }));
  if (!first.ok || first.kind !== "change") throw new Error("expected a change");
  await pool.query("DELETE FROM grants WHERE principal_id = $1", [lapsed]);
  assert.deepEqual(await writes().confirm(lapsed, change({ targetPrincipalId: target }), first.token), { kind: "refused", reason: "not_allowed" });

  // The person is paused between preview and confirm.
  const second = await writes().preview(admin, change({ targetPrincipalId: target }));
  if (!second.ok || second.kind !== "change") throw new Error("expected a change");
  await pause(target, admin);
  assert.deepEqual(await writes().confirm(admin, change({ targetPrincipalId: target }), second.token), { kind: "refused", reason: "paused" });
  assert.deepEqual(await writes().preview(admin, change({ targetPrincipalId: target })), { ok: false, reason: "paused" });
  assert.deepEqual(await rows(target), []);
  assert.deepEqual(await events(target), []);

  // Given by another admin meanwhile.
  const other = await person();
  const third = await writes().preview(admin, change({ targetPrincipalId: other }));
  if (!third.ok || third.kind !== "change") throw new Error("expected a change");
  await giveDirectly(other, admin);
  assert.deepEqual(await writes().confirm(admin, change({ targetPrincipalId: other }), third.token), { kind: "refused", reason: "state_changed" });
  assert.deepEqual(await events(other), []);

  const twice = await person();
  const review = await writes().preview(admin, change({ targetPrincipalId: twice }));
  if (!review.ok || review.kind !== "change") throw new Error("expected a change");
  const outcomes = await Promise.all([writes().confirm(admin, change({ targetPrincipalId: twice }), review.token), writes().confirm(admin, change({ targetPrincipalId: twice }), review.token)]);
  assert.deepEqual(outcomes.map((outcome) => outcome.kind).sort(), ["applied", "refused"]);
  assert.ok(outcomes.some((outcome) => outcome.kind === "refused" && outcome.reason === "token_already_used"), JSON.stringify(outcomes));
  assert.equal((await rows(twice)).length, 1);
  assert.equal((await events(twice)).length, 1);
});

test("A20_STORE_TABLE one live row per person; it can only be revoked, once; it is never deleted except with its person", async () => {
  const admin = await person([{ orgId: root, role: "admin", scope: "subtree" }]);
  const target = await person();
  await giveDirectly(target, admin);
  const refused = async (sql: string, params: unknown[], code: string, message: string) => {
    try {
      await pool.query(sql, params);
    } catch (error) {
      assert.equal((error as { code?: string }).code, code, `${message}: ${(error as Error).message}`);
      return;
    }
    assert.fail(`${message}: the statement was not refused`);
  };
  await refused("INSERT INTO operator_read_access (id, principal_id, granted_by) VALUES ($1, $2, $3)", [randomUUID(), target, admin], "23505", "a second live row");
  await refused("INSERT INTO operator_read_access (id, principal_id, granted_by, revoked_at, revoked_by) VALUES ($1, $2, $3, now(), $3)", [randomUUID(), await person(), admin], "23514", "a row that starts revoked");
  await refused("INSERT INTO operator_read_access (id, principal_id, granted_by, revoked_at) VALUES ($1, $2, $3, now())", [randomUUID(), await person(), admin], "23514", "a revoke without who");
  await refused("DELETE FROM operator_read_access WHERE principal_id = $1", [target], "55000", "a direct delete");
  await refused("UPDATE operator_read_access SET granted_by = 'someone-else' WHERE principal_id = $1", [target], "55000", "changing who gave it");
  await refused("UPDATE operator_read_access SET principal_id = $2 WHERE principal_id = $1", [target, admin], "55000", "moving it to another person");
  await refused("UPDATE operator_read_access SET created_at = created_at - interval '1 day' WHERE principal_id = $1", [target], "55000", "backdating it");
  await pool.query("UPDATE operator_read_access SET revoked_at = now(), revoked_by = $2 WHERE principal_id = $1", [target, admin]);
  await refused("UPDATE operator_read_access SET revoked_at = NULL, revoked_by = NULL WHERE principal_id = $1", [target], "55000", "un-revoking it");
  await refused("UPDATE operator_read_access SET revoked_at = now() + interval '1 day' WHERE principal_id = $1", [target], "55000", "revoking it twice");
  // The event value is its own, at scope self, never a store.
  await refused(`INSERT INTO access_grant_events (target_principal_id, org_id, role, scope, action, actor_principal_id, reason)
                 VALUES ($1, $2, 'operator-reader', 'subtree', 'grant', $3, 'Reads reports')`, [target, root, admin], "23514", "a subtree reader event");
  await refused(`INSERT INTO access_grant_events (target_principal_id, org_id, role, scope, action, actor_principal_id, reason)
                 VALUES ($1, $2, 'auditor', 'self', 'grant', $3, 'Reads reports')`, [target, root, admin], "23514", "an auditor event");
  // Deleting the person removes their rows with them.
  const gone = await person();
  await giveDirectly(gone, admin);
  await pool.query("DELETE FROM principals WHERE id = $1", [gone]);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM operator_read_access WHERE principal_id = $1", [gone])).rows[0].n, 0);
});

test("A20_OPENS_NOTHING a person holding only read-only admin has no context anywhere and no grant-based page", async () => {
  const admin = await person([{ orgId: root, role: "admin", scope: "subtree" }]);
  const acme = await company();
  const reader = await person();
  await giveDirectly(reader, admin);
  assert.equal(await grants.operatorReadAccess(reader), true);
  const identity = { kind: "principal" as const, principalId: reader };
  // resolveActiveContext: no role at the operator or at a company, and no default context.
  for (const orgId of [root, acme]) {
    for (const role of ROLES) {
      const resolution = await resolveActiveContext(identity, { orgId, role }, authz);
      assert.equal(resolution.kind, "denied", `${role} at ${orgId === root ? "the operator" : "a company"}`);
    }
    assert.equal((await resolveActiveContext(identity, { orgId }, authz)).kind, "denied");
  }
  assert.equal((await resolveActiveContext(identity, undefined, authz)).kind, "denied");
  assert.deepEqual(await listEffectiveContexts(identity, authz), []);
  assert.deepEqual(await authz.listGrantsForPrincipal(reader), []);
  // The Access pages, the reports and every grant-based check read no grants for them.
  const held = await grants.callerGrants(reader);
  assert.deepEqual(held, []);
  assert.equal(mayOpenAccessAdmin(held, [root]), false);
  assert.deepEqual(reportAccess(held, [root]), { operations: false, finance: false });
  // A reader can't give read-only admin to anyone either.
  assert.deepEqual(await writes().preview(reader, change({ targetPrincipalId: await person() })), { ok: false, reason: "not_allowed" });
  // Paused: the reader reads nothing, and the row stays for the resume.
  await pause(reader, admin);
  assert.equal(await grants.operatorReadAccess(reader), false);
  assert.deepEqual(await rows(reader), [{ granted_by: admin, revoked_by: null, revoked: false }]);
  // Taking it away is still allowed while paused.
  const review = await writes().preview(admin, change({ targetPrincipalId: reader, action: "revoke", reason: "Left the company" }));
  if (!review.ok || review.kind !== "change") throw new Error("expected a change");
  assert.equal((await writes().confirm(admin, change({ targetPrincipalId: reader, action: "revoke", reason: "Left the company" }), review.token)).kind, "applied");
  await pool.query("UPDATE account_pauses SET resumed_at = clock_timestamp(), resumed_by = $2, resume_reason = 'Cleared', restored_grants = '{}'::jsonb WHERE principal_id = $1 AND resumed_at IS NULL", [reader, admin]);
  assert.equal(await grants.operatorReadAccess(reader), false);
});

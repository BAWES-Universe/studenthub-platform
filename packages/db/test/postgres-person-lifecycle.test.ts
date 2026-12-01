import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, runMigrations } from "@studenthub/db";
import { PostgresAccessPausesStore, PostgresPersonLifecycleStore } from "@studenthub/db/access";
import { PostgresEmailOutboxStore } from "@studenthub/db/notifications";
import { EmailOutboxService, FakeEmailPort } from "../../notifications/src/index.js";

// A-02 slice 1: staff warn and tag a person. Synthetic people only.
const URL = process.env.DATABASE_URL ?? "";
const OPS_ORG = `a02-ops-${randomUUID()}`;
let pool: pg.Pool, authz: PostgresAuthzStore, store: PostgresPersonLifecycleStore;

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  authz = new PostgresAuthzStore(pool);
  await authz.upsertOrganization(createOrganization({ id: OPS_ORG, name: "Operator" }));
  store = new PostgresPersonLifecycleStore({ pool, staffDecision: (rows) => rows.some((r) => (r.role === "staff" || r.role === "admin") && r.scope === "subtree" && r.org_id === OPS_ORG) });
});
after(async () => pool.end());

async function person(grants: { orgId: string; role: string; scope: "self" | "subtree" }[], displayName?: string, withEmail = true) {
  const id = `a02-person-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], ...(withEmail ? { email: `${id}@example.invalid` } : {}), ...(displayName ? { displayName } : {}) }));
  await authz.grantMany(id, grants);
  return id;
}
async function setup() {
  const company = `a02-org-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id: company, name: "Sultan Co", parentOrgId: OPS_ORG }));
  const staff = await person([{ orgId: OPS_ORG, role: "staff", scope: "subtree" }], "Sara Staff");
  const admin = await person([{ orgId: OPS_ORG, role: "admin", scope: "subtree" }], "Adel Admin");
  const recruiter = await person([{ orgId: OPS_ORG, role: "recruiter", scope: "subtree" }]);
  const owner = await person([{ orgId: company, role: "org-owner", scope: "self" }]);
  const noor = await person([{ orgId: OPS_ORG, role: "candidate", scope: "self" }], "Noor");
  await verify(noor);
  return { staff, admin, recruiter, owner, noor };
}
/** Records the person's current address as verified (or not), as sign-in does. */
const verify = (id: string, verified = true) => pool.query(
  "INSERT INTO principal_email_verifications (principal_id, email, verified, source) SELECT id, principal_email_key(email), $2, 'oidc' FROM principals WHERE id = $1", [id, verified]);
const outbox = async (key: string) => (await pool.query<{ class: string; recipient_principal_id: string; template_parameters: unknown }>(
  "SELECT class, recipient_principal_id, template_parameters FROM email_outbox WHERE idempotency_key = $1", [key])).rows;

test("A02_WARN staff warn a person; the person is emailed the title and message; the list is newest first", async () => {
  const s = await setup();
  const first = await store.warn(s.staff, s.noor, { title: "Not appearing for interview", message: "You missed the Avenues interview." });
  assert.equal(first.kind, "warned");
  assert.equal((first as { notice: string }).notice, "queued", "a verified address gets the notice");
  const id = (first as { warningId: string }).warningId;
  assert.deepEqual(await outbox(`person.warning:${id}`), [{ class: "person.warning", recipient_principal_id: s.noor, template_parameters: { title: "Not appearing for interview", message: "You missed the Avenues interview." } }], "one warning notice, its own class");
  const second = (await store.warn(s.admin, s.noor, { title: "Late twice", message: "Please arrive on time." }) as { warningId: string }).warningId;
  const read = (await store.read(s.staff, s.noor))!;
  assert.deepEqual(read.warnings.map((w) => [w.id, w.title, w.created_by_name, w.version, w.updated_at, w.notice]), [[second, "Late twice", "Adel Admin", 1, null, "queued"], [id, "Not appearing for interview", "Sara Staff", 1, null, "queued"]], "newest first, with who warned and the notice queued");
  assert.deepEqual(read.tags, []);
});

test("A02_DENY only operator staff and admin read or write; others and an unknown person change nothing", async () => {
  const s = await setup();
  const before = (await pool.query<{ n: string }>("SELECT count(*) AS n FROM person_warnings WHERE principal_id = $1", [s.noor])).rows[0]!.n;
  for (const who of [s.recruiter, s.owner, s.noor]) {
    assert.equal(await store.read(who, s.noor), null, "no read for a recruiter, a company owner or the person");
    assert.deepEqual(await store.warn(who, s.noor, { title: "T", message: "M" }), { kind: "not_found" }, "no warning");
    assert.deepEqual(await store.addTag(who, s.noor, { tag: "late", reason: "r" }), { kind: "not_found" }, "no tag");
  }
  assert.equal((await pool.query<{ n: string }>("SELECT count(*) AS n FROM person_warnings WHERE principal_id = $1", [s.noor])).rows[0]!.n, before, "nothing written");
  assert.equal(await store.read(s.staff, `a02-missing-${randomUUID()}`), null, "an unknown person");
  assert.deepEqual(await store.warn(s.staff, `a02-missing-${randomUUID()}`, { title: "T", message: "M" }), { kind: "not_found" });
});

test("A02_CORRECT a correction keeps the replaced wording, sends no email and refuses a stale form or another person's warning", async () => {
  const s = await setup(), other = await setup();
  const id = (await store.warn(s.staff, s.noor, { title: "Late", message: "First wording" }) as { warningId: string }).warningId;
  assert.deepEqual(await store.correctWarning(s.admin, s.noor, id, { title: "Late arrival", message: "Second wording", expectedVersion: 1 }), { kind: "corrected", version: 2 });
  assert.deepEqual(await store.correctWarning(s.staff, s.noor, id, { title: "Old form", message: "x", expectedVersion: 1 }), { kind: "stale", version: 2 }, "a stale form is refused");
  assert.deepEqual(await store.correctWarning(s.staff, other.noor, id, { title: "x", message: "x", expectedVersion: 2 }), { kind: "not_found" }, "only the person's own warning");
  assert.deepEqual(await store.correctWarning(s.owner, s.noor, id, { title: "x", message: "x", expectedVersion: 2 }), { kind: "not_found" }, "only staff");
  const w = (await store.read(s.staff, s.noor))!.warnings[0]!;
  assert.deepEqual([w.title, w.message, w.version, w.updated_by_name, w.created_by_name], ["Late arrival", "Second wording", 2, "Adel Admin", "Sara Staff"]);
  assert.deepEqual((await pool.query("SELECT version, title, message FROM person_warning_edits WHERE warning_id = $1", [id])).rows, [{ version: 1, title: "Late", message: "First wording" }], "the replaced wording is kept");
  assert.equal((await pool.query("SELECT 1 FROM email_outbox WHERE idempotency_key LIKE $1", [`person.warning:${id}%`])).rowCount, 1, "a correction sends no second email");
  await assert.rejects(pool.query("DELETE FROM person_warnings WHERE id = $1", [id]), /never deleted/);
  await assert.rejects(pool.query("UPDATE person_warnings SET title = 'x' WHERE id = $1", [id]), /one version at a time/);
  await assert.rejects(pool.query("UPDATE person_warning_edits SET title = 'x' WHERE warning_id = $1", [id]), /kept as written/);
});

test("A02_TAGS staff add a tag with its reason and remove it; one live tag per value; a removed tag is kept", async () => {
  const s = await setup(), other = await setup();
  const late = (await store.addTag(s.staff, s.noor, { tag: "Late", reason: "Twice late in November" }) as { tagId: string }).tagId;
  assert.deepEqual(await store.addTag(s.admin, s.noor, { tag: "late", reason: "again" }), { kind: "duplicate" }, "one live tag per value, whatever its case");
  const star = (await store.addTag(s.admin, s.noor, { tag: "Star", reason: "Great reviews" }) as { tagId: string }).tagId;
  assert.deepEqual((await store.read(s.staff, s.noor))!.tags.map((t) => [t.id, t.tag, t.reason, t.created_by_name]), [[star, "Star", "Great reviews", "Adel Admin"], [late, "Late", "Twice late in November", "Sara Staff"]], "newest first, with the reason");
  assert.deepEqual(await store.removeTag(s.staff, other.noor, late), { kind: "not_found" }, "only the person's own tag");
  assert.deepEqual(await store.removeTag(s.owner, s.noor, late), { kind: "not_found" }, "only staff");
  assert.deepEqual(await store.removeTag(s.staff, s.noor, late), { kind: "removed" });
  assert.deepEqual(await store.removeTag(s.staff, s.noor, late), { kind: "not_found" }, "removed once");
  assert.deepEqual((await store.read(s.staff, s.noor))!.tags.map((t) => t.tag), ["Star"], "a removed tag leaves the list");
  assert.equal((await pool.query("SELECT removed_by FROM person_tags WHERE id = $1", [late])).rows[0]!.removed_by, s.staff, "the removed row is kept with who removed it");
  assert.equal((await store.addTag(s.staff, s.noor, { tag: "late", reason: "Late again" })).kind, "tagged", "a removed value can be tagged again");
  await assert.rejects(pool.query("DELETE FROM person_tags WHERE id = $1", [star]), /never deleted/);
  await assert.rejects(pool.query("UPDATE person_tags SET reason = 'x' WHERE id = $1", [star]), /removed, once/);
});

test("A02_LOCK a revocation in flight is waited for: the warning is refused once it commits", async () => {
  const s = await setup();
  const revoke = await pool.connect();
  try {
    await revoke.query("BEGIN");
    await revoke.query("DELETE FROM grants WHERE principal_id = $1", [s.staff]);
    let settled = false;
    const warning = store.warn(s.staff, s.noor, { title: "T", message: "M" }).finally(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(settled, false, "the grant re-check waits for the revocation");
    await revoke.query("COMMIT");
    assert.deepEqual(await warning, { kind: "not_found" }, "refused once the revocation commits");
    assert.equal((await pool.query("SELECT 1 FROM person_warnings WHERE principal_id = $1", [s.noor])).rowCount, 0, "nothing written");
  } finally {
    await revoke.query("ROLLBACK").catch(() => undefined);
    revoke.release();
  }
});

/** Delivers every due email through the real claim, after parking other suites' rows (as the comms reminder tests do). */
async function deliver(port: FakeEmailPort, now = new Date()) {
  await new EmailOutboxService(new PostgresEmailOutboxStore({ pool }), port, true, true).processDue(500, now);
}
const state = async (id: string) => (await pool.query<{ state: string }>("SELECT state FROM email_outbox WHERE idempotency_key = $1", [`person.warning:${id}`])).rows[0]?.state;

test("A02_NOTICE no address, or an address not recorded as verified: the warning is saved and no notice is queued", async () => {
  const s = await setup();
  const noEmail = await person([{ orgId: OPS_ORG, role: "candidate", scope: "self" }], "No Email", false);
  const unverified = await person([{ orgId: OPS_ORG, role: "candidate", scope: "self" }], "Unverified");
  const refused = await person([{ orgId: OPS_ORG, role: "candidate", scope: "self" }], "Refused");
  await verify(refused, false);
  for (const who of [noEmail, unverified, refused]) {
    const result = await store.warn(s.staff, who, { title: "Late", message: "M" });
    assert.equal(result.kind, "warned", "the warning is saved whatever the email state");
    const id = (result as { warningId: string; notice: string }).warningId;
    assert.equal((result as { notice: string }).notice, "none", "no notice is queued");
    assert.deepEqual(await outbox(`person.warning:${id}`), [], "no outbox row");
    assert.equal((await pool.query("SELECT 1 FROM person_warning_notices WHERE warning_id = $1", [id])).rowCount, 0);
    assert.deepEqual((await store.read(s.staff, who))!.warnings.map((w) => [w.title, w.notice]), [["Late", "none"]], "the page reads no notice");
  }
});

test("A02_NOTICE_ADDRESS a notice queued for one address is suppressed at the claim once the address changed, even to a verified one", async () => {
  const s = await setup();
  const id = (await store.warn(s.staff, s.noor, { title: "Late", message: "M" }) as { warningId: string }).warningId;
  await pool.query("UPDATE principals SET email = $2 WHERE id = $1", [s.noor, `${s.noor}-new@example.invalid`]);
  await verify(s.noor);
  await pool.query("UPDATE email_outbox SET state='suppressed' WHERE state IN ('pending','sending') AND idempotency_key <> $1", [`person.warning:${id}`]);
  const port = new FakeEmailPort();
  await deliver(port);
  assert.equal(await state(id), "suppressed", "suppressed, never sent");
  assert.equal(port.sent.filter((m) => m.to.startsWith(s.noor)).length, 0, "nothing sent to either address");
  assert.equal((await store.read(s.staff, s.noor))!.warnings[0]!.notice, "not_sent", "the page says not delivered");

  const other = await setup();
  const kept = (await store.warn(other.staff, other.noor, { title: "Late", message: "M" }) as { warningId: string }).warningId;
  await pool.query("DELETE FROM principal_email_verifications WHERE principal_id = $1", [other.noor]);
  await verify(other.noor, false);
  await pool.query("UPDATE email_outbox SET state='suppressed' WHERE state IN ('pending','sending') AND idempotency_key <> $1", [`person.warning:${kept}`]);
  await deliver(port);
  assert.equal(await state(kept), "suppressed", "the same address, no longer verified, is suppressed too");
});

test("A02_NOTICE_ONCE a verified current address gets the notice once, subject the title and body the message", async () => {
  const s = await setup();
  const id = (await store.warn(s.staff, s.noor, { title: "Late arrival", message: "Please arrive on time." }) as { warningId: string }).warningId;
  await pool.query("UPDATE email_outbox SET state='suppressed' WHERE state IN ('pending','sending') AND idempotency_key <> $1", [`person.warning:${id}`]);
  const port = new FakeEmailPort();
  await deliver(port);
  await deliver(port, new Date(Date.now() + 3_600_000));
  assert.deepEqual(port.sent.filter((m) => m.to === `${s.noor}@example.invalid`).map((m) => [m.subject, m.body]), [["Late arrival", "Please arrive on time."]], "sent once");
  assert.equal(await state(id), "sent");
  assert.equal((await store.read(s.staff, s.noor))!.warnings[0]!.notice, "sent", "the page says delivered");
  await store.correctWarning(s.staff, s.noor, id, { title: "Corrected", message: "x", expectedVersion: 1 });
  await deliver(port, new Date(Date.now() + 7_200_000));
  assert.equal(port.sent.filter((m) => m.to === `${s.noor}@example.invalid`).length, 1, "a correction sends nothing more");
  await assert.rejects(pool.query("UPDATE person_warning_notices SET email_key = 'x' WHERE warning_id = $1", [id]), /recorded once/);
  await assert.rejects(pool.query("DELETE FROM person_warning_notices WHERE warning_id = $1", [id]), /recorded once/);
});

test("A02_CASCADE deleting the person's principal removes their warnings, edits and tags with it", async () => {
  const s = await setup();
  const id = (await store.warn(s.staff, s.noor, { title: "T", message: "M" }) as { warningId: string }).warningId;
  await store.correctWarning(s.staff, s.noor, id, { title: "T2", message: "M2", expectedVersion: 1 });
  await store.addTag(s.staff, s.noor, { tag: "x", reason: "y" });
  await pool.query("DELETE FROM email_outbox WHERE recipient_principal_id = $1", [s.noor]);
  await pool.query("DELETE FROM grants WHERE principal_id = $1", [s.noor]);
  await new PostgresAccessPausesStore({ pool }).close();
  await pool.query("DELETE FROM principals WHERE id = $1", [s.noor]);
  assert.equal((await pool.query("SELECT 1 FROM person_warnings WHERE principal_id = $1", [s.noor])).rowCount, 0);
  assert.equal((await pool.query("SELECT 1 FROM person_warning_edits WHERE warning_id = $1", [id])).rowCount, 0);
  assert.equal((await pool.query("SELECT 1 FROM person_tags WHERE principal_id = $1", [s.noor])).rowCount, 0);
});

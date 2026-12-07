import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createOperatorReaderService,
  decideOperatorReader,
  issueOperatorReaderToken,
  issueStoreGrantToken,
  mayManageOperatorReaders,
  mayOpenAccessAdmin,
  OPERATOR_READER,
  OPERATOR_READER_LABEL,
  operatorReadAccessHolds,
  operatorReaderAuthority,
  operatorReaderManagerOrg,
  parseOperatorReaderPages,
  parseOperatorReaderChange,
  reportAccess,
  verifyOperatorReaderToken,
  type OperatorReaderRequest,
  type OperatorReaderSnapshot,
  type OperatorReaderWriteStore,
} from "../src/index.js";

// Access lane A-20: read-only admin given or taken away on the Access pages.

const OPS = ["root", "root-2"];
const SECRET = Buffer.alloc(32, 9);
const ADMIN = "admin-1", STAFF = "staff-1", PERSON = "person-1";

type Held = { principalId: string; orgId: string; role: string; scope: "self" | "subtree" };

const baseGrants: Held[] = [
  { principalId: ADMIN, orgId: "root", role: "admin", scope: "subtree" },
  { principalId: STAFF, orgId: "root", role: "staff", scope: "subtree" },
];

/** An in-memory store that behaves like the Postgres one: lock, re-read, decide, write, record the token. */
function memoryStore(initial: { grants?: Held[]; readers?: string[]; paused?: string[] } = {}) {
  const grants = [...(initial.grants ?? baseGrants)];
  const readers = new Set(initial.readers ?? []);
  const paused = new Set(initial.paused ?? []);
  const usedTokens = new Set<string>();
  const events: { action: string; actor: string; target: string; orgId: string; reason: string }[] = [];
  const snapshot = (callerId: string, request: OperatorReaderRequest): OperatorReaderSnapshot => ({
    callerGrants: grants.filter((grant) => grant.principalId === callerId),
    targetExists: [ADMIN, STAFF, PERSON, "root-admin", "finance-1"].includes(request.targetPrincipalId),
    held: readers.has(request.targetPrincipalId),
    paused: paused.has(request.targetPrincipalId),
  });
  const store: OperatorReaderWriteStore = {
    async readerSnapshot(callerId, request) { return snapshot(callerId, request); },
    async applyReader({ callerId, request, tokenId, expectedHeld, decide, expiresAt, now }) {
      if (usedTokens.has(tokenId)) return { kind: "refused", reason: "token_already_used" };
      const seen = snapshot(callerId, request);
      if (now() >= expiresAt) return { kind: "refused", reason: "token_expired" };
      if (seen.held !== expectedHeld) return { kind: "refused", reason: "state_changed" };
      const decision = decide(seen);
      if (decision.kind !== "apply") return decision;
      if (decision.after) readers.add(request.targetPrincipalId); else readers.delete(request.targetPrincipalId);
      usedTokens.add(tokenId);
      events.push({ action: request.action, actor: callerId, target: request.targetPrincipalId, orgId: decision.orgId, reason: request.reason });
      return { kind: "applied", before: decision.before, after: decision.after };
    },
  };
  return { store, grants, readers, paused, events };
}

const request = (over: Partial<OperatorReaderRequest> = {}): OperatorReaderRequest =>
  ({ targetPrincipalId: PERSON, action: "grant", reason: "Reads reports for the audit", ...over });

function service(world: ReturnType<typeof memoryStore>, clock = { at: Date.parse("2026-12-06T08:00:00Z") }) {
  return createOperatorReaderService({ store: world.store, secret: SECRET, operatorOrgIds: OPS, now: () => new Date(clock.at) });
}

test("A20_READER_NAMES the value is operator-reader in code and data and Read-only admin on pages; it holds only live and unpaused", () => {
  assert.equal(OPERATOR_READER, "operator-reader");
  assert.equal(OPERATOR_READER_LABEL, "Read-only admin");
  assert.equal(operatorReadAccessHolds({ live: true, paused: false }), true);
  assert.equal(operatorReadAccessHolds({ live: false, paused: false }), false);
  assert.equal(operatorReadAccessHolds({ live: true, paused: true }), false, "a paused person reads nothing");
});

test("A20_READER_CONFIRM a preview writes nothing and the confirm applies exactly the reviewed change", async () => {
  const world = memoryStore();
  const svc = service(world);
  const preview = await svc.preview(ADMIN, request());
  assert.ok(preview.ok && preview.kind === "change");
  assert.equal(preview.before, false);
  assert.equal(preview.after, true);
  assert.equal(world.readers.size, 0, "a preview writes nothing");
  assert.equal(world.events.length, 0);
  assert.deepEqual(await svc.confirm(ADMIN, request(), preview.token), { kind: "applied", before: false, after: true });
  assert.ok(world.readers.has(PERSON));
  assert.deepEqual(world.events, [{ action: "grant", actor: ADMIN, target: PERSON, orgId: "root", reason: "Reads reports for the audit" }]);

  const revoke = request({ action: "revoke", reason: "Audit finished" });
  const second = await svc.preview(ADMIN, revoke);
  assert.ok(second.ok && second.kind === "change");
  assert.equal(second.before, true);
  assert.equal(second.after, false);
  assert.deepEqual(await svc.confirm(ADMIN, revoke, second.token), { kind: "applied", before: true, after: false });
  assert.equal(world.readers.size, 0);
  assert.equal(world.events.length, 2);
});

test("A20_READER_CONFIRM a replayed, altered, foreign, cross-domain or expired token is refused and changes nothing", async () => {
  const clock = { at: Date.parse("2026-12-06T08:00:00Z") };
  const world = memoryStore({ grants: [...baseGrants, { principalId: "admin-2", orgId: "root", role: "admin", scope: "self" }] });
  const svc = service(world, clock);
  const preview = await svc.preview(ADMIN, request());
  assert.ok(preview.ok && preview.kind === "change");
  for (const altered of [request({ reason: "Something else entirely" }), request({ action: "revoke" }), request({ targetPrincipalId: STAFF })]) {
    assert.deepEqual(await svc.confirm(ADMIN, altered, preview.token), { kind: "refused", reason: "token_invalid" });
  }
  // Foreign: another admin presents this admin's token.
  assert.deepEqual(await svc.confirm("admin-2", request(), preview.token), { kind: "refused", reason: "token_invalid" });
  // A forged mac, and a store token for the same person, never verify.
  assert.deepEqual(await svc.confirm(ADMIN, request(), { ...preview.token, mac: "0".repeat(64) }), { kind: "refused", reason: "token_invalid" });
  const storeToken = issueStoreGrantToken({ secret: SECRET, callerId: ADMIN, request: { targetPrincipalId: PERSON, storeId: "11111111-2222-4333-8444-555555555555", action: "grant", reason: "Reads reports for the audit" }, held: false, now: new Date(clock.at) });
  assert.deepEqual(await svc.confirm(ADMIN, request(), storeToken), { kind: "refused", reason: "token_invalid" });
  assert.equal(world.events.length, 0);
  // Replayed: the first confirm applies, the second is refused.
  assert.equal((await svc.confirm(ADMIN, request(), preview.token)).kind, "applied");
  assert.deepEqual(await svc.confirm(ADMIN, request(), preview.token), { kind: "refused", reason: "token_already_used" });
  // Expired: 15 minutes later.
  const revoke = request({ action: "revoke" });
  const late = await svc.preview(ADMIN, revoke);
  assert.ok(late.ok && late.kind === "change");
  clock.at += 15 * 60 * 1000;
  assert.deepEqual(await svc.confirm(ADMIN, revoke, late.token), { kind: "refused", reason: "token_expired" });
  assert.equal(world.events.length, 1);
  assert.deepEqual(verifyOperatorReaderToken({ secret: SECRET, token: late.token, callerId: ADMIN, request: revoke, now: new Date(clock.at) }), { ok: false, reason: "token_expired" });
  assert.deepEqual(verifyOperatorReaderToken({ secret: SECRET, token: late.token, callerId: ADMIN, request: revoke, now: new Date(clock.at - 1) }), { ok: true, held: true });
  // A token for the other state, under the same mac, is not this change's token.
  const odd = issueOperatorReaderToken({ secret: SECRET, callerId: ADMIN, request: revoke, held: true, now: new Date(clock.at - 60_000) });
  assert.deepEqual(verifyOperatorReaderToken({ secret: SECRET, token: { ...odd, before: "none" }, callerId: ADMIN, request: revoke, now: new Date(clock.at - 1) }), { ok: false, reason: "token_invalid" });
});

test("A20_READER_CONFIRM a change between preview and confirm is refused as state_changed", async () => {
  const world = memoryStore();
  const svc = service(world);
  const preview = await svc.preview(ADMIN, request());
  assert.ok(preview.ok && preview.kind === "change");
  world.readers.add(PERSON); // given by another admin meanwhile
  assert.deepEqual(await svc.confirm(ADMIN, request(), preview.token), { kind: "refused", reason: "state_changed" });
  assert.equal(world.events.length, 0);
});

test("A20_READER_GUARDS only operator admins give or take it away; staff, finance, company roles and the reader itself do not", async () => {
  const world = memoryStore({ grants: [...baseGrants,
    { principalId: "root-admin", orgId: "root", role: "admin", scope: "self" },
    { principalId: "second-op-admin", orgId: "root-2", role: "admin", scope: "self" },
    { principalId: "finance-1", orgId: "root", role: "finance", scope: "subtree" },
    { principalId: "company-admin", orgId: "acme", role: "admin", scope: "subtree" },
    { principalId: "owner-1", orgId: "acme", role: "org-owner", scope: "subtree" },
    { principalId: "candidate-1", orgId: "root", role: "candidate", scope: "self" }], readers: ["reader-1"] });
  const svc = service(world);
  assert.deepEqual(await svc.preview(ADMIN, request({ targetPrincipalId: ADMIN })), { ok: false, reason: "self_change" });
  for (const caller of [STAFF, "finance-1", "company-admin", "owner-1", "candidate-1", "reader-1", "nobody"]) {
    assert.deepEqual(await svc.preview(caller, request()), { ok: false, reason: "not_allowed" }, caller);
  }
  // Staff over the operator opens the Access pages, but does not give read-only admin.
  assert.equal(mayOpenAccessAdmin([{ orgId: "root", role: "staff", scope: "subtree" }], OPS), true);
  assert.equal(mayManageOperatorReaders([{ orgId: "root", role: "staff", scope: "subtree" }], OPS), false);
  // An admin on an operator organization at either scope does, recorded at that organization.
  const narrow = await svc.preview("root-admin", request());
  assert.ok(narrow.ok && narrow.kind === "change");
  assert.ok((await svc.preview("second-op-admin", request())).ok);
  assert.equal(operatorReaderManagerOrg([{ orgId: "root-2", role: "admin", scope: "self" }, { orgId: "root", role: "admin", scope: "subtree" }], OPS), "root",
    "the first operator organization, by id, whatever order the grants were read in");
  assert.equal(operatorReaderManagerOrg([{ orgId: "root", role: "admin", scope: "galaxy" }], OPS), undefined, "an unknown scope is no grant");
  assert.deepEqual(await svc.preview(ADMIN, request({ targetPrincipalId: "ghost" })), { ok: false, reason: "unknown_person" });
  assert.equal(world.events.length, 0);
});

test("A20_READER_GUARDS a grant already held is a no-op, a revoke not held is refused, and nothing is given while paused", async () => {
  const world = memoryStore({ readers: [PERSON], paused: [STAFF] });
  const svc = service(world);
  const same = await svc.preview(ADMIN, request());
  assert.ok(same.ok && same.kind === "unchanged");
  assert.ok(!("token" in same), "an unchanged preview issues no token");
  assert.deepEqual(await svc.preview(ADMIN, request({ targetPrincipalId: STAFF, action: "revoke" })), { ok: false, reason: "not_held" });
  assert.deepEqual(await svc.preview(ADMIN, request({ targetPrincipalId: STAFF })), { ok: false, reason: "paused" });
  assert.equal(world.events.length, 0);
});

test("A20_READER_GUARDS the decision checks hold on their own", () => {
  const snapshot: OperatorReaderSnapshot = {
    callerGrants: [{ orgId: "root", role: "admin", scope: "subtree" }], targetExists: true, held: false, paused: false,
  };
  assert.deepEqual(decideOperatorReader(ADMIN, request(), snapshot, OPS), { kind: "apply", before: false, after: true, orgId: "root" });
  assert.deepEqual(decideOperatorReader(PERSON, request(), snapshot, OPS), { kind: "refused", reason: "self_change" });
  assert.deepEqual(decideOperatorReader(ADMIN, request(), { ...snapshot, callerGrants: [{ orgId: "acme", role: "admin", scope: "subtree" }] }, OPS), { kind: "refused", reason: "not_allowed" });
  assert.deepEqual(decideOperatorReader(ADMIN, request(), { ...snapshot, targetExists: false }, OPS), { kind: "refused", reason: "unknown_person" });
  assert.deepEqual(decideOperatorReader(ADMIN, request(), { ...snapshot, paused: true }, OPS), { kind: "refused", reason: "paused" });
  assert.deepEqual(decideOperatorReader(ADMIN, request({ action: "revoke" }), { ...snapshot, held: true, paused: true }, OPS), { kind: "apply", before: true, after: false, orgId: "root" },
    "taking it away is still allowed while paused");
  assert.deepEqual(decideOperatorReader(ADMIN, request({ action: "revoke" }), snapshot, OPS), { kind: "refused", reason: "not_held" });
});

test("A20_READER_OPENS_NOTHING read-only admin adds no grant, so the grant-based checks see nothing", () => {
  // A reader-only principal reads no grants: the Access pages and reports stay closed.
  assert.equal(mayOpenAccessAdmin([], OPS), false);
  assert.deepEqual(reportAccess([], OPS), { operations: false, finance: false });
  assert.equal(mayManageOperatorReaders([], OPS), false);
});

test("A20_READER_PARSE only a valid person, action and reason make a change", () => {
  assert.deepEqual(parseOperatorReaderChange({ targetPrincipalId: PERSON, action: "grant", reason: "  Reads reports\r\nfor the audit  " }),
    { targetPrincipalId: PERSON, action: "grant", reason: "Reads reports\nfor the audit" });
  for (const raw of [
    { targetPrincipalId: "", action: "grant", reason: "Reads reports" },
    { targetPrincipalId: "a b", action: "grant", reason: "Reads reports" },
    { targetPrincipalId: "x".repeat(257), action: "grant", reason: "Reads reports" },
    { targetPrincipalId: PERSON, action: "give", reason: "Reads reports" },
    { targetPrincipalId: PERSON, action: "grant", reason: "ok" },
    { targetPrincipalId: PERSON, action: "grant", reason: "x".repeat(501) },
    { targetPrincipalId: PERSON, action: "grant", reason: "Reads\u0007reports" },
    { targetPrincipalId: PERSON, action: "grant" },
    { targetPrincipalId: 7, action: "grant", reason: "Reads reports" },
  ]) {
    assert.equal(parseOperatorReaderChange(raw), undefined, JSON.stringify(raw));
  }
  assert.ok(parseOperatorReaderChange({ targetPrincipalId: PERSON, action: "revoke", reason: "x".repeat(500) }));
});

test("A20_OPTIN_PAGES only known pages switch on; unset or empty is none; an unknown name stops startup", () => {
  assert.deepEqual([...parseOperatorReaderPages(undefined)], []);
  assert.deepEqual([...parseOperatorReaderPages("")], []);
  assert.deepEqual([...parseOperatorReaderPages(" , ")], []);
  assert.deepEqual([...parseOperatorReaderPages(" operations ")], ["operations"]);
  assert.deepEqual([...parseOperatorReaderPages("operations,operations")], ["operations"]);
  assert.deepEqual([...parseOperatorReaderPages("people")], ["people"]);
  assert.deepEqual([...parseOperatorReaderPages("people, operations")].sort(), ["operations", "people"]);
  for (const raw of ["reports", "operations,organizations", "PEOPLE", "people/1"]) {
    try {
      parseOperatorReaderPages(raw);
    } catch (error) {
      assert.match((error as Error).message, /OPERATOR_READER_PAGES names an unknown page/, raw);
      continue;
    }
    assert.fail(`accepted ${raw}`);
  }
});

test("A20_OPTIN_AUTHORITY staff as before; a live reader only on a switched-on page; the reader is not read while the page is off", async () => {
  const asked: string[] = [];
  const staff = { async isStaff(id: string) { return id === "staff-1" || id === "both-1"; } };
  const readers = { async operatorReadAccess(id: string) { asked.push(id); return id === "reader-1" || id === "both-1"; } };
  const off = operatorReaderAuthority(staff, readers, parseOperatorReaderPages(undefined), "operations");
  assert.equal(await off.isStaff("staff-1"), true);
  assert.equal(await off.isStaff("reader-1"), false);
  assert.equal(await off.isReaderOnly("reader-1"), false);
  assert.deepEqual(asked, [], "a page that is off never reads read-only admin");
  const unwired = operatorReaderAuthority(staff, undefined, parseOperatorReaderPages("operations"), "operations");
  assert.equal(await unwired.isStaff("reader-1"), false);
  const on = operatorReaderAuthority(staff, readers, parseOperatorReaderPages("operations"), "operations");
  assert.equal(await on.isStaff("staff-1"), true);
  assert.deepEqual(asked, [], "staff are answered without reading read-only admin");
  assert.equal(await on.isStaff("reader-1"), true);
  assert.equal(await on.isStaff("nobody"), false);
  assert.equal(await on.isReaderOnly("reader-1"), true);
  assert.equal(await on.isReaderOnly("staff-1"), false, "staff are never treated as read-only");
  assert.equal(await on.isReaderOnly("both-1"), false, "staff who also hold read-only admin keep the staff page");
  assert.equal(await on.isReaderOnly("nobody"), false);
});

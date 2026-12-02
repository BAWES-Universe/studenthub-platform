import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { InMemoryCatalogueStore, ReferenceCatalogue, CatalogueError } from "@studenthub/reference-catalogue";
import type { CatalogueActor } from "@studenthub/reference-catalogue";

const staff: CatalogueActor = { principalRef: "a".repeat(64), orgId: randomUUID(), role: "staff" };
const admin: CatalogueActor = { principalRef: "b".repeat(64), orgId: randomUUID(), role: "admin" };
const candidate: CatalogueActor = { principalRef: "c".repeat(64), orgId: randomUUID(), role: "candidate" };
const recruiter: CatalogueActor = { principalRef: "d".repeat(64), orgId: randomUUID(), role: "recruiter" };

function service(now = "2026-09-14T12:00:00.000Z") {
  return new ReferenceCatalogue(new InMemoryCatalogueStore(), () => new Date(now));
}

test("SHU166_PENDING_NOT_LISTED candidate university and major submissions remain hidden until staff approval", async () => {
  const catalogue = service();
  const university = await catalogue.submit(candidate, "university", { name: "Kuwait University", code: "KU" });
  const major = await catalogue.submit(candidate, "major", { name: "Computer Science" });
  assert.equal(university.status, "pending");
  assert.equal(major.status, "pending");
  assert.deepEqual((await catalogue.list("university")).items, [], "SHU166_PENDING_NOT_LISTED pending submission must not enter public list");
  const approved = await catalogue.moderate(staff, university.id, "approved");
  assert.equal(approved.status, "approved");
  assert.deepEqual((await catalogue.list("university")).items.map(({ name }) => name), ["Kuwait University"]);
  await assert.rejects(() => catalogue.moderate(admin, university.id, "approved"), (error: unknown) =>
    error instanceof CatalogueError && error.code === "catalogue_submission_not_pending");
});

test("SHU166_RECRUITER_WRITE existing roles permit staff/admin CRUD and refuse recruiter or candidate privilege escalation", async () => {
  const catalogue = service();
  await assert.rejects(() => catalogue.create(recruiter, "bank", { name: "Bank" }), (error: unknown) =>
    error instanceof CatalogueError && error.code === "catalogue_write_forbidden", "SHU166_RECRUITER_WRITE recruiter cannot create catalogue item");
  await assert.rejects(() => catalogue.create(candidate, "bank", { name: "Bank" }), CatalogueError);
  await assert.rejects(() => catalogue.submit(staff, "university", { name: "University" }), CatalogueError);
  await assert.rejects(() => catalogue.submit(candidate, "bank", { name: "Bank" }), (error: unknown) =>
    error instanceof CatalogueError && error.code === "catalogue_type_not_submittable");
  const item = await catalogue.create(staff, "bank", { name: "First Bank", code: "FB" });
  assert.equal((await catalogue.update(admin, "bank", item.id, { name: "First Bank Kuwait", code: "FBK" })).code, "FBK");
  assert.equal((await catalogue.remove(staff, "bank", item.id)).status, "deleted");
});

test("SHU166_HISTORICAL_RESOLVE soft deletion removes public discovery while retaining historical resolution", async () => {
  const catalogue = service();
  const item = await catalogue.create(admin, "major", { name: "Accounting" });
  const removed = await catalogue.remove(admin, "major", item.id);
  assert.equal(removed.status, "deleted");
  assert.deepEqual((await catalogue.list("major")).items, []);
  assert.deepEqual(await catalogue.resolveHistorical("major", item.id), removed,
    "SHU166_HISTORICAL_RESOLVE deleted catalogue id remains resolvable for old records");
  await assert.rejects(() => catalogue.update(admin, "major", item.id, { name: "Changed" }), CatalogueError);
});

test("SHU166_STABLE_PAGE keyset pagination is deterministic across inserts and ties", async () => {
  const catalogue = service();
  await catalogue.create(staff, "university", { name: "Alpha University" });
  await catalogue.create(staff, "university", { name: "Charlie University" });
  const first = await catalogue.list("university", { pageSize: 1 });
  assert.deepEqual(first.items.map((item) => item.name), ["Alpha University"]);
  assert.ok(first.nextCursor);
  await catalogue.create(staff, "university", { name: "Bravo University" });
  const second = await catalogue.list("university", { pageSize: 1, cursor: first.nextCursor });
  const third = await catalogue.list("university", { pageSize: 1, cursor: second.nextCursor });
  assert.deepEqual([...first.items, ...second.items, ...third.items].map((item) => item.name),
    ["Alpha University", "Bravo University", "Charlie University"], "SHU166_STABLE_PAGE no duplicate or skipped row");
  await assert.rejects(() => catalogue.list("major", { cursor: first.nextCursor }), (error: unknown) =>
    error instanceof CatalogueError && error.code === "invalid_cursor");
});

test("a name whose lowercase form outgrows the cursor is refused, so every page stays reachable", async () => {
  const catalogue = service();
  await assert.rejects(() => catalogue.create(staff, "brand", { name: "\u0130".repeat(101) }), (error: unknown) =>
    error instanceof CatalogueError && error.code === "invalid_catalogue_name");
  await catalogue.create(staff, "brand", { name: "A" });
  await catalogue.create(staff, "brand", { name: "\u0130".repeat(100) });
  await catalogue.create(staff, "brand", { name: "zz" });
  const first = await catalogue.list("brand", { pageSize: 2 });
  const second = await catalogue.list("brand", { pageSize: 2, cursor: first.nextCursor });
  assert.deepEqual([...first.items, ...second.items].map((item) => item.name), ["A", "\u0130".repeat(100), "zz"]);
});

test("closed input rejects extra fields, unsafe text, bad codes, bad ids and duplicate active names", async () => {
  const catalogue = service();
  await assert.rejects(() => catalogue.create(admin, "tag", { name: "Safe", hidden: true }), CatalogueError);
  await assert.rejects(() => catalogue.create(admin, "tag", { name: "unsafe\u0000" }), CatalogueError);
  await assert.rejects(() => catalogue.create(admin, "tag", { name: "Safe", code: "spaces not allowed" }), CatalogueError);
  await catalogue.create(admin, "tag", { name: "  Graduate   role " });
  await assert.rejects(() => catalogue.create(admin, "tag", { name: "graduate role" }), (error: unknown) =>
    error instanceof CatalogueError && error.code === "catalogue_conflict");
  await assert.rejects(() => catalogue.remove(admin, "tag", "not-an-id"), (error: unknown) =>
    error instanceof CatalogueError && error.code === "invalid_catalogue_id");
});

test("submission cursors must carry a real timestamp, so a forged one is a 400 and never reaches the store", async () => {
  const catalogue = service();
  await catalogue.submit(candidate, "university", { name: "Kuwait University" });
  await catalogue.submit(candidate, "university", { name: "Gulf University" });
  const first = await catalogue.submissions(staff, { status: "pending", pageSize: 1 });
  assert.ok(first.nextCursor);
  assert.equal((await catalogue.submissions(staff, { status: "pending", pageSize: 1, cursor: first.nextCursor })).items.length, 1);
  const decoded = JSON.parse(Buffer.from(first.nextCursor, "base64url").toString("utf8")) as Record<string, unknown>;
  for (const sortKey of ["not-a-date", "2026-02-30T00:00:00.000Z", "2026-09-14 12:00:00"]) {
    const forged = Buffer.from(JSON.stringify({ ...decoded, sortKey }), "utf8").toString("base64url");
    await assert.rejects(() => catalogue.submissions(staff, { status: "pending", cursor: forged }), (error: unknown) =>
      error instanceof CatalogueError && error.code === "invalid_cursor" && error.status === 400);
  }
});

test("CATALOGUE_EXPECTED_VERSION an update or removal with an expected version writes only at that version", async () => {
  let clock = Date.parse("2026-12-02T09:00:00.000Z");
  const catalogue = new ReferenceCatalogue(new InMemoryCatalogueStore(), () => new Date(clock += 1000));
  const item = await catalogue.create(staff, "bank", { name: "Alpha" });
  const moved = await catalogue.update(admin, "bank", item.id, { name: "Moved" });
  const code = (error: unknown) => error instanceof CatalogueError ? [error.code, error.status] : error;
  await assert.rejects(() => catalogue.update(staff, "bank", item.id, { name: "Stale" }, { expectedUpdatedAt: item.updatedAt }),
    (error) => { assert.deepEqual(code(error), ["catalogue_item_changed", 409], "CATALOGUE_EXPECTED_VERSION a stale update is a 409"); return true; });
  await assert.rejects(() => catalogue.remove(staff, "bank", item.id, { expectedUpdatedAt: item.updatedAt }),
    (error) => { assert.deepEqual(code(error), ["catalogue_item_changed", 409], "CATALOGUE_EXPECTED_VERSION a stale removal is a 409"); return true; });
  assert.equal((await catalogue.resolveHistorical("bank", item.id))?.name, "Moved", "CATALOGUE_EXPECTED_VERSION a stale write changes nothing");
  assert.equal((await catalogue.resolveHistorical("bank", item.id))?.status, "active", "CATALOGUE_EXPECTED_VERSION a stale removal removes nothing");
  const current = await catalogue.update(staff, "bank", item.id, { name: "Current" }, { expectedUpdatedAt: moved.updatedAt });
  assert.equal(current.name, "Current", "CATALOGUE_EXPECTED_VERSION the current version is written");
  await catalogue.remove(staff, "bank", item.id, { expectedUpdatedAt: current.updatedAt });
  await assert.rejects(() => catalogue.remove(staff, "bank", item.id, { expectedUpdatedAt: current.updatedAt }),
    (error) => { assert.deepEqual(code(error), ["catalogue_item_not_found", 404], "CATALOGUE_EXPECTED_VERSION a removed entry stays not found"); return true; });
});

test("CATALOGUE_ONCE_ID a create under a caller's id happens once; the second is the conflict", async () => {
  const catalogue = service();
  const id = randomUUID();
  const first = await catalogue.create(staff, "bank", { name: "Once" }, { id });
  assert.equal(first.id, id, "CATALOGUE_ONCE_ID the entry takes the caller's id");
  await assert.rejects(() => catalogue.create(staff, "bank", { name: "Other name" }, { id }),
    (error) => { assert.ok(error instanceof CatalogueError && error.status === 409, "CATALOGUE_ONCE_ID the same id again is a 409"); return true; });
  assert.equal((await catalogue.resolveHistorical("bank", id))?.name, "Once", "CATALOGUE_ONCE_ID the first entry is kept");
  await assert.rejects(() => catalogue.create(staff, "bank", { name: "Bad" }, { id: "not-a-uuid" }), CatalogueError);
});

test("CATALOGUE_VERSION_MOVES two writes in one clock millisecond leave two versions, so the first review cannot overwrite the second", async () => {
  const catalogue = service("2026-12-02T09:00:00.000Z");
  const item = await catalogue.create(staff, "bank", { name: "Same tick" });
  const first = await catalogue.update(staff, "bank", item.id, { name: "First" });
  const second = await catalogue.update(admin, "bank", item.id, { name: "Second" });
  assert.notEqual(first.updatedAt, item.updatedAt, "CATALOGUE_VERSION_MOVES the first write moves the version");
  assert.notEqual(second.updatedAt, first.updatedAt, "CATALOGUE_VERSION_MOVES the second write in the same millisecond moves it again");
  await assert.rejects(() => catalogue.update(staff, "bank", item.id, { name: "Reviewed first" }, { expectedUpdatedAt: first.updatedAt }),
    (error) => { assert.ok(error instanceof CatalogueError && error.code === "catalogue_item_changed", "CATALOGUE_VERSION_MOVES a review of the first state is stale"); return true; });
  const removed = await catalogue.remove(staff, "bank", item.id, { expectedUpdatedAt: second.updatedAt });
  assert.notEqual(removed.updatedAt, second.updatedAt, "CATALOGUE_VERSION_MOVES a removal in the same millisecond moves it too");
  assert.equal((await catalogue.resolveHistorical("bank", item.id))?.name, "Second");
});

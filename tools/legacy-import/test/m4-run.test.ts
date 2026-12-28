import assert from "node:assert/strict";
import test from "node:test";

import { M4_ID_MAPPED, M4_SOURCES, planM4, readM4Sources, vanishedFromLegacy, receiptSafe, runM4, sourceSql, type M4Sources, type M4Table, type M4Writers } from "../src/m4-run.js";
import { errorCode, receipt } from "../src/m4-cli.js";
import { bind } from "../src/twin/staging.js";

// Synthetic legacy rows only. SECRET marks every value that must never reach a report.
const SECRET = "Secret";
function sources(): M4Sources {
  const empty = Object.fromEntries(Object.keys(M4_SOURCES).map((t) => [t, []])) as unknown as Record<M4Table, Record<string, unknown>[]>;
  return {
    ...empty,
    mall: [{ mall_uuid: "m-1", mall_name_en: `${SECRET} Mall` }],
    brand: [{ brand_uuid: "b-1", company_id: 7, brand_name_en: `${SECRET} Brand` }, { brand_uuid: "b-2", company_id: 404, brand_name_en: `${SECRET} Other` }],
    company: [{ company_id: 7, parent_company_id: null, company_name: `${SECRET} Co`, deleted: 0 }, { company_id: 8, company_name: `${SECRET} Gone`, deleted: 1 }, { company_id: "x", company_name: `${SECRET} Bad` }],
    store: [{ store_id: 1, company_id: 7, brand_uuid: "b-1", mall_uuid: "m-1", store_name: `${SECRET} Store`, store_location: `${SECRET} Block`, deleted: 0 },
      { store_id: 2, company_id: 7, brand_uuid: "b-2", store_name: `${SECRET} Store 2`, deleted: 0 }],
    contact: [{ contact_uuid: "p-1", contact_name: `${SECRET} Person`, contact_email: "secret@example.com", deleted: 0 }],
    company_contact: [
      { company_contact_uuid: "l-1", contact_uuid: "p-1", company_id: 7, contact_position: `${SECRET} Role`, allow_access: 0 },
      { company_contact_uuid: "l-2", contact_uuid: "p-1", company_id: 7, allow_access: 1 },
      { company_contact_uuid: "l-3", contact_uuid: "p-1", company_id: 7, allow_access: null },
    ],
    contact_phone: [{ phone_uuid: "f-1", contact_uuid: "p-1", phone_number: "+965 5000 0001" }],
  };
}

const run = (writers: M4Writers | null) => {
  const input = sources();
  return runM4(input, writers && { writers, invocation: "synthetic", policy: "staffOnly" }, "2026-11-23T00:00:00.000Z",
    planM4(input, "2026-11-23", Buffer.alloc(32, 3)));
};

test("legacy access reads exactly the necessary fields and no credentials", () => {
  assert.deepEqual(M4_SOURCES.store_manager, ["store_manager_uuid", "store_id", "company_id", "name", "email", "email_verification", "updated_at"]);
  assert.deepEqual(M4_SOURCES.contact, ["contact_uuid", "contact_name", "contact_email", "contact_email_verification", "deleted"]);
  assert.ok(M4_SOURCES.store.includes("store_manager_uuid"));
  for (const columns of Object.values(M4_SOURCES)) for (const column of columns) assert.doesNotMatch(column, /password|auth_key|token|reset|otp|one_time/);
});

test("every source statement selects only its listed columns and passes the legacy binder", () => {
  for (const table of Object.keys(M4_SOURCES) as M4Table[]) {
    const sql = sourceSql(table);
    assert.equal(bind(sql, []), sql);
    assert.equal(sql, `SELECT JSON_OBJECT(${M4_SOURCES[table].map((c) => `'${c}', \`${c}\``).join(", ")}) FROM \`${table}\``);
  }
});

test("a failed read stops the run with a fixed code naming the table, never the reader's text", async () => {
  const reader = { rows: async (sql: string) => { if (sql.includes("FROM `store`")) throw new Error(`${SECRET} row text`); return []; } };
  await assert.rejects(readM4Sources(reader), (e: Error) => e.message === "m4.read.store");
});

test("a plan maps every step in order, writes nothing, and its report and receipt carry no legacy text", async () => {
  const report = await run(null);
  assert.equal(report.mode, "plan");
  assert.equal(report.ok, true);
  assert.deepEqual(report.steps.map((s) => s.step), [
    "catalogue.country", "catalogue.currency", "catalogue.bank", "catalogue.tag", "catalogue.brand", "catalogue.mall",
    "catalogue.university", "catalogue.area", "company", "brand_company", "store", "company_contact", "legacy_access", "candidate", "candidate_contact"]);
  const by = new Map(report.steps.map((s) => [s.step, s]));
  // A row with no usable id is counted under its rule but has no id to list.
  assert.deepEqual([by.get("company")!.legacy, by.get("company")!.mapped, by.get("company")!.rules, by.get("company")!.issueIds],
    [3, 1, { "company.archived": 1, "company.badId": 1 }, { "company.archived": ["8"] }]);
  assert.deepEqual(by.get("store")!.issueIds, { "store.brandOtherCompany": ["2"] });
  assert.deepEqual(by.get("company_contact")!.issueIds, { "contact.access": ["l-2"], "contact.badAccess": ["l-3"] });
  assert.ok(report.steps.every((s) => s.write === undefined));
  const text = JSON.stringify(report) + receipt(report).join("\n");
  assert.ok(!text.includes(SECRET) && !text.includes("example.com") && !text.includes("5000"));
  assert.ok(receiptSafe(report));
});

test("write mode calls each store once, in dependency order, and the report keeps ids and codes only", async () => {
  const calls: string[] = [];
  const done = (n: number) => ({ inserted: n, unchanged: 0, conflicts: [], refused: [] });
  const writers: M4Writers = {
    catalogue: async (table, items) => { calls.push(`catalogue.${table}`); return { ...done(items.length), merged: 0, adopted: 0 }; },
    companies: async (rows) => { calls.push("company"); return done(rows.length); },
    brandLinks: async (rows) => { calls.push("brand_company"); return { inserted: 1, unchanged: 0, conflicts: [], refused: rows.slice(1).map((r) => ({ legacyId: r.brandLegacyId, code: "no_organization" })) }; },
    stores: async (rows) => { calls.push("store"); return done(rows.length); },
    contacts: async (rows) => { calls.push("company_contact"); return { inserted: 0, unchanged: 0, conflicts: rows.map((r) => ({ legacyId: r.legacyId, existingDigest: "a".repeat(64), incomingDigest: "b".repeat(64) })), refused: [] }; },
    legacyAccess: async (rows) => { calls.push("legacy_access"); return { ...done(rows.length), stale: [], withdrawn: 0, issues: [] }; },
    people: async (rows) => { calls.push("candidate"); return done(rows.length); },
    personContacts: async (rows) => { calls.push("candidate_contact"); return done(rows.length); },
  };
  const report = await run(writers);
  assert.deepEqual(calls, report.steps.map((s) => s.step));
  assert.equal(report.ok, false);
  const by = new Map(report.steps.map((s) => [s.step, s]));
  assert.deepEqual(by.get("brand_company")!.write!.refused, { no_organization: ["b-2"] });
  assert.deepEqual(by.get("company_contact")!.write!.conflicts, ["l-1"]);
  assert.ok(!JSON.stringify(report).includes(SECRET));
});

test("a writer result that would carry free text into the report is refused", async () => {
  const writers = {
    catalogue: async () => ({ inserted: 0, unchanged: 0, conflicts: [], refused: [] }),
    companies: async () => ({ inserted: 0, unchanged: 0, conflicts: [], refused: [{ legacyId: `${SECRET} name`, code: "invalid" }] }),
  } as unknown as M4Writers;
  await assert.rejects(run(writers), (e: Error) => e.message === "m4.report.unsafeRefusal");
});

test("the CLI prints our own codes as they are, camel case included, and masks any other error", () => {
  for (const code of ["m4.read.store", "m4.badSourceName", "m4.report.unsafeRefusal", "m4.report.unsafe"]) assert.equal(errorCode(new Error(code)), code);
  for (const other of [`${SECRET} value`, "m4.read.store: Secret", "m4.", "m4..x", "duplicate key value (secret@example.com)"]) assert.equal(errorCode(new Error(other)), "m4.failed");
  assert.equal(errorCode("m4.read.store"), "m4.failed");
});

test("the run reads M-1's people and contact columns through the same allowlist, and nothing else", async () => {
  const { M1_SOURCES } = await import("../src/m1-people.js");
  for (const [table, columns] of Object.entries(M1_SOURCES)) {
    const listed = M4_SOURCES[table as M4Table] as readonly string[];
    for (const column of columns) assert.ok(listed.includes(column), `${table}.${column}`);
  }
  // Exactly the two slices' columns: the contact values are read on purpose (staged apart, the
  // civil ID sealed, the address only as an HMAC); a password hash or bank detail never is.
  const { M1_CONTACT_SOURCES } = await import("../src/m1-contact.js");
  assert.deepEqual([...M4_SOURCES.candidate].sort(), [...new Set([...M1_SOURCES.candidate, ...M1_CONTACT_SOURCES.candidate])].sort());
  for (const column of ["candidate_password_hash", "candidate_iban", "candidate_auth_key", "candidate_password_reset_token"]) {
    assert.ok(!(M4_SOURCES.candidate as readonly string[]).includes(column), column);
  }
});

test("M-7 deletions match legacy ids by each mapper's own id rule: padded ids are present, ids legacy no longer has or that fail the rule are vanished", () => {
  const src = sources();
  const rows = {
    ...src,
    mall: [{ mall_uuid: " m-1 " }],
    company: [{ company_id: " 7" }, { company_id: "x" }],
    store: [{ store_id: "1 " }, { store_id: 2 }],
    company_contact: [{ company_contact_uuid: "\tl-1 " }],
    candidate: [{ candidate_id: " 31 " }, { candidate_id: "007" }],
  } as M4Sources;
  const mapped = [
    { legacyTable: "mall", entity: "catalogue_item", legacyId: "m-1" },
    { legacyTable: "company", entity: "organization", legacyId: "7" },
    { legacyTable: "company", entity: "organization", legacyId: "x" },
    { legacyTable: "store", entity: "organization_store", legacyId: "1" },
    { legacyTable: "store", entity: "organization_store", legacyId: "2" },
    { legacyTable: "store", entity: "organization_store", legacyId: "3" },
    { legacyTable: "company_contact", entity: "company_contact", legacyId: "l-1" },
    { legacyTable: "candidate", entity: "person_snapshot", legacyId: "31" },
    { legacyTable: "candidate", entity: "person_snapshot", legacyId: "7" },
  ];
  const out = vanishedFromLegacy(rows, mapped);
  assert.deepEqual(Object.keys(out).sort(), Object.keys(M4_ID_MAPPED).sort());
  assert.deepEqual(
    Object.fromEntries(Object.entries(out).filter(([, ids]) => ids.length > 0)),
    // "x" fails the company rule and "007" the person rule, so neither makes a mapped id present; store 3 is gone.
    { company: ["x"], store: ["3"], candidate: ["7"] },
  );
});

import assert from "node:assert/strict";
import test from "node:test";
import { emailDigest } from "@studenthub/db/import";
import { mapLegacyAccess } from "../src/m4-access-offers.js";

const digestKey = Buffer.alloc(32, 6);
const member = { company_contact_uuid: "m", contact_uuid: "p", company_id: 1, allow_access: 1 };
const person = { contact_uuid: "p", contact_name: "Sample", contact_email: " Name@Example.invalid ", contact_email_verification: 1, deleted: 0 };
const manager = { store_manager_uuid: "m", email: "name@example.invalid", email_verification: 1, company_id: 2, store_id: 9, name: null };
const store = { store_id: 9, company_id: 1, deleted: 0, store_name: "Sample store" };
const base = {
  company: [{ company_id: 1, parent_company_id: 2, deleted: 0, company_name: "Child" }, { company_id: 2, deleted: 0, company_name: "Parent" }],
  contact: [person], company_contact: [member], store_manager: [], store: [store], brand: [],
};
type Sources = Parameters<typeof mapLegacyAccess>[0];
const plan = (overrides: Partial<Sources> = {}, key = digestKey) => mapLegacyAccess({ ...base, ...overrides }, key);
const rules = (input: Partial<Sources>) => {
  const { excluded, eligibility } = plan(input);
  return [...excluded, ...eligibility].map((i) => i.rule);
};

test("access eligibility requires a live, imported organization, store and person, in that order", () => {
  for (const [overrides, rule] of [
    [{ company: [], contact: [] }, "access.noCompany"],
    [{ company: [{ ...base.company[1], deleted: 1 }, base.company[0]!] }, "access.noCompany"],
    [{ company_contact: [], store: [], store_manager: [manager] }, "access.noStore"],
    [{ company_contact: [], store: [{ ...store, deleted: 1 }], store_manager: [manager] }, "access.noStore"],
    [{ contact: [] }, "access.personDeleted"],
    [{ contact: [{ ...person, deleted: 1 }] }, "access.personDeleted"],
    [{ contact: [{ ...person, deleted: null }] }, "access.personDeleted"],
    [{ company_contact: [], store: [{ ...store, store_manager_uuid: "p" }], contact: [] }, "access.personDeleted"],
    [{ company_contact: [{ ...member, company_contact_uuid: null }] }, "access.badId"],
  ] as const) {
    assert.deepEqual(rules(overrides), [rule]);
    assert.equal(plan(overrides).rows.length, 0);
  }
  assert.deepEqual(rules({ company_contact: [member, member] }), ["access.duplicateId", "access.duplicateId"]);
  assert.deepEqual(rules({ contact: [person, person] }), ["access.personDeleted"]);
  for (const allow_access of [null, undefined, 0, "0", false, "yes", 2]) {
    const input = { company_contact: [{ ...member, allow_access }] };
    assert.deepEqual(rules(input), []);
    assert.deepEqual(plan(input).removed.unknown, [0, false, "0"].includes(allow_access ?? "unknown") ? [] : ["m"]);
  }
});

test("strict verification, no lookup HMAC on unusable input, shared ASCII-only normalization", () => {
  for (const flag of [null, undefined, 2, 0, false, "false", "true", "1 ", "0", true, "1", 1]) {
    const verified = flag === true || flag === 1 || flag === "1";
    for (const input of [
      { contact: [{ ...person, contact_email_verification: flag }] },
      { company_contact: [], store_manager: [{ ...manager, email_verification: flag }] },
    ]) {
      const result = plan(input);
      assert.equal(result.eligibility[0]?.rule, verified ? "access.eligible" : "access.unverified");
      assert.equal(result.rows[0]?.emailHmac, verified ? emailDigest(digestKey, manager.email).toString("hex") : null);
    }
  }
  for (const email of ["é@example.invalid", "a".repeat(240) + "@example.invalid", null, "", "bad email"]) {
    const row = plan({ contact: [{ ...person, contact_email: email }] }).rows[0]!;
    assert.deepEqual([row.reason, row.emailHmac], ["access.unnormalisable", null]);
  }
});

test("manager takes precedence over a matching pointer before duplicate groups form per company", () => {
  const pair = { store_manager: [manager], store: [{ ...store, store_manager_uuid: "p" }], company_contact: [] };
  const one = plan(pair);
  assert.deepEqual(one.removed.collapsed, ["9:p"]);
  assert.deepEqual(one.excluded, [{ legacyId: "9:p", legacyTable: "store", rule: "access.storeDuplicate" }]);
  assert.deepEqual(one.eligibility, [{ legacyTable: "store_manager", legacyId: "m", rule: "access.eligible" }]);
  assert.equal(one.rows[0]?.companyLegacyId, "1");
  assert.equal(one.rows[0]?.contactDisplay, manager.email);
  assert.equal(plan({ ...pair, contact: [] }).rows[0]?.reason, null);
  const other = { ...member, company_id: 2, company_contact_uuid: "other" };
  const three = plan({ ...pair, company_contact: [member, other] });
  assert.deepEqual(three.rows.map((r) => [r.legacyTable, r.legacyId, r.reason]), [
    ["company_contact", "m", "access.emailDuplicate"], ["company_contact", "other", null], ["store_manager", "m", "access.emailDuplicate"],
  ]);
  assert.equal(three.legacy, 4);
  assert.deepEqual(three.rows, plan({ ...pair, company_contact: [other, member] }).rows);
  // A pointer without a matching manager row is never an offer: the legacy manager app signed in only as a store_manager row.
  assert.deepEqual(plan({ ...pair, store_manager: [] }).eligibility, [{ legacyId: "9:p", legacyTable: "store", rule: "access.pointerOnly" }]);
  assert.deepEqual(rules({ ...pair, store_manager: [{ ...manager, email: "other@example.invalid" }] }), ["access.pointerOnly", "access.eligible"]);
  assert.deepEqual(rules({ ...pair, store_manager: [{ ...manager, email_verification: 0 }] }), ["access.pointerOnly", "access.unverified"]);
  // The pointer still counts in its company's duplicate group, so the manager it shares an address with goes to staff too.
  assert.deepEqual(rules({ ...pair, store_manager: [{ ...manager, store_id: 8 }], store: [...pair.store, { ...store, store_id: 8 }] }),
    ["access.pointerOnly", "access.emailDuplicate"]);
  assert.deepEqual(plan({ ...pair, store_manager: [], contact: [{ ...person, contact_email_verification: 0 }] }).rows[0]?.reason, "access.unverified", "unverified wins over pointer-only");
  // A member who shares a company and a verified address with a pointer goes to staff as a duplicate; the pointer stays
  // pointer-only, whichever order the rows come in.
  const pointerPerson = { ...person, contact_uuid: "q", contact_name: "Pointer" };
  const shared = { contact: [person, pointerPerson], store_manager: [], store: [{ ...store, store_manager_uuid: "q" }], company_contact: [member] };
  const sharedRows = plan(shared).rows.map((r) => [r.legacyTable, r.legacyId, r.reason]);
  assert.deepEqual(sharedRows, [["company_contact", "m", "access.emailDuplicate"], ["store", "9:q", "access.pointerOnly"]]);
  assert.deepEqual(plan({ ...shared, contact: [pointerPerson, person] }).rows.map((r) => [r.legacyTable, r.legacyId, r.reason]), sharedRows);
  assert.deepEqual(plan({ ...shared, contact: [person, { ...pointerPerson, contact_email: "other@example.invalid" }] }).rows.map((r) => r.reason),
    [null, "access.pointerOnly"], "a pointer at another address leaves the member's offer alone");
});

test("source digests are keyed, separate from address lookup and bind unusable address changes", () => {
  const row = plan().rows[0]!;
  assert.equal(row.contactDisplay, "Sample  Name@Example.invalid ");
  assert.notEqual(row.digest, row.emailHmac);
  const renamed = plan({ contact: [{ ...person, contact_name: "Renamed" }] }).rows[0]!;
  assert.notEqual(row.digest, renamed.digest);
  assert.equal(row.emailHmac, renamed.emailHmac);
  assert.notEqual(row.digest, plan({}, Buffer.alloc(32, 7)).rows[0]?.digest);
  const unverified = { ...person, contact_email_verification: 0 };
  assert.notEqual(plan({ contact: [unverified] }).rows[0]?.digest, plan({ contact: [{ ...unverified, contact_email: "other@example.invalid" }] }).rows[0]?.digest);
  assert.throws(() => plan({}, Buffer.alloc(0)), /m4.contactKeys/);
});

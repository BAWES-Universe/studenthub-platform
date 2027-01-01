import assert from "node:assert/strict";
import test from "node:test";

import { m4HeldSourceSql, M4_HELD_SOURCES, planHeldPeople, twelveMonthsBefore, type M4HeldSources } from "../src/m4-heldpeople.js";

// Synthetic rows only.
const s = (x: Partial<Record<keyof typeof M4_HELD_SOURCES, readonly Record<string, unknown>[]>>): M4HeldSources =>
  ({ candidate: [], contract: [], transfer: [], transfer_candidate: [], ...x });
const cand = (id: number, extra: Record<string, unknown> = {}) => ({ candidate_id: id, deleted: 0, store_id: null, approved: 1, ...extra });

test("HELD_SOURCES reads no name, contact or free text", () => {
  for (const t of Object.keys(M4_HELD_SOURCES) as (keyof typeof M4_HELD_SOURCES)[]) assert.doesNotMatch(m4HeldSourceSql(t), /name|email|phone|civil|detail|note/);
});

test("HELD_PAYABLE by a live contract, a current store or a line in the last 12 months, never when deleted", () => {
  const p = planHeldPeople(s({
    candidate: [cand(1), cand(2, { store_id: 10 }), cand(3), cand(4), cand(5, { deleted: 1, store_id: 10 }), cand(6), cand(7)],
    contract: [
      { contract_uuid: "a", candidate_id: 1, deleted: 0, start_date: null, end_date: null },
      { contract_uuid: "b", candidate_id: 6, deleted: 0, start_date: "2026-01-01 00:00:00", end_date: "2026-12-30 00:00:00" },
      { contract_uuid: "c", candidate_id: 7, deleted: 1, start_date: null, end_date: null },
    ],
    transfer: [{ transfer_id: 100, deleted: 0, end_date: "2026-03-31" }, { transfer_id: 101, deleted: 0, end_date: "2025-12-30" }],
    transfer_candidate: [{ tc_id: 1, transfer_id: 100, candidate_id: 3, deleted: 0 }, { tc_id: 2, transfer_id: 101, candidate_id: 4, deleted: 0 }],
  }), "2026-12-31");
  assert.deepEqual(p.payable, ["1", "2", "3"]);
  assert.deepEqual(p.reasons, { contract: 1, store: 1, pay: 1 });
});

test("HELD_QUEUE syncs every candidate's approved flag, payable or not, complete only when every row was read whole", () => {
  const p = planHeldPeople(s({ candidate: [cand(1, { approved: 0 }), cand(2, { approved: 0, deleted: 1 }), cand(3)] }), "2026-12-31");
  assert.deepEqual([p.payable, p.unapproved], [[], ["1", "2"]]);
  assert.deepEqual(p.approval, [{ legacyCandidateId: "1", approved: false }, { legacyCandidateId: "2", approved: false }, { legacyCandidateId: "3", approved: true }]);
  assert.equal(p.approvalComplete, true);
  const partial = planHeldPeople(s({ candidate: [cand(1, { approved: null }), cand(3)] }), "2026-12-31");
  assert.deepEqual([partial.approval, partial.unreadable.approval, partial.approvalComplete], [[{ legacyCandidateId: "3", approved: true }], 1, false]);
  const badId = planHeldPeople(s({ candidate: [{ candidate_id: "x", deleted: 0, approved: 1 }, cand(3)] }), "2026-12-31");
  assert.equal(badId.approvalComplete, false);
});

test("HELD_UNREADABLE rows are counted and make no one payable", () => {
  const p = planHeldPeople(s({ candidate: [cand(1), { candidate_id: "x", deleted: 0 }],
    contract: [{ contract_uuid: "a", candidate_id: 1, deleted: 0, start_date: "garbage", end_date: null }] }), "2026-12-31");
  assert.deepEqual([p.payable, p.unreadable.candidate, p.unreadable.contract], [[], 1, 1]);
  assert.equal(twelveMonthsBefore("2028-02-29"), "2027-02-28");
});

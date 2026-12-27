import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresRecruitImportStore, runMigrations, type RecruitImportStory } from "@studenthub/db";
import { planRequests } from "../../../tools/legacy-import/src/recruit-requests.js";
import { planSuggestions, suggestionParents } from "../../../tools/legacy-import/src/recruit-suggestions.js";
import { planStories, storyHeldUuids, storyParents, storyReceipt } from "../../../tools/legacy-import/src/recruit-stories.js";

// Recruit import S1 (0711): a legacy story becomes read-only history on the exact imported card and that card's own
// request, with legacy's raw status and is_old kept opaque. Nothing native moves: no card stage, request status, pipeline
// event, note or outbox row. Synthetic rows only: every id below is invented, unique per run.
const URL = process.env.DATABASE_URL ?? "";
const OPS_ORG = `rstory-ops-${randomUUID()}`;
let pool: pg.Pool, store: PostgresRecruitImportStore, authz: PostgresAuthzStore;
let ORG = "";

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  store = new PostgresRecruitImportStore({ pool, links: null });
  authz = new PostgresAuthzStore(pool);
  await authz.upsertOrganization(createOrganization({ id: OPS_ORG, name: "Operator" }));
  ORG = `rstory-org-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id: ORG, name: `Company ${ORG}`, parentOrgId: OPS_ORG }));
});
after(async () => pool.end());

async function person(grants: { orgId: string; role: string; scope: "self" | "subtree" }[] = [{ orgId: OPS_ORG, role: "candidate", scope: "self" }]) {
  const id = `rstory-person-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], email: `${id}@example.invalid` }));
  await authz.grantMany(id, grants);
  return id;
}
const planRequest = () => planRequests([{
  request_uuid: `rq-${randomUUID()}`, company_id: 7, request_position_type: 2, request_position_title: "Import Test Cashier", request_job_description: "Front till",
  request_compensation: "3 KWD an hour", request_number_of_employees: 2, request_location: null, request_status: "started", request_priority: 1, gender: 0,
  request_created_datetime: "2024-03-01 10:00:00", request_updated_datetime: null,
}], new Map([["7", ORG]]), { principals: new Map() }).requests[0]!;
const legacyStory = (requestUuid: string, suggestionUuid: string, extra: Record<string, unknown> = {}) => ({
  story_uuid: `st-${randomUUID()}`, request_uuid: requestUuid, suggestion_uuid: suggestionUuid, staff_id: 12, story_status: 3, story_time_spent: 45,
  number_of_employees: 2, is_old: 0, story_created_at: "2024-03-02 10:00:00", story_last_updated_at: "2024-03-03 11:30:00", ...extra,
});
const count = async (sql: string, params: unknown[] = []) => (await pool.query<{ n: number }>(sql, params)).rows[0]!.n;
/** Every native row a story could touch on this file's own request, as text: compared whole before and after. */
async function nativeState(requestId: string) {
  const q = async (sql: string) => (await pool.query<{ t: string }>(sql, [requestId])).rows.map((r) => r.t);
  return {
    request: await q("SELECT r::text AS t FROM recruit_requests r WHERE id = $1"),
    cards: await q("SELECT c::text AS t FROM recruit_pipeline_cards c WHERE request_id = $1 ORDER BY id"),
    events: await q("SELECT e::text AS t FROM recruit_pipeline_events e JOIN recruit_pipeline_cards c ON c.id = e.card_id WHERE c.request_id = $1 ORDER BY e.id"),
    notes: await q("SELECT n::text AS t FROM recruit_request_notes n WHERE request_id = $1 ORDER BY id"),
    outbox: await q("SELECT o::text AS t FROM recruit_outbox o WHERE request_id = $1 ORDER BY id"),
  };
}
/** An imported request with one imported card on it, stored, and the parents a run would hand the story planner. */
async function staged() {
  const request = planRequest(), candidate = await person();
  assert.equal((await store.importRequests([request])).inserted, 1);
  const suggestion = planSuggestions([{ suggestion_uuid: `sg-${randomUUID()}`, request_uuid: request.legacyUuid, candidate_id: 41, fulltimer_uuid: null, suggestion_status: 1,
    suggestion_datetime: "2024-03-02 09:00:00" }], new Map([["41", candidate]]), suggestionParents([request], [])).suggestions[0]!;
  assert.equal((await store.importSuggestions([suggestion])).inserted, 1);
  const requestId = (await pool.query<{ id: string }>("SELECT id FROM recruit_requests WHERE legacy_request_uuid = $1", [request.legacyUuid])).rows[0]!.id;
  const cardId = (await pool.query<{ id: string }>("SELECT id FROM recruit_pipeline_cards WHERE legacy_suggestion_uuid = $1", [suggestion.legacyUuid])).rows[0]!.id;
  return { request, suggestion, requestId, cardId, cards: storyParents([suggestion]), requests: new Map([[request.legacyUuid, request.digest]]) };
}
const storiesOn = (cardId: string) => count("SELECT count(*)::int AS n FROM recruit_legacy_stories WHERE card_id = $1", [cardId]);

test("RECRUIT_IMPORT_STORIES: a legacy story lands on the exact imported card and request with raw values; nothing native moves", async () => {
  const { request, suggestion, requestId, cardId, cards, requests } = await staged();
  const recruiter = await person([{ orgId: OPS_ORG, role: "staff", scope: "subtree" }]);
  // Two stories to import, a uuid two rows share (both held), a row with no usable uuid and one on an unknown card.
  const dup = legacyStory(request.legacyUuid, suggestion.legacyUuid);
  const plan = planStories([legacyStory(request.legacyUuid, suggestion.legacyUuid), legacyStory(request.legacyUuid, suggestion.legacyUuid, { story_status: 7, is_old: 1, staff_id: 99 }),
    dup, { ...dup }, legacyStory(request.legacyUuid, suggestion.legacyUuid, { story_uuid: null }), legacyStory(request.legacyUuid, `sg-${randomUUID()}`)],
    cards, requests, { principals: new Map([["12", recruiter]]) });
  assert.deepEqual(plan.issues.map((i) => i.code).sort(), ["duplicate_ref", "duplicate_ref", "recruiter_unresolved", "unresolved_card"]);
  const before = await nativeState(requestId);
  const r = await store.importStories(plan.stories);
  assert.deepEqual([r.inserted, r.unchanged, r.conflicts, r.refused], [2, 0, [], []]);
  assert.equal(await storiesOn(cardId), 2);
  // Status 7 is not a stage: the card stays suggested, the request keeps its status, and no event, note or outbox row is written.
  assert.deepEqual(await nativeState(requestId), before, "no native row changes");
  const stored = (await pool.query("SELECT legacy_status, legacy_is_old, legacy_time_spent, legacy_number_of_employees, legacy_recruiter_principal_id, request_id FROM recruit_legacy_stories WHERE card_id = $1 ORDER BY legacy_status", [cardId])).rows;
  assert.deepEqual(stored, [
    { legacy_status: 3, legacy_is_old: 0, legacy_time_spent: 45, legacy_number_of_employees: 2, legacy_recruiter_principal_id: recruiter, request_id: requestId },
    { legacy_status: 7, legacy_is_old: 1, legacy_time_spent: 45, legacy_number_of_employees: 2, legacy_recruiter_principal_id: null, request_id: requestId },
  ]);
  // A replay is unchanged row for row; another digest for a stored story is held, never overwritten.
  const rows = async () => (await pool.query<{ t: string }>("SELECT s::text AS t FROM recruit_legacy_stories s WHERE card_id = $1 ORDER BY id", [cardId])).rows.map((x) => x.t);
  const snapshot = await rows();
  assert.equal((await store.importStories(plan.stories)).unchanged, 2);
  const a: RecruitImportStory = plan.stories[0]!;
  assert.deepEqual((await store.importStories([{ ...a, legacyStatus: 4, digest: "9".repeat(64) }])).conflicts, [{ legacyUuid: a.legacyUuid, existingDigest: a.digest, incomingDigest: "9".repeat(64) }]);
  assert.deepEqual(await rows(), snapshot, "replay and conflict change no row");
  assert.deepEqual(await nativeState(requestId), before);
  const rec = await store.reconcileStories(plan.stories, storyHeldUuids(plan));
  assert.deepEqual([rec.missing, rec.changed, rec.held, rec.edited, rec.present, rec.liveMatchesPlan], [[], [], [], [], 2, true]);
  // Every source row is accounted for (2 planned, 3 held, 1 unaccounted) and the store holds exactly the plan: complete, not clean.
  const receipt = storyReceipt(plan, rec);
  assert.deepEqual([receipt.accounting, receipt.complete, receipt.clean],
    [{ sourceRows: 6, planned: 2, heldRows: 3, unaccounted: 1, balanced: true, sourceComplete: false }, true, false]);
  // A planned value the store does not hold is caught by the live check.
  const off = await store.reconcileStories([{ ...a, timeSpent: 46 }, plan.stories[1]!], storyHeldUuids(plan));
  assert.deepEqual(off.edited, [a.legacyUuid]);
  assert.equal(storyReceipt(plan, off).complete, false, "a store that does not hold the plan is never complete");
});

test("RECRUIT_IMPORT_STORIES_UNRESOLVED: the store refuses a card or request the run did not accept, or a request that is not the card's", async () => {
  const { request, suggestion, cardId, cards, requests } = await staged();
  const other = await staged();
  // The planner holds what the store would refuse.
  const held = planStories([legacyStory(request.legacyUuid, "sg-unknown"), legacyStory(other.request.legacyUuid, suggestion.legacyUuid)],
    new Map([...cards, ...other.cards]), new Map([...requests, ...other.requests]));
  assert.deepEqual(held.issues.map((i) => i.code).sort(), ["request_mismatch", "unresolved_card"]);
  const base = planStories([legacyStory(request.legacyUuid, suggestion.legacyUuid)], cards, requests).stories[0]!;
  const row = (over: Partial<RecruitImportStory>): RecruitImportStory => ({ ...base, legacyUuid: `st-${randomUUID()}`, ...over });
  const refused = await store.importStories([
    row({ cardUuid: `sg-${randomUUID()}` }), row({ cardDigest: "2".repeat(64) }),
    row({ requestUuid: other.request.legacyUuid, requestDigest: other.request.digest }), row({ requestDigest: "3".repeat(64) }),
    row({ legacyStatus: 8 }), row({ legacyIsOld: 2 as 0 }), row({ timeSpent: -1 }), row({ recruiterPrincipalId: `nobody-${randomUUID()}` }),
  ]);
  assert.deepEqual(refused.refused.map((x) => x.code).sort(), ["card_not_accepted", "invalid", "invalid", "invalid", "invalid", "no_card", "request_mismatch", "request_not_accepted"]);
  assert.equal(refused.inserted, 0);
  assert.equal(await storiesOn(cardId), 0, "nothing refused is stored");
});

test("RECRUIT_IMPORT_STORIES_READ_ONLY: a story names an imported card and its own request only, no writer changes or removes it, and a deleted recruiter is forgotten", async () => {
  const { request, suggestion, cardId, cards, requests } = await staged();
  const recruiter = await person([{ orgId: OPS_ORG, role: "staff", scope: "subtree" }]);
  const plan = planStories([legacyStory(request.legacyUuid, suggestion.legacyUuid)], cards, requests, { principals: new Map([["12", recruiter]]) });
  await store.importStories(plan.stories);
  const id = (await pool.query<{ id: string }>("SELECT id FROM recruit_legacy_stories WHERE legacy_story_uuid = $1", [plan.stories[0]!.legacyUuid])).rows[0]!.id;
  for (const sql of ["UPDATE recruit_legacy_stories SET legacy_status = 5 WHERE id = $1", "UPDATE recruit_legacy_stories SET legacy_recruiter_principal_id = NULL WHERE id = $1",
    "DELETE FROM recruit_legacy_stories WHERE id = $1"]) {
    await assert.rejects(pool.query(sql, [id]), /read-only/, sql);
  }
  for (const sql of ["TRUNCATE recruit_legacy_stories", "TRUNCATE recruit_pipeline_cards CASCADE", "TRUNCATE recruit_requests CASCADE"]) {
    await assert.rejects(pool.query(sql), /read-only/, sql);
  }
  assert.equal(await storiesOn(cardId), 1, "a refused change removes nothing");
  // Any writer: a story on a native card, or on a request that is not its card's, is refused.
  const other = await staged();
  const insert = (card: string, req: string) => pool.query("INSERT INTO recruit_legacy_stories(id, card_id, request_id, legacy_story_uuid, legacy_digest, legacy_status) VALUES($1, $2, $3, $4, repeat('5', 64), 1)",
    [randomUUID(), card, req, `st-${randomUUID()}`]);
  await assert.rejects(insert(cardId, other.requestId), /imported card and that card's imported request only/);
  const storeId = randomUUID(), nativeRequest = randomUUID(), nativeCard = randomUUID(), subject = await person();
  await pool.query(`INSERT INTO organization_stores(id, org_id, name, created_by_ref, updated_by_ref) VALUES($1, $2, 'Avenues', $3, $3)`, [storeId, ORG, "e".repeat(64)]);
  await pool.query(`INSERT INTO recruit_requests(id, org_id, store_id, position_title, description, compensation_text, position_type, headcount, status) VALUES($1, $2, $3, 'Cashier', 'd', 'c', 'part_time', 1, 'open')`, [nativeRequest, ORG, storeId]);
  await pool.query("INSERT INTO recruit_pipeline_cards(id, request_id, person_principal_id, stage) VALUES($1, $2, $3, 'suggested')", [nativeCard, nativeRequest, subject]);
  await assert.rejects(insert(nativeCard, nativeRequest), /imported card and that card's imported request only/);
  // The recruiter is history only: deleting that person forgets them on the story, and nothing else on it moves.
  const beforeDelete = (await pool.query("SELECT to_jsonb(s) - 'legacy_recruiter_principal_id' AS j FROM recruit_legacy_stories s WHERE id = $1", [id])).rows[0]!.j;
  await pool.query("DELETE FROM principals WHERE id = $1", [recruiter]);
  const afterDelete = (await pool.query("SELECT legacy_recruiter_principal_id AS p, to_jsonb(s) - 'legacy_recruiter_principal_id' AS j FROM recruit_legacy_stories s WHERE id = $1", [id])).rows[0]!;
  assert.deepEqual([afterDelete.p, afterDelete.j], [null, beforeDelete]);
});

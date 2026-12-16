import { test } from "node:test";
import assert from "node:assert/strict";
import { withBatchedComments } from "./fixture/linear-board.mjs";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  backfillSuccessorDirectives,
  main,
  receiptsWithinDispatchScope,
  receiptsForLifecycle,
  reconcileOnce,
  resolveDispatchScope,
  selectNextReservation,
} from "../reconcile.mjs";

const COORDINATOR_DIR = fileURLToPath(new URL("..", import.meta.url));
const TARGET = {
  id: "SHU-140",
  priority: "Low",
  requested_worker: "codex-builder",
};
const REAL = {
  id: "SHU-90",
  priority: "Urgent",
  requested_worker: "codex-builder",
};
const SCOPED = {
  dispatch_scope_mode: "bounded",
  max_dispatch: 1,
  adapter_pause_map: {},
  dispatch_scope: { issue_ids: ["SHU-140"] },
};

function select(ready, config = SCOPED, receipts = []) {
  return selectNextReservation({ ready, config, receipts });
}

test("SHU-224: a higher-priority real card cannot beat the scoped fixture", () => {
  const result = select([REAL, TARGET]);
  assert.equal(result.candidate?.id, "SHU-140");
  assert.match(result.skipped.find((item) => item.id === "SHU-90")?.reason ?? "", /outside trusted dispatch_scope/);
});

test("SHU-224: a missing or ineligible scoped target selects nothing and never falls back", () => {
  const result = select([REAL]);
  assert.equal(result.candidate, null);
  assert.match(result.skipped[0].reason, /unavailable or ineligible.*no fallback/);
});

test("SHU-224: eligibility may reject the target without exposing another ready card", () => {
  const issue = (id, state, priority) => ({
    id,
    title: id,
    state,
    priority,
    labels: ["repo:platform"],
    assignee: null,
    delegate: null,
    linkedPRs: [],
    parent: null,
    blockers: [],
    repo: "BAWES-Universe/studenthub-platform",
  });
  const { eligibility, selection } = reconcileOnce({
    issues: [issue("SHU-90", "Todo", "Urgent"), issue("SHU-140", "Backlog", "Low")],
    openPRs: [],
    config: SCOPED,
    receipts: [],
  });
  assert.deepEqual(eligibility.ready.map((card) => card.id), ["SHU-90"]);
  assert.equal(selection.candidate, null);
  assert.match(selection.skipped[0].reason, /unavailable or ineligible.*no fallback/);
});

test("SHU-224: terminal scoped target parks the run and a later tick cannot select a real card", () => {
  const receipt = { issue_id: "SHU-140", stage: "COMPLETED" };
  const result = select([REAL, TARGET], SCOPED, [receipt]);
  assert.equal(result.candidate, null);
  assert.match(result.skipped.find((item) => item.id === "SHU-140")?.reason ?? "", /terminal COMPLETED\/HOLD/);
  assert.match(result.skipped.find((item) => item.id === "SHU-90")?.reason ?? "", /outside trusted dispatch_scope/);
});

test("SHU-224: malformed, empty, ambiguous, and noncanonical scopes fail closed", () => {
  const invalid = [
    null,
    {},
    { issue_ids: [] },
    { issue_ids: ["SHU-140", "SHU-90"] },
    { issue_ids: ["SHU-FIXTURE-001"] },
    { issue_ids: ["SHU-140"], extra: true },
  ];
  for (const dispatch_scope of invalid) {
    const result = select([REAL, TARGET], { ...SCOPED, dispatch_scope });
    assert.equal(result.candidate, null);
    assert.match(result.skipped[0].reason, /invalid dispatch_scope.*no fallback/);
  }
});

test("SHU-224: absent scope preserves board-wide selection", () => {
  const config = { max_dispatch: 1, adapter_pause_map: {} };
  assert.equal(resolveDispatchScope(config).configured, false);
  assert.equal(select([REAL, TARGET], config).candidate?.id, "SHU-90");
});

test("SHU-224: unscoped terminal receipts cannot publish successor directives", async () => {
  let writes = 0;
  const considered = await backfillSuccessorDirectives({
    receipts: [{ issue_id: "SHU-90", stage: "COMPLETED", verdict_stage: "BUILD_READY" }],
    commentsByIssue: new Map(),
    dispatchEnabled: true,
    linearToken: "synthetic-token",
    linearIdFor: new Map([["SHU-90", "uuid-real"]]),
    config: SCOPED,
    fetchImpl: async () => {
      writes += 1;
      throw new Error("unscoped receipt attempted a write");
    },
    stdout: () => undefined,
  });
  assert.equal(considered, 0);
  assert.equal(writes, 0);
});

test("SHU-224: successor backfill is scoped while lifecycle retains every capacity-consuming receipt", () => {
  const receipts = [
    { issue_id: "SHU-90", stage: "RUNNING" },
    { issue_id: "SHU-140", stage: "RUNNING" },
  ];
  assert.deepEqual(receiptsWithinDispatchScope(receipts, SCOPED), [receipts[1]]);
  assert.deepEqual(receiptsWithinDispatchScope(receipts, { ...SCOPED, dispatch_scope: {} }), []);
  assert.deepEqual(receiptsWithinDispatchScope(receipts, { max_dispatch: 1 }), receipts);
  assert.deepEqual(receiptsForLifecycle(receipts, SCOPED), receipts);
});

test("M15 W3: with more than one card worker lifecycle reconciles only the receipts of the worker's own card; one worker reconciles every receipt", async () => {
  const receipts = [
    { issue_id: "SHU-90", stage: "LAUNCH_UNKNOWN" },
    null,
    { issue_id: "SHU-140", stage: "RUNNING" },
  ];
  const two = { ...SCOPED, workers: { max: 2 } };
  assert.deepEqual(receiptsForLifecycle(receipts, two), [receipts[2]], "worker 2's coordinator never resumes worker 1's receipts");
  assert.deepEqual(receiptsForLifecycle(receipts, SCOPED), [receipts[0], receipts[2]], "one worker: every receipt");
  assert.deepEqual(receiptsForLifecycle(receipts, { ...SCOPED, workers: { max: 1 } }), [receipts[0], receipts[2]]);
  // No dispatch scope: nothing narrows the tick, so every receipt, as before.
  assert.deepEqual(receiptsForLifecycle(receipts, { max_dispatch: 1, workers: { max: 2 } }), [receipts[0], receipts[2]]);
  // A whole tick: worker 2's coordinator, scoped to SHU-140, polls its own
  // card's run and never worker 1's SHU-90 run, so it can never pause an
  // adapter from it. One worker polls both, as before.
  const own = { attempt_id: "00000000-0000-4000-8000-000000000140", issue_id: "SHU-140", stage: "RUNNING",
    requested_worker: "codex-builder", external_run_id: "codexrun_00000000-0000-4000-8000-000000000140" };
  const tick = await outOfScopeLifecycleTick({ workers: { max: 2 } }, [own]);
  assert.equal(tick.exit, 0);
  assert.deepEqual(tick.monitored, [own.attempt_id]);
  assert.equal(tick.linearWrites, 0);
  const one = await outOfScopeLifecycleTick({}, [own]);
  assert.deepEqual(one.monitored, ["00000000-0000-4000-8000-000000000090", own.attempt_id]);
});

// One dispatch-on tick with a RUNNING receipt for SHU-90 while the scope is
// SHU-140 (and any further receipts): the attempts whose runs were polled, and
// how many Linear writes the tick made.
async function outOfScopeLifecycleTick(extraConfig = {}, extraReceipts = []) {
  const dir = fs.mkdtempSync(join(tmpdir(), "shu224-main-"));
  try {
    const configPath = join(dir, "config.json");
    fs.writeFileSync(configPath, JSON.stringify({ ...SCOPED, enable_dispatch: true, ...extraConfig }));
    const monitored = [];
    let linearWrites = 0;
    const issueNode = (id) => ({
      id: `uuid-${id}`,
      identifier: id,
      title: id,
      state: { name: "Todo" },
      priorityLabel: "High",
      labels: { nodes: [{ name: "repo:platform" }] },
      assignee: null,
      delegate: null,
      parent: null,
      relations: { nodes: [] },
    });
    const fetchImpl = async (_url, options) => {
      const { query } = JSON.parse(options.body);
      if (query.includes("CoordinatorIssues")) {
        return { ok: true, status: 200, json: async () => ({ data: { issues: {
          nodes: withBatchedComments([issueNode("SHU-90"), issueNode("SHU-140")], []),
          pageInfo: { hasNextPage: false, endCursor: null },
        } } }) };
      }
      if (query.includes("commentCreate")) linearWrites += 1;
      return { ok: true, status: 200, json: async () => ({ data: {} }) };
    };
    const exit = await main([], {
      ENABLE_DISPATCH: "true",
      LINEAR_API_TOKEN: "synthetic-token",
    }, {
      configPath,
      fetchImpl,
      fetchDurable: false,
      openPRsOverride: [],
      skipActivationPreflight: true,
      receipts: [{
        attempt_id: "00000000-0000-4000-8000-000000000090",
        issue_id: "SHU-90",
        stage: "RUNNING",
        requested_worker: "codex-builder",
        external_run_id: "codexrun_00000000-0000-4000-8000-000000000090",
      }, ...extraReceipts],
      adapterModules: { "codex-cli": { monitorRun: async ({ attempt_id }) => { monitored.push(attempt_id); return { kind: "UNCHANGED" }; } } },
      stdout: () => undefined,
    });
    return { exit, monitorCalls: monitored.length, monitored, linearWrites };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("SHU-224: an unscoped active receipt remains lifecycle-reconcilable during the scoped run", async () => {
  const { exit, monitorCalls, linearWrites } = await outOfScopeLifecycleTick();
  assert.equal(exit, 0);
  assert.equal(monitorCalls, 1);
  assert.equal(linearWrites, 0);
});

test("SHU-224: invalid trusted scope prevents dispatch before any mutation", async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "shu224-invalid-"));
  try {
    const configPath = join(dir, "config.json");
    const snapshotPath = join(dir, "snapshot.json");
    fs.writeFileSync(configPath, JSON.stringify({ ...SCOPED, enable_dispatch: true, dispatch_scope: { issue_ids: [] } }));
    fs.writeFileSync(snapshotPath, JSON.stringify({ issues: [], openPRs: [] }));
    let externalCalls = 0;
    const exit = await main([], { ENABLE_DISPATCH: "true" }, {
      configPath,
      snapshotPath,
      fetchImpl: async () => { externalCalls += 1; throw new Error("invalid scope reached I/O"); },
      stdout: () => undefined,
    });
    assert.equal(exit, 2);
    assert.equal(externalCalls, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The committed scope is a card queue, one slot, and every card in it must have
// a committed card lane. The box narrows the queue to the one armed card before
// reconcile reads it (see the narrowing test below). The ids are pinned so a
// regression cannot quietly point the scope back at an earlier, Done card.
// Dispatch stays disabled; only a signed single-run activation arms it.
test("SHU-224: committed scope is pinned to the current card lanes while dispatch stays disabled", () => {
  const config = JSON.parse(fs.readFileSync(new URL("../config.json", import.meta.url), "utf8"));
  assert.equal(config.enable_dispatch, false);
  assert.deepEqual(Object.keys(config.dispatch_scope), ["issue_ids"]);
  assert.deepEqual(config.dispatch_scope.issue_ids, ["SHU-871", "SHU-872", "SHU-873", "SHU-887", "SHU-901", "SHU-904", "SHU-905", "SHU-911", "SHU-912", "SHU-916", "SHU-917", "SHU-923", "SHU-924", "SHU-930", "SHU-931", "SHU-944", "SHU-945", "SHU-946"], "SHU-224: the scope appends to the installed queue (SHU-312, Velocity A3): the installed SHU-871, SHU-872, SHU-873, SHU-887, SHU-901, SHU-904, SHU-905, SHU-911 and SHU-912 stay in order, and SHU-916 and SHU-917 (synthetic acceptance for the staff expense journey, A-14, and the company notes journey, O-06, each a test-only db test) are appended");
  const after = (id) => config.card_lanes.find((lane) => lane.id === id).after;
  // Only the real waits: the box keeps cards that share files apart by itself
  // (Velocity A), so no card waits on another just to stay off its files.
  assert.equal(after("SHU-494"), undefined, "SHU-224: SHU-494 waits on nothing");
  assert.deepEqual(after("SHU-495"), ["SHU-494"], "SHU-224: SHU-495 waits on SHU-494");
  assert.equal(after("SHU-496"), undefined, "SHU-224: SHU-496 waits on nothing");
  assert.equal(after("SHU-497"), undefined, "SHU-224: SHU-497 waits on nothing");
  assert.deepEqual(after("SHU-498"), ["SHU-497"], "SHU-224: SHU-498 waits on SHU-497");
  assert.deepEqual(after("SHU-499"), ["SHU-498", "SHU-495"], "SHU-224: SHU-499 waits on SHU-498 and on SHU-495, so the email stores are on the root barrel before the prep records it");
  assert.deepEqual(after("SHU-500"), ["SHU-499"], "SHU-224: SHU-500 waits on SHU-499");
  assert.deepEqual(after("SHU-501"), ["SHU-499"], "SHU-224: SHU-501 waits on SHU-499");
  assert.deepEqual(after("SHU-502"), ["SHU-500", "SHU-499"], "SHU-224: SHU-502 waits on SHU-500 and SHU-499");
  assert.deepEqual(after("SHU-503"), ["SHU-499"], "SHU-224: SHU-503 waits on SHU-499");
  assert.deepEqual(after("SHU-504"), ["SHU-503", "SHU-499"], "SHU-224: SHU-504 waits on SHU-503 and SHU-499");
  assert.deepEqual(after("SHU-505"), ["SHU-500", "SHU-504", "SHU-499"], "SHU-224: SHU-505 waits on SHU-500, SHU-504 and SHU-499");
  assert.deepEqual(after("SHU-506"), ["SHU-503", "SHU-500", "SHU-499"], "SHU-224: SHU-506 waits on SHU-503, SHU-500 and SHU-499");
  assert.deepEqual(after("SHU-507"), ["SHU-500", "SHU-503", "SHU-506", "SHU-499"], "SHU-224: SHU-507 waits on SHU-500, SHU-503, SHU-506 and SHU-499");
  assert.deepEqual(after("SHU-508"), ["SHU-506", "SHU-499"], "SHU-224: SHU-508 waits on SHU-506 and SHU-499");
  // The re-cut of SHU-500's chain, appended: each waits on the re-cut ids of
  // the cards it built on, and on SHU-503, SHU-504 and SHU-499 as before.
  assert.deepEqual(after("SHU-513"), ["SHU-499"], "SHU-224: SHU-513 waits on SHU-499");
  assert.deepEqual(after("SHU-514"), ["SHU-499"], "SHU-224: SHU-514 waits on SHU-499");
  assert.deepEqual(after("SHU-515"), ["SHU-513", "SHU-499"], "SHU-224: SHU-515 waits on SHU-513 and SHU-499");
  assert.deepEqual(after("SHU-516"), ["SHU-513", "SHU-504", "SHU-499"], "SHU-224: SHU-516 waits on SHU-513, SHU-504 and SHU-499");
  assert.deepEqual(after("SHU-517"), ["SHU-503", "SHU-513", "SHU-499"], "SHU-224: SHU-517 waits on SHU-503, SHU-513 and SHU-499");
  assert.deepEqual(after("SHU-518"), ["SHU-513", "SHU-503", "SHU-517", "SHU-499"], "SHU-224: SHU-518 waits on SHU-513, SHU-503, SHU-517 and SHU-499");
  assert.deepEqual(after("SHU-519"), ["SHU-517", "SHU-499"], "SHU-224: SHU-519 waits on SHU-517 and SHU-499");
  const RECUT_500 = ["SHU-513", "SHU-514", "SHU-515", "SHU-516", "SHU-517", "SHU-518", "SHU-519"];
  const STOPPED_500 = ["SHU-500", "SHU-501", "SHU-502", "SHU-505", "SHU-506", "SHU-507", "SHU-508"];
  for (const id of RECUT_500) {
    assert.ok(!(after(id) ?? []).some((need) => STOPPED_500.includes(need)), `SHU-224: ${id} waits on no stopped card`);
  }
  // The re-cut of SHU-503's chain, appended: the same waits under the new ids.
  assert.deepEqual(after("SHU-521"), ["SHU-499"], "SHU-224: SHU-521 waits on SHU-499");
  assert.deepEqual(after("SHU-522"), ["SHU-521", "SHU-499"], "SHU-224: SHU-522 waits on SHU-521 and SHU-499");
  assert.deepEqual(after("SHU-523"), ["SHU-513", "SHU-522", "SHU-499"], "SHU-224: SHU-523 waits on SHU-513, SHU-522 and SHU-499");
  assert.deepEqual(after("SHU-524"), ["SHU-521", "SHU-513", "SHU-499"], "SHU-224: SHU-524 waits on SHU-521, SHU-513 and SHU-499");
  assert.deepEqual(after("SHU-525"), ["SHU-513", "SHU-521", "SHU-524", "SHU-499"], "SHU-224: SHU-525 waits on SHU-513, SHU-521, SHU-524 and SHU-499");
  assert.deepEqual(after("SHU-526"), ["SHU-524", "SHU-499"], "SHU-224: SHU-526 waits on SHU-524 and SHU-499");
  const RECUT_503 = { "SHU-503": "SHU-521", "SHU-504": "SHU-522", "SHU-516": "SHU-523", "SHU-517": "SHU-524", "SHU-518": "SHU-525", "SHU-519": "SHU-526" };
  const STOPPED = [...STOPPED_500, ...Object.keys(RECUT_503)];
  for (const id of Object.values(RECUT_503)) {
    assert.ok(!(after(id) ?? []).some((need) => STOPPED.includes(need)), `SHU-224: ${id} waits on no stopped card`);
  }
  for (const id of config.dispatch_scope.issue_ids) {
    assert.ok(config.card_lanes.some((lane) => lane.id === id), "SHU-224: each scoped card has a card lane");
  }
  // SHU-494 re-cuts SHU-489 with the job-registration files added to its paths.
  const lane494 = config.card_lanes.find((lane) => lane.id === "SHU-494");
  for (const file of ["packages/notifications/src/index.ts", "packages/observability/src/index.ts", "packages/observability/test/jobs-mutations.mjs", "apps/gateway/src/admin-jobs.ts"]) {
    assert.ok(lane494.initial_build_paths.includes(file), `SHU-224: SHU-494 may change ${file}`);
  }
  // SHU-499 runs after the email cards, so its notifications area re-exports their stores.
  const lane499 = config.card_lanes.find((lane) => lane.id === "SHU-499");
  const contract499 = JSON.parse(fs.readFileSync(join(COORDINATOR_DIR, "card-contracts.json"), "utf8")).cards["SHU-499"] ?? {};
  for (const file of ["apps/gateway/src/admin-outbox.ts", "apps/gateway/test/admin-outbox.test.ts", "apps/gateway/src/notifications-http.ts", "apps/gateway/test/notifications-http.test.ts"]) {
    assert.ok(lane499.initial_build_paths.includes(file), `SHU-224: SHU-499 may change ${file}`);
  }
  assert.match(contract499.brief ?? "", /move every export line those two cards added, names unchanged, into notifications\/index\.ts/, "SHU-224: SHU-499 moves the email store exports into notifications");
  assert.match(contract499.acceptance ?? "", /notifications exposes exactly the names SHU-494 and SHU-495 export from the root/, "SHU-224: SHU-499 acceptance keeps the email store exports");
  // The re-cut cards list the route-order test, and the cards that add copy
  // the profile copy and its key-count test; their briefs say how to change them.
  const contracts = JSON.parse(fs.readFileSync(join(COORDINATOR_DIR, "card-contracts.json"), "utf8")).cards;
  for (const id of RECUT_500) {
    const lane = config.card_lanes.find((entry) => entry.id === id);
    const copy = id !== "SHU-517";
    const files = ["apps/gateway/test/routes-order.test.ts", ...(copy ? ["apps/gateway/test/profile-kit.test.ts", "apps/gateway/src/ui/profile-copy.ts"] : [])];
    for (const file of files) {
      assert.ok(lane.initial_build_paths.includes(file) && lane.revision_paths.includes(file), `SHU-224: ${id} may change ${file}`);
      assert.ok(contracts[id].brief.includes(`- ${file}\n`), `SHU-224: ${id}'s brief lists ${file}`);
    }
    assert.deepEqual(lane.initial_build_paths, contracts[id].initial_build_paths, `SHU-224: ${id}'s lane and contract list the same paths`);
    assert.deepEqual(lane.revision_paths, contracts[id].revision_paths, `SHU-224: ${id}'s lane and contract list the same revision paths`);
    assert.match(contracts[id].brief, /appending its name to that list .* bumping the length assertion by one per route, keeping every existing name in its order/, `SHU-224: ${id} says how to change the route-order test`);
    assert.equal(/U1_COPY key count/.test(contracts[id].brief), copy, `SHU-224: ${id} says how to change the U1_COPY count only where it adds copy`);
    assert.match(contracts[id].brief, /Before you finish, run git status and compare every changed or added file with your paths/, `SHU-224: ${id} checks its own paths`);
    assert.match(contracts[id].acceptance, /re-queued under a fresh id .*; SHU-50[0-8] never lands\./, `SHU-224: ${id} names the card it replaces`);
  }
  // SHU-521 and SHU-522 re-cut SHU-503 and SHU-504 with the route-order test
  // and the profile copy pair in their paths and the same guard; SHU-521 also
  // says how a sequential repeat of a submission is answered. SHU-523 to
  // SHU-526 keep their contracts with only the ids remapped.
  const recutIds = (text) => text.replace(/\bSHU-(503|504|516|517|518|519)\b/g, (id) => RECUT_503[id]);
  for (const [from, id] of Object.entries(RECUT_503)) {
    const lane = config.card_lanes.find((entry) => entry.id === id);
    assert.deepEqual(lane.initial_build_paths, contracts[id].initial_build_paths, `SHU-224: ${id}'s lane and contract list the same paths`);
    assert.deepEqual(lane.revision_paths, contracts[id].revision_paths, `SHU-224: ${id}'s lane and contract list the same revision paths`);
    assert.ok(contracts[id].acceptance.endsWith(`; ${from} never lands.`) || contracts[id].acceptance.includes(`; ${from} never lands. Appending route names`), `SHU-224: ${id} names the card it replaces`);
    if (from === "SHU-503" || from === "SHU-504") {
      for (const file of ["apps/gateway/test/routes-order.test.ts", "apps/gateway/test/profile-kit.test.ts", "apps/gateway/src/ui/profile-copy.ts"]) {
        assert.ok(lane.initial_build_paths.includes(file) && lane.revision_paths.includes(file), `SHU-224: ${id} may change ${file}`);
        assert.ok(contracts[id].brief.includes(`- ${file}\n`), `SHU-224: ${id}'s brief lists ${file}`);
      }
      assert.match(contracts[id].brief, /appending its name to that list .* bumping the length assertion by one per route, keeping every existing name in its order/, `SHU-224: ${id} says how to change the route-order test`);
      assert.match(contracts[id].brief, /U1_COPY key count/, `SHU-224: ${id} says how to change the U1_COPY count`);
      assert.match(contracts[id].brief, /Before you finish, run git status and compare every changed or added file with your paths[^\n]*\n\nYour paths/, `SHU-224: ${id} ends its guard with the path self-check`);
    } else {
      const base = contracts[from];
      assert.deepEqual(contracts[id].initial_build_paths, base.initial_build_paths, `SHU-224: ${id} keeps ${from}'s paths`);
      assert.equal(contracts[id].brief, recutIds(base.brief), `SHU-224: ${id} keeps ${from}'s brief but for the ids`);
    }
  }
  assert.match(contracts["SHU-521"].brief, /A sequential repeat .* answers 409 .*it never expects 303 for the second post\./, "SHU-224: SHU-521 says how a sequential repeat is answered");
  // The re-cut of SHU-521's chain is the whole queue: no lane waits on a
  // landed or stopped card, and only on cards earlier in the queue.
  const RECUT_521 = { "SHU-521": "SHU-531", "SHU-515": "SHU-537", "SHU-522": "SHU-532", "SHU-523": "SHU-533", "SHU-524": "SHU-534", "SHU-525": "SHU-535", "SHU-526": "SHU-536" };
  assert.equal(after("SHU-531"), undefined, "SHU-224: SHU-531 waits on nothing");
  assert.equal(after("SHU-537"), undefined, "SHU-224: SHU-537 waits on nothing");
  assert.deepEqual(after("SHU-532"), ["SHU-531"], "SHU-224: SHU-532 waits on SHU-531");
  assert.deepEqual(after("SHU-533"), ["SHU-532"], "SHU-224: SHU-533 waits on SHU-532");
  assert.deepEqual(after("SHU-534"), ["SHU-531"], "SHU-224: SHU-534 waits on SHU-531");
  assert.deepEqual(after("SHU-535"), ["SHU-531", "SHU-534"], "SHU-224: SHU-535 waits on SHU-531 and SHU-534");
  assert.deepEqual(after("SHU-536"), ["SHU-534"], "SHU-224: SHU-536 waits on SHU-534");
  const recut521 = (text) => text.replace(/\bSHU-(515|521|522|523|524|525|526)\b/g, (id) => RECUT_521[id]);
  for (const [from, id] of Object.entries(RECUT_521)) {
    const lane = config.card_lanes.find((entry) => entry.id === id);
    const base = contracts[from];
    assert.deepEqual(lane.initial_build_paths, base.initial_build_paths, `SHU-224: ${id} keeps ${from}'s paths`);
    assert.deepEqual(lane.revision_paths, base.revision_paths, `SHU-224: ${id} keeps ${from}'s revision paths`);
    assert.deepEqual(contracts[id].initial_build_paths, base.initial_build_paths, `SHU-224: ${id}'s contract keeps ${from}'s paths`);
    assert.ok(contracts[id].acceptance.endsWith(`; ${from} never lands.`), `SHU-224: ${id} names the card it replaces`);
    if (from !== "SHU-521") assert.equal(contracts[id].brief, recut521(base.brief), `SHU-224: ${id} keeps ${from}'s brief but for the ids`);
  }
  // SHU-531's brief closes the four findings that stopped SHU-521.
  const brief531 = contracts["SHU-531"].brief;
  assert.match(brief531, /reads the built file \.\.\/\.\.\/\.\.\/dist\/apps\/gateway\/src\/documents-upload-http\.js, never \.\.\/src\/documents-upload-http\.js/, "SHU-224: SHU-531 says which file the mutants rewrite");
  assert.match(brief531, /Every needle is executable code, never a comment/, "SHU-224: SHU-531 keeps needles out of comments");
  assert.match(brief531, /keeping the old version until the new one commits \(item 4\)/, "SHU-224: SHU-531 has a mutant for item 4");
  assert.match(brief531, /Tests go through the route\./, "SHU-224: SHU-531 tests through the route");
  assert.match(brief531, /- No date: My documents shows format and size only/, "SHU-224: SHU-531 settles the date");
  assert.doesNotMatch(contracts["SHU-531"].acceptance, /UPL_DATE/, "SHU-224: SHU-531 does not ask for a date");
  assert.match(brief531, /- The last attempt at this card \(SHU-521\)[\s\S]*\n- Before you finish, run git status and compare every changed or added file with your paths[^\n]*\n\nYour paths/, "SHU-224: SHU-531 keeps the path self-check last");
  // SHU-531 stopped on browser-acceptance, whose documents scenarios still
  // expected a read-only page in a file outside its paths. Its re-cut and
  // the cards that wait on it are the queue now.
  const RECUT_531 = { "SHU-531": "SHU-539", "SHU-532": "SHU-540", "SHU-533": "SHU-541", "SHU-534": "SHU-542", "SHU-535": "SHU-543", "SHU-536": "SHU-544" };
  assert.equal(after("SHU-539"), undefined, "SHU-224: SHU-539 waits on nothing");
  assert.deepEqual(after("SHU-540"), ["SHU-539"], "SHU-224: SHU-540 waits on SHU-539");
  assert.deepEqual(after("SHU-541"), ["SHU-540"], "SHU-224: SHU-541 waits on SHU-540");
  assert.deepEqual(after("SHU-542"), ["SHU-539"], "SHU-224: SHU-542 waits on SHU-539");
  assert.deepEqual(after("SHU-543"), ["SHU-539", "SHU-542"], "SHU-224: SHU-543 waits on SHU-539 and SHU-542");
  assert.deepEqual(after("SHU-544"), ["SHU-542"], "SHU-224: SHU-544 waits on SHU-542");
  const recut531 = (text) => text.replace(/\bSHU-(531|532|533|534|535|536)\b/g, (id) => RECUT_531[id]);
  const BROWSER = "tools/browser-acceptance/run.mjs";
  for (const [from, id] of Object.entries(RECUT_531)) {
    const lane = config.card_lanes.find((entry) => entry.id === id);
    const base = contracts[from];
    const widened = from === "SHU-531" || from === "SHU-532";
    const paths = widened ? [...base.initial_build_paths, BROWSER] : base.initial_build_paths;
    assert.deepEqual(lane.initial_build_paths, paths, `SHU-224: ${id} keeps ${from}'s paths${widened ? " and adds the browser acceptance file" : ""}`);
    assert.deepEqual(lane.revision_paths, widened ? [...base.revision_paths, BROWSER] : base.revision_paths, `SHU-224: ${id} keeps ${from}'s revision paths`);
    assert.deepEqual(contracts[id].initial_build_paths, paths, `SHU-224: ${id}'s contract matches its lane`);
    assert.ok(contracts[id].acceptance.endsWith(`; ${from} never lands.`), `SHU-224: ${id} names the card it replaces`);
    if (widened) assert.match(contracts[id].brief, /\n- tools\/browser-acceptance\/run\.mjs\n\nOut of scope:/, `SHU-224: ${id}'s brief lists the browser acceptance file in its paths`);
    else assert.equal(contracts[id].brief, recut531(base.brief), `SHU-224: ${id} keeps ${from}'s brief but for the ids`);
  }
  const brief539 = contracts["SHU-539"].brief;
  assert.match(brief539, /four `main dl > div` slots, each `#document-<slot>` with its `dt` label/, "SHU-224: SHU-539 keeps the slot structure the scenarios read");
  assert.match(brief539, /In documentPage, change only the read-only assertion\./, "SHU-224: SHU-539 changes only the read-only assertion");
  assert.match(contracts["SHU-539"].acceptance, /\(UPL_BROWSER\)/, "SHU-224: SHU-539 holds the browser scenarios to pass");
  assert.match(contracts["SHU-540"].brief, /After SHU-539 it expects exactly one upload form in each slot\./, "SHU-224: SHU-540 knows what SHU-539 left in run.mjs");
  assert.match(brief539, /\n- Before you finish, run git status and compare every changed or added file with your paths[^\n]*\n\nYour paths/, "SHU-224: SHU-539 keeps the path self-check last");
  // SHU-537 stopped on four golden tests outside its paths and left commits
  // on its branch; SHU-546 is its contract with both test files added.
  assert.equal(after("SHU-546"), undefined, "SHU-224: SHU-546 waits on nothing");
  const GOLDENS = ["apps/gateway/test/db-subpaths.test.ts", "apps/gateway/test/wiring-runtime.test.ts"];
  const lane546 = config.card_lanes.find((entry) => entry.id === "SHU-546");
  assert.deepEqual(lane546.initial_build_paths, [...contracts["SHU-537"].initial_build_paths, ...GOLDENS], "SHU-224: SHU-546 keeps SHU-537's paths and adds the golden tests");
  assert.deepEqual(lane546.revision_paths, [...contracts["SHU-537"].revision_paths, ...GOLDENS], "SHU-224: SHU-546 keeps SHU-537's revision paths and adds the golden tests");
  assert.deepEqual(contracts["SHU-546"].initial_build_paths, lane546.initial_build_paths, "SHU-224: SHU-546's contract matches its lane");
  assert.match(contracts["SHU-546"].brief, /\n- apps\/gateway\/test\/db-subpaths\.test\.ts\n- apps\/gateway\/test\/wiring-runtime\.test\.ts\n\nOut of scope:/, "SHU-224: SHU-546's brief lists the golden tests in its paths");
  assert.match(contracts["SHU-546"].brief, /raise each pool count by exactly the pools you add/, "SHU-224: SHU-546 says how the pool count moves");
  assert.ok(contracts["SHU-546"].acceptance.endsWith("; SHU-537 never lands."), "SHU-224: SHU-546 names the card it replaces");
  // SHU-539 stopped on a Q14_1_OWNER test (404 for a second signed-in
  // person) and left commits on its branch; it and the cards waiting on it
  // are re-cut again.
  const RECUT_539 = { "SHU-539": "SHU-548", "SHU-540": "SHU-549", "SHU-541": "SHU-550", "SHU-542": "SHU-551", "SHU-543": "SHU-552", "SHU-544": "SHU-553" };
  assert.equal(after("SHU-548"), undefined, "SHU-224: SHU-548 waits on nothing");
  assert.deepEqual(after("SHU-549"), ["SHU-548"], "SHU-224: SHU-549 waits on SHU-548");
  assert.deepEqual(after("SHU-550"), ["SHU-549"], "SHU-224: SHU-550 waits on SHU-549");
  assert.deepEqual(after("SHU-551"), ["SHU-548"], "SHU-224: SHU-551 waits on SHU-548");
  assert.deepEqual(after("SHU-552"), ["SHU-548", "SHU-551"], "SHU-224: SHU-552 waits on SHU-548 and SHU-551");
  assert.deepEqual(after("SHU-553"), ["SHU-551"], "SHU-224: SHU-553 waits on SHU-551");
  const recut539 = (text) => text.replace(/\bSHU-(539|540|541|542|543|544)\b/g, (id) => RECUT_539[id]);
  for (const [from, id] of Object.entries(RECUT_539)) {
    const lane = config.card_lanes.find((entry) => entry.id === id);
    const base = contracts[from];
    assert.deepEqual(lane.initial_build_paths, base.initial_build_paths, `SHU-224: ${id} keeps ${from}'s paths`);
    assert.deepEqual(lane.revision_paths, base.revision_paths, `SHU-224: ${id} keeps ${from}'s revision paths`);
    assert.deepEqual(contracts[id].initial_build_paths, base.initial_build_paths, `SHU-224: ${id}'s contract keeps ${from}'s paths`);
    assert.ok(contracts[id].acceptance.endsWith(`; ${from} never lands.`), `SHU-224: ${id} names the card it replaces`);
    if (from !== "SHU-539") assert.equal(contracts[id].brief, recut539(base.brief), `SHU-224: ${id} keeps ${from}'s brief but for the ids`);
  }
  assert.match(contracts["SHU-548"].brief, /A signed-in person's own slot, one of the four slot names, is never 404\./, "SHU-224: SHU-548 says a person's own slot is never 404");
  assert.match(contracts["SHU-548"].brief, /Never change the expected status to make the test pass\./, "SHU-224: SHU-548 keeps the expected 303");
  assert.match(contracts["SHU-548"].brief, /\n- Before you finish, run git status and compare every changed or added file with your paths[^\n]*\n\nYour paths/, "SHU-224: SHU-548 keeps the path self-check last");
  // SHU-546 stopped: the PostgreSQL stale-revision mutant survived, and it
  // left commits on its branch; SHU-555 is its contract with the missing
  // database test spelled out.
  assert.equal(after("SHU-555"), undefined, "SHU-224: SHU-555 waits on nothing");
  const lane555 = config.card_lanes.find((entry) => entry.id === "SHU-555");
  assert.deepEqual(lane555.initial_build_paths, contracts["SHU-546"].initial_build_paths, "SHU-224: SHU-555 keeps SHU-546's paths");
  assert.deepEqual(lane555.revision_paths, contracts["SHU-546"].revision_paths, "SHU-224: SHU-555 keeps SHU-546's revision paths");
  assert.deepEqual(contracts["SHU-555"].initial_build_paths, lane555.initial_build_paths, "SHU-224: SHU-555's contract matches its lane");
  assert.ok(contracts["SHU-555"].acceptance.endsWith("; SHU-546 never lands."), "SHU-224: SHU-555 names the card it replaces");
  assert.match(contracts["SHU-555"].brief, /^Card SHU-555:/, "SHU-224: SHU-555's brief names its own card");
  assert.match(contracts["SHU-555"].brief, /saves again with the old expected revision, and asserts \{ok:false, reason:"stale_revision"\}/, "SHU-224: SHU-555 asks for the stale-revision database test");
  assert.match(contracts["SHU-555"].brief, /never drop a mutant to make the script pass/, "SHU-224: SHU-555 keeps every mutant");
  assert.match(contracts["SHU-555"].brief, /\n- Before you finish, run git status and compare every changed or added file with your paths[^\n]*\n\nYour paths/, "SHU-224: SHU-555 keeps the path self-check last");
  // SHU-549 stopped on mutants dying by thrown errors and SHU-551 on a builder
  // exit; both leave the queue with the cards that wait on them.
  const RECUT_549 = { "SHU-549": "SHU-558", "SHU-550": "SHU-559", "SHU-551": "SHU-560", "SHU-552": "SHU-561", "SHU-553": "SHU-562" };
  assert.equal(after("SHU-558"), undefined, "SHU-224: SHU-558 waits on nothing");
  assert.equal(after("SHU-560"), undefined, "SHU-224: SHU-560 waits on nothing");
  assert.deepEqual(after("SHU-559"), ["SHU-558"], "SHU-224: SHU-559 waits on SHU-558");
  assert.deepEqual(after("SHU-561"), ["SHU-560"], "SHU-224: SHU-561 waits on SHU-560 alone, since SHU-548 landed");
  assert.deepEqual(after("SHU-562"), ["SHU-560"], "SHU-224: SHU-562 waits on SHU-560");
  const recut549 = (text) => text.replace(/\bSHU-(549|550|551|552|553)\b/g, (id) => RECUT_549[id]);
  for (const [from, id] of Object.entries(RECUT_549)) {
    const lane = config.card_lanes.find((entry) => entry.id === id);
    const base = contracts[from];
    assert.deepEqual(lane.initial_build_paths, base.initial_build_paths, `SHU-224: ${id} keeps ${from}'s paths`);
    assert.deepEqual(lane.revision_paths, base.revision_paths, `SHU-224: ${id} keeps ${from}'s revision paths`);
    assert.deepEqual(contracts[id].initial_build_paths, base.initial_build_paths, `SHU-224: ${id}'s contract keeps ${from}'s paths`);
    assert.ok(contracts[id].acceptance.endsWith(`; ${from} never lands.`), `SHU-224: ${id} names the card it replaces`);
    if (from !== "SHU-549") assert.equal(contracts[id].brief, recut549(base.brief), `SHU-224: ${id} keeps ${from}'s brief but for the ids`);
  }
  assert.ok(contracts["SHU-558"].initial_build_paths.includes("tools/browser-acceptance/run.mjs"), "SHU-224: SHU-558 keeps the browser acceptance file for its Remove and View controls");
  assert.match(contracts["SHU-558"].brief, /every mutant to die by an AssertionError in its named test/, "SHU-224: SHU-558 says how a mutant dies");
  assert.match(contracts["SHU-558"].brief, /Never drop or weaken a mutant to make the script pass\./, "SHU-224: SHU-558 keeps every mutant");
  assert.match(contracts["SHU-558"].brief, /real CandidateDocuments rig/, "SHU-224: SHU-558 pins the missing tests on the real rig");
  assert.match(contracts["SHU-558"].brief, /answers 409 and removes nothing/, "SHU-224: SHU-558 pins the foreign stamp");
  assert.match(contracts["SHU-558"].brief, /\n- Before you finish, run git status and compare every changed or added file with your paths[^\n]*\n\nYour paths/, "SHU-224: SHU-558 keeps the path self-check last");
  // SHU-563 is appended after the installed queue and waits on nothing.
  assert.equal(after("SHU-563"), undefined, "SHU-224: SHU-563 waits on nothing");
  const lane563 = config.card_lanes.find((entry) => entry.id === "SHU-563");
  assert.deepEqual(lane563.initial_build_paths, [...contracts["SHU-563"].initial_build_paths], "SHU-224: SHU-563's lane matches its contract");
  assert.deepEqual(lane563.revision_paths, [...contracts["SHU-563"].revision_paths], "SHU-224: SHU-563's revision paths match its contract");
  assert.ok(lane563.initial_build_paths.includes("packages/db/migrations/0220_candidate_document_read_audit.sql"), "SHU-224: SHU-563 owns migration 0220");
  assert.ok(!lane563.initial_build_paths.some((path) => path.startsWith("apps/") || path.startsWith("tools/")), "SHU-224: SHU-563 touches no gateway or browser file");
  assert.ok(lane563.initial_build_paths.includes("packages/private-documents/test/r2-postgres.test.mjs"), "SHU-224: SHU-563's PostgreSQL tests live in the one file npm run test:db runs for this package");
  assert.match(contracts["SHU-563"].brief, /BEFORE TRUNCATE/, "SHU-224: SHU-563's read audit table refuses TRUNCATE");
  assert.match(contracts["SHU-563"].brief, /reader pool/, "SHU-224: SHU-563 keeps reads off the writer pool");
  assert.match(contracts["SHU-563"].brief, /^Card SHU-563:/, "SHU-224: SHU-563's brief names its own card");
  assert.match(contracts["SHU-563"].brief, /Without readPath, everything stays exactly as today/, "SHU-224: SHU-563 keeps every store without the read path as it is");
  assert.match(contracts["SHU-563"].brief, /\n- Before you finish, run git status and compare every changed or added file with your paths[^\n]*\n\nFinish with/, "SHU-224: SHU-563 keeps the path self-check last");
  // SHU-566 to SHU-568 re-cut SHU-560 to SHU-562 after SHU-560 stopped; only the real waits are kept.
  assert.equal(after("SHU-566"), undefined, "SHU-224: SHU-566 waits on nothing");
  assert.deepEqual(after("SHU-567"), ["SHU-566"], "SHU-224: SHU-567 waits only on SHU-566");
  assert.deepEqual(after("SHU-568"), ["SHU-566"], "SHU-224: SHU-568 waits only on SHU-566");
  for (const [from, to] of [["SHU-560", "SHU-566"], ["SHU-561", "SHU-567"], ["SHU-562", "SHU-568"]]) {
    assert.deepEqual([...contracts[to].initial_build_paths], [...contracts[from].initial_build_paths], `SHU-224: ${to} keeps ${from}'s paths`);
    assert.deepEqual(config.card_lanes.find((entry) => entry.id === to).initial_build_paths, [...contracts[to].initial_build_paths], `SHU-224: ${to}'s lane matches its contract`);
    assert.match(contracts[to].brief, new RegExp(`^Card ${to}:`), `SHU-224: ${to}'s brief names its own card`);
    assert.match(contracts[to].acceptance, new RegExp(`${to} is ${from}'s contract re-queued under a fresh id [^;]*; ${from} never lands\\.$`), `SHU-224: ${to} says which card it replaces`);
  }
  assert.match(contracts["SHU-566"].brief, /RETURNING o\.id/, "SHU-224: SHU-566 says how to qualify its RETURNING columns");
  assert.match(contracts["SHU-566"].brief, /Export PostgresCivilIdOcrStore[^\n]*packages\/db\/src\/profile\/index\.ts/, "SHU-224: SHU-566 exports its store from the profile area");
  assert.match(contracts["SHU-566"].acceptance, /OCR_BASELINE: the first sweep[^;]*reads nothing/, "SHU-224: SHU-566 does not flag or read the photos already stored when it first runs");
  assert.match(contracts["SHU-566"].brief, /name: 'AssertionError'/, "SHU-224: SHU-566's mutants must die by AssertionError");
  assert.match(contracts["SHU-566"].brief, /\n- Before you finish, [^\n]*\n[\s\S]*\n\nFinish with/, "SHU-224: SHU-566 keeps its finishing lines last");
  // SHU-570 re-cuts SHU-559 after it stopped: the derived checklist is HTML only,
  // JSON keeps zero document reads, and the two test files it may extend are in its paths.
  for (const id of ["SHU-558", "SHU-559", "SHU-560", "SHU-561", "SHU-562", "SHU-563", "SHU-564", "SHU-566", "SHU-567", "SHU-568", "SHU-570", "SHU-573", "SHU-574", "SHU-575", "SHU-576", "SHU-577", "SHU-579", "SHU-581", "SHU-584", "SHU-586", "SHU-588", "SHU-590", "SHU-592", "SHU-594", "SHU-596", "SHU-598", "SHU-600", "SHU-604", "SHU-605", "SHU-606", "SHU-607", "SHU-608", "SHU-611", "SHU-612", "SHU-613", "SHU-614", "SHU-617", "SHU-618", "SHU-619", "SHU-620", "SHU-622", "SHU-624", "SHU-625", "SHU-628", "SHU-629", "SHU-630", "SHU-631", "SHU-633", "SHU-634", "SHU-635", "SHU-636", "SHU-638", "SHU-640", "SHU-641", "SHU-643", "SHU-644", "SHU-646", "SHU-647"]) assert.ok(!config.dispatch_scope.issue_ids.includes(id), `SHU-224: stopped or landed ${id} is not dispatched again`);
  assert.equal(after("SHU-570"), undefined, "SHU-224: SHU-570 waits on nothing, since SHU-558 has landed");
  const lane570 = config.card_lanes.find((entry) => entry.id === "SHU-570");
  assert.deepEqual(lane570.initial_build_paths, [...contracts["SHU-570"].initial_build_paths], "SHU-224: SHU-570's lane matches its contract");
  assert.deepEqual(lane570.revision_paths, [...contracts["SHU-570"].revision_paths], "SHU-224: SHU-570's revision paths match its contract");
  assert.deepEqual([...contracts["SHU-570"].initial_build_paths], [...contracts["SHU-559"].initial_build_paths, "apps/gateway/test/profile-journey.test.ts", "apps/gateway/test/documents-page.test.ts"], "SHU-224: SHU-570 keeps SHU-559's paths and adds the two tests it may extend");
  assert.match(contracts["SHU-570"].brief, /^Card SHU-570:/, "SHU-224: SHU-570's brief names its own card");
  assert.doesNotMatch(contracts["SHU-570"].brief, /SHU-559 is|in both JSON and HTML/, "SHU-224: SHU-570 no longer asks for derived values on the JSON path");
  assert.match(contracts["SHU-570"].brief, /JSON stays as it is\./, "SHU-224: SHU-570 keeps JSON GET /profile at zero document reads");
  assert.match(contracts["SHU-570"].brief, /Labels come only from the copy\./, "SHU-224: SHU-570 forbids the label override");
  assert.match(contracts["SHU-570"].brief, /\n- apps\/gateway\/test\/profile-kit\.test\.ts\n- apps\/gateway\/test\/profile-journey\.test\.ts\n- apps\/gateway\/test\/documents-page\.test\.ts\n\nOut of scope:/, "SHU-224: SHU-570's brief lists its added paths");
  assert.match(contracts["SHU-570"].brief, /keep every existing test in them as it is\.\n- Before you finish, [^\n]*\n\nYour paths/, "SHU-224: SHU-570 keeps the path self-check last, after its review points");
  assert.match(contracts["SHU-570"].acceptance, /GET \/profile as HTML carries isProfileCompleted/, "SHU-224: SHU-570's acceptance derives on HTML only");
  assert.match(contracts["SHU-570"].acceptance, /Q14_4_JSON: a JSON GET \/profile makes no documents list/, "SHU-224: SHU-570 pins zero document reads on JSON");
  assert.match(contracts["SHU-570"].acceptance, /SHU-570 is SHU-559's contract re-queued under a fresh id [^;]*; SHU-559 never lands\.$/, "SHU-224: SHU-570 says which card it replaces");
  // SHU-573 to SHU-575 re-cut SHU-566 to SHU-568 after SHU-566's builder returned FAILED in its sandbox;
  // SHU-576 and SHU-577 split SHU-570 after it stopped twice.
  assert.equal(after("SHU-573"), undefined, "SHU-224: SHU-573 waits on nothing");
  assert.deepEqual(after("SHU-574"), ["SHU-573"], "SHU-224: SHU-574 waits only on SHU-573");
  assert.deepEqual(after("SHU-575"), ["SHU-573"], "SHU-224: SHU-575 waits only on SHU-573");
  assert.equal(after("SHU-576"), undefined, "SHU-224: SHU-576 waits on nothing");
  assert.deepEqual(after("SHU-577"), ["SHU-576"], "SHU-224: SHU-577 waits only on SHU-576");
  for (const [from, to] of [["SHU-566", "SHU-573"], ["SHU-567", "SHU-574"], ["SHU-568", "SHU-575"]]) {
    assert.deepEqual([...contracts[to].initial_build_paths], [...contracts[from].initial_build_paths], `SHU-224: ${to} keeps ${from}'s paths`);
    assert.match(contracts[to].acceptance, new RegExp(`${to} is ${from}'s contract re-queued under a fresh id [^;]*; ${from} never lands\\.$`), `SHU-224: ${to} says which card it replaces`);
  }
  for (const id of ["SHU-573", "SHU-574", "SHU-575", "SHU-576", "SHU-577"]) {
    const lane = config.card_lanes.find((entry) => entry.id === id);
    assert.deepEqual(lane.initial_build_paths, [...contracts[id].initial_build_paths], `SHU-224: ${id}'s lane matches its contract`);
    assert.deepEqual(lane.revision_paths, [...contracts[id].revision_paths], `SHU-224: ${id}'s revision paths match its contract`);
    assert.match(contracts[id].brief, new RegExp(`^Card ${id}:`), `SHU-224: ${id}'s brief names its own card`);
    assert.match(contracts[id].brief, /never return FAILED because of a sandbox limit/, `SHU-224: ${id} hands in its work when only the sandbox stops the full run`);
    assert.match(contracts[id].brief, /\n\nFinish with [^\n]*$/, `SHU-224: ${id} keeps its finishing paragraph last`);
  }
  assert.match(contracts["SHU-573"].brief, /one-row marker table that migration 0218 creates; the marker is mandatory/, "SHU-224: SHU-573's baseline marker is mandatory");
  assert.match(contracts["SHU-573"].acceptance, /with an empty store, the first sweep writes the marker and no job/, "SHU-224: SHU-573 pins the empty store then upload case");
  assert.deepEqual([...contracts["SHU-576"].initial_build_paths, ...contracts["SHU-577"].initial_build_paths].sort(), [...contracts["SHU-570"].initial_build_paths, "apps/gateway/test/profile-completeness-mutations.mjs"].sort(), "SHU-224: the two halves of SHU-570 share its paths between them, and SHU-577 adds its gateway mutation script");
  assert.ok(contracts["SHU-577"].initial_build_paths.includes("apps/gateway/test/profile-completeness-mutations.mjs"), "SHU-224: SHU-577 may write the gateway mutation script its acceptance requires");
  assert.match(contracts["SHU-577"].acceptance, /\(6\) mutants [^;]*in apps\/gateway\/test\/profile-completeness-mutations\.mjs/, "SHU-224: SHU-577's acceptance names that script");
  assert.match(contracts["SHU-577"].acceptance, /no part of the HTML page says complete; JSON follows item \(5\)/, "SHU-224: SHU-577's failure clause covers the HTML page and leaves JSON to item (5)");
  assert.doesNotMatch(contracts["SHU-577"].brief, /no part of the page or JSON says complete/, "SHU-224: SHU-577 never says JSON must not say complete");
  assert.match(contracts["SHU-577"].acceptance, /Q14_4_JSON: a JSON GET \/profile makes no documents list, no delivery and no completeness read/, "SHU-224: SHU-577 keeps JSON GET /profile at zero document reads");
  assert.match(contracts["SHU-573"].acceptance, /a photo uploaded after it is queued, read and flagged/, "SHU-224: SHU-573 reads and flags a photo uploaded after the baseline");
  assert.match(contracts["SHU-573"].acceptance, /the current-suggestion read never returns a baseline job/, "SHU-224: SHU-573 never shows a baseline job as a suggestion");
  assert.ok(contracts["SHU-576"].initial_build_paths.every((path) => path.startsWith("packages/profile/")), "SHU-224: SHU-576 changes only packages/profile");
  assert.match(contracts["SHU-576"].brief, /Imported nationality has no catalogue id\./, "SHU-224: SHU-576 says what an imported-only nationality does");
  assert.match(contracts["SHU-576"].brief, /called \.trim\(\) on false/, "SHU-224: SHU-576 says mutants on boolean fields die by assertion");
  assert.match(contracts["SHU-577"].brief, /A completeness failure never changes the page's status\./, "SHU-224: SHU-577 keeps the page status when evidence fails");
  assert.match(contracts["SHU-577"].acceptance, /Q14_4_STATUS: [^;]*answers 200/, "SHU-224: SHU-577 pins status 200 when a source fails");
  assert.match(contracts["SHU-577"].acceptance, /real GET \/profile through createGatewayServer/, "SHU-224: SHU-577 tests go through the real route");
  for (const id of ["SHU-576", "SHU-577"]) {
    assert.doesNotMatch(contracts[id].brief, /in both the JSON and the HTML path|as JSON and as HTML both carry|SHU-559/, `SHU-224: ${id} has no JSON-and-HTML leftovers and no stale ids`);
    assert.match(contracts[id].acceptance, new RegExp(`${id} is the [^;]* half of SHU-570's contract[^;]*; SHU-570 never lands\\.$`), `SHU-224: ${id} says which card it splits`);
  }
  // SHU-579 follows up SHU-573's review findings; it shares no file with SHU-574 or SHU-575.
  assert.equal(after("SHU-579"), undefined, "SHU-224: SHU-579 waits on nothing");
  const lane579 = config.card_lanes.find((entry) => entry.id === "SHU-579");
  assert.deepEqual(lane579.initial_build_paths, [...contracts["SHU-579"].initial_build_paths], "SHU-224: SHU-579's lane matches its contract");
  assert.deepEqual(lane579.revision_paths, [...contracts["SHU-579"].revision_paths], "SHU-224: SHU-579's revision paths match its contract");
  for (const id of ["SHU-574", "SHU-575"]) assert.ok(contracts[id].initial_build_paths.every((path) => !contracts["SHU-579"].initial_build_paths.includes(path)), `SHU-224: SHU-579 shares no file with ${id}`);
  assert.match(contracts["SHU-579"].brief, /^Card SHU-579:/, "SHU-224: SHU-579's brief names its own card");
  for (const token of ["OCR_LEASE", "OCR_THROTTLE", "OCR_ORG", "OCR_EXPIRED_NULL", "OCR_ACCEPT_COMPLETE", "OCR_DATES", "OCR_PHOTO_THROW"]) assert.match(contracts["SHU-579"].acceptance, new RegExp(`${token}: `), `SHU-224: SHU-579 pins ${token}`);
  assert.match(contracts["SHU-579"].acceptance, /OCR_LEASE: [^;]*times two reads[^;]*every claimed job it has not finished yet[^]*?neither a claimed job still waiting its turn in the batch nor a late front job/, "SHU-224: SHU-579's lease covers the whole batch, back-photo reads and waiting jobs included");
  assert.match(contracts["SHU-579"].brief, /Renewing only the job about to be read is not enough/, "SHU-224: SHU-579 rules out per-job renewal alone");
  assert.match(contracts["SHU-579"].brief, /never return FAILED because of a sandbox limit/, "SHU-224: SHU-579 hands in its work when only the sandbox stops the full run");
  assert.match(contracts["SHU-579"].brief, /\n- packages\/profile\/test\/civil-id-ocr-mutations\.mjs\n\nOut of scope:/, "SHU-224: SHU-579's brief lists its paths one per line");
  // SHU-581 re-cuts SHU-577 and SHU-584 re-cuts SHU-574, each with its contract gaps settled.
  assert.equal(after("SHU-581"), undefined, "SHU-224: SHU-581 waits on nothing, since SHU-576 has landed");
  assert.equal(after("SHU-584"), undefined, "SHU-224: SHU-584 waits on nothing, since SHU-573 has landed");
  for (const id of ["SHU-579", "SHU-581", "SHU-584", "SHU-586", "SHU-588", "SHU-590", "SHU-592", "SHU-594", "SHU-596", "SHU-598", "SHU-600"]) {
    const lane = config.card_lanes.find((entry) => entry.id === id);
    assert.deepEqual(lane.initial_build_paths, [...contracts[id].initial_build_paths], `SHU-224: ${id}'s lane matches its contract`);
    assert.deepEqual(lane.revision_paths, [...contracts[id].revision_paths], `SHU-224: ${id}'s revision paths match its contract`);
    assert.match(contracts[id].brief, new RegExp(`^Card ${id}:`), `SHU-224: ${id}'s brief names its own card`);
    assert.match(contracts[id].brief, /A mutation script writes each mutant and runs the tests against it[^\n]*documents-page-mutations\.mjs[^\n]*never a regular expression over a source file\./, `SHU-224: ${id} says how a mutation script and a route or Postgres test must work`);
  }
  assert.deepEqual([...contracts["SHU-584"].initial_build_paths], [...contracts["SHU-574"].initial_build_paths, "apps/gateway/src/index.ts"], "SHU-224: SHU-584 keeps SHU-574's paths and adds the gateway entry for the sidebar count");
  assert.ok(!contracts["SHU-584"].initial_build_paths.includes("apps/gateway/src/candidate-documents-http.ts"), "SHU-224: SHU-584 leaves the candidate documents handler alone");
  assert.doesNotMatch(contracts["SHU-584"].acceptance, /\/private-documents\/staff-delivery/, "SHU-224: SHU-584's acceptance never names the unreachable route");
  assert.match(contracts["SHU-584"].acceptance, /REV_ROUTES: [^;]*index\.ts[^;]*synchronous renderWorkspace/, "SHU-224: SHU-584 passes the sidebar count in from the route");
  assert.match(contracts["SHU-584"].acceptance, /GET \/workspace\/civil-ids\/delivery and reached by a real GET through createGatewayServer with no Origin header/, "SHU-224: SHU-584 serves staff images on a reachable route");
  assert.match(contracts["SHU-584"].acceptance, /postgres-civil-id-review\.test\.ts opens a real database/, "SHU-224: SHU-584's Postgres test opens a real database");
  assert.match(contracts["SHU-584"].acceptance, /SHU-584 is SHU-574's contract re-queued under a fresh id [^;]*; SHU-574 never lands\.$/, "SHU-224: SHU-584 says which card it replaces");
  assert.deepEqual([...contracts["SHU-581"].initial_build_paths], [...contracts["SHU-577"].initial_build_paths, "apps/gateway/test/contributions.test.ts", "apps/gateway/src/index.ts"], "SHU-224: SHU-581 keeps SHU-577's paths and adds the PREP_NAV digests");
  assert.match(contracts["SHU-581"].brief, /browserEdit: \{ async notice\(\) \{ return \{\}; \} \}/, "SHU-224: SHU-581 names the route-test fixture");
  assert.match(contracts["SHU-581"].brief, /profileDocument never stamps or changes a field's freshness itself/, "SHU-224: SHU-581 keeps the derived freshness out of the renderer");
  assert.match(contracts["SHU-581"].brief, /Regenerate exactly those 10 expected digests/, "SHU-224: SHU-581 regenerates the PREP_NAV digests and nothing else");
  assert.match(contracts["SHU-581"].brief, /Keep the principal read and readOwn exactly where they are/, "SHU-224: SHU-581 keeps the principal read out of the gatherer");
  assert.match(contracts["SHU-581"].acceptance, /Q14_4_ROUTE: [^;]*real GET \/profile through createGatewayServer[^]*?at least one in Arabic/, "SHU-224: SHU-581 proves the page through the real route");
  assert.match(contracts["SHU-581"].acceptance, /Q14_4_RENDER_PURE: /, "SHU-224: SHU-581 pins the pure renderer");
  assert.match(contracts["SHU-581"].acceptance, /no item links to #field-civilId/, "SHU-224: SHU-581 shows no dead civil ID link");
  assert.match(contracts["SHU-581"].acceptance, /SHU-581 is SHU-577's contract re-queued under a fresh id [^;]*; SHU-577 never lands\.$/, "SHU-224: SHU-581 says which card it replaces");
  // SHU-586 re-cuts SHU-575, which stopped after its revisions ran out on contract gaps.
  assert.equal(after("SHU-586"), undefined, "SHU-224: SHU-586 waits on nothing, since SHU-573 has landed and it shares no file with SHU-579");
  assert.deepEqual([...contracts["SHU-586"].initial_build_paths], [...contracts["SHU-575"].initial_build_paths, "apps/gateway/src/index.ts"], "SHU-224: SHU-586 keeps SHU-575's paths and adds the gateway entry for the one suggestion read");
  for (const path of contracts["SHU-586"].initial_build_paths) assert.ok(!contracts["SHU-579"].initial_build_paths.includes(path), `SHU-224: SHU-586 shares no path with SHU-579 (${path})`);
  assert.doesNotMatch(contracts["SHU-586"].brief, /We are reading your photo/, "SHU-224: SHU-586 drops the reading state the current-suggestion read never returns");
  assert.match(contracts["SHU-586"].brief, /read only in the HTML branch of the GET \/profile handler in apps\/gateway\/src\/index\.ts/, "SHU-224: SHU-586 names the one place the suggestion is read");
  assert.match(contracts["SHU-586"].acceptance, /OCRP_SEAM: [^;]*exactly one read for HTML GET \/profile and zero for JSON GET \/profile, a preview page and the documents page/, "SHU-224: SHU-586 proves the read runs on My profile only");
  assert.match(contracts["SHU-586"].acceptance, /OCRP_E2E: [^;]*runCivilIdOcr from FakeCivilIdOcrReader into InMemoryCivilIdOcrStore shows on a real GET \/profile/, "SHU-224: SHU-586 shows a worker-read suggestion end to end");
  assert.match(contracts["SHU-586"].acceptance, /SHU-586 is SHU-575's contract re-queued under a fresh id [^;]*; SHU-575 never lands\.$/, "SHU-224: SHU-586 says which card it replaces");
  // SHU-588 re-cuts SHU-581, which stopped on a path gap: the principal's email never reached the profile body.
  assert.equal(after("SHU-588"), undefined, "SHU-224: SHU-588 waits on nothing");
  assert.deepEqual([...contracts["SHU-588"].initial_build_paths], [...contracts["SHU-581"].initial_build_paths, "packages/login-contract/src/types.ts", "apps/gateway/src/login-application.ts", "apps/gateway/test/login-application.test.ts", "apps/gateway/src/login-runtime.ts"], "SHU-224: SHU-588 keeps SHU-581's paths and adds the login files that carry the principal's email");
  assert.match(contracts["SHU-588"].brief, /calls authzStore\.getPrincipal\(personId\) and throws the result away/, "SHU-224: SHU-588 reuses the principal read the login already makes");
  assert.match(contracts["SHU-588"].brief, /without it, profile\(\) calls roleFor exactly as today and the body stays \{ personId, role \}/, "SHU-224: SHU-588 keeps the profile body unchanged without the new method");
  assert.match(contracts["SHU-588"].brief, /escapeHtml turns an apostrophe into &#39;/, "SHU-224: SHU-588 says how to find escaped copy in a page");
  assert.match(contracts["SHU-588"].acceptance, /Q14_4_EMAIL: [^;]*renders 'Profile complete'/, "SHU-224: SHU-588 proves 'Profile complete' is reachable");
  assert.match(contracts["SHU-588"].acceptance, /Q14_4_NOWRITE: [^;]*write methods throw/, "SHU-224: SHU-588 proves no write with fakes inside its paths");
  assert.match(contracts["SHU-588"].acceptance, /Q14_4_STATUS's civil ID case fails the gatherer's own civil ID read while readOwn succeeds/, "SHU-224: SHU-588 states which civil ID failure the page survives");
  assert.doesNotMatch(contracts["SHU-588"].acceptance, /real store seams/, "SHU-224: SHU-588 drops the no-write test its paths could not hold");
  assert.match(contracts["SHU-588"].acceptance, /SHU-588 is SHU-581's contract re-queued under a fresh id [^;]*; SHU-581 never lands\.$/, "SHU-224: SHU-588 says which card it replaces");
  // SHU-590 re-cuts SHU-584, which used up its revisions on build faults.
  assert.equal(after("SHU-590"), undefined, "SHU-224: SHU-590 waits on nothing");
  assert.deepEqual([...contracts["SHU-590"].initial_build_paths], [...contracts["SHU-584"].initial_build_paths], "SHU-224: SHU-590 keeps SHU-584's paths");
  assert.match(contracts["SHU-590"].brief, /The rejected branch states reason IS NOT NULL explicitly/, "SHU-224: SHU-590 closes the NULL CHECK gap");
  assert.match(contracts["SHU-590"].brief, /every insert uses a subject and a reviewer that differ/, "SHU-224: SHU-590 exercises each CHECK on its own");
  assert.match(contracts["SHU-590"].brief, /'list a released or decided row', 'clear needs_review without a decision' and 'read the state twice'/, "SHU-224: SHU-590 names the mutants the last script left out");
  assert.match(contracts["SHU-590"].acceptance, /REV_EXACT: a wrong Origin and a cross-site Sec-Fetch-Site are each 403 before the body is read/, "SHU-224: SHU-590 asserts the exact origin refusal");
  assert.match(contracts["SHU-590"].acceptance, /SHU-590 is SHU-584's contract re-queued under a fresh id [^;]*; SHU-584 never lands\.$/, "SHU-224: SHU-590 says which card it replaces");
  // SHU-592 re-cuts SHU-586, which used up its revisions on build faults.
  assert.equal(after("SHU-592"), undefined, "SHU-224: SHU-592 waits on nothing");
  assert.deepEqual([...contracts["SHU-592"].initial_build_paths], [...contracts["SHU-586"].initial_build_paths], "SHU-224: SHU-592 keeps SHU-586's paths");
  assert.doesNotMatch(contracts["SHU-592"].brief, /We are reading your photo/, "SHU-224: SHU-592 keeps the reading state out");
  assert.match(contracts["SHU-592"].brief, /The person id comes from requesterPrincipalId[^\n]*Never read result\.body\?\.personId after readOwn/, "SHU-224: SHU-592 names where the person id comes from");
  assert.match(contracts["SHU-592"].brief, /do not touch section\(\) or row\(\)/, "SHU-224: SHU-592 keeps the other profile rows where they are");
  assert.match(contracts["SHU-592"].brief, /A direct call to handleCivilIdSuggestion or profileDocument never stands in for an acceptance test/, "SHU-224: SHU-592 runs every acceptance test through the server");
  assert.match(contracts["SHU-592"].acceptance, /OCRP_CASES: duplicate number, expired expiry, KW and BH length refusals, double POST with one submission id \(raced and one after the other, both 303\), values already on file \(303 and resolved, then 409 for a retry after it\), replaced photo version/, "SHU-224: SHU-592 lists the cases the last run missed");
  assert.match(contracts["SHU-592"].brief, /CivilIdStore\.submissionRecorded, passed in through wiring\/profile\.ts/, "SHU-224: SHU-592 answers a finished accept's retry with the same 303");
  assert.match(contracts["SHU-592"].brief, /CIV answers nothing_to_save when the read number and expiry are already on file\. On accept that is not a refusal/, "SHU-224: SHU-592 clears a suggestion that matches what is on file");
  assert.match(contracts["SHU-592"].acceptance, /SHU-592 is SHU-586's contract re-queued under a fresh id [^;]*; SHU-586 never lands\.$/, "SHU-224: SHU-592 says which card it replaces");
  // SHU-594 re-cuts SHU-588, which used up its revisions on test faults.
  assert.equal(after("SHU-594"), undefined, "SHU-224: SHU-594 waits on nothing");
  assert.deepEqual([...contracts["SHU-594"].initial_build_paths], [...contracts["SHU-588"].initial_build_paths], "SHU-224: SHU-594 keeps SHU-588's paths");
  assert.match(contracts["SHU-594"].brief, /A test never matches, or refuses, the bare text 'Profile complete'/, "SHU-224: SHU-594 forbids the bare-text match");
  assert.match(contracts["SHU-594"].brief, /assert it as \/<h2>Profile complete<\\\/h2>\//, "SHU-224: SHU-594 anchors the complete state to its heading");
  assert.match(contracts["SHU-594"].brief, /the list is Display name and Phone number, in that order/, "SHU-224: SHU-594 spells out the clear-a-field list");
  assert.match(contracts["SHU-594"].acceptance, /Q14_4_ANCHOR: no test matches or refuses the bare text 'Profile complete'/, "SHU-224: SHU-594 adds the anchor clause");
  assert.match(contracts["SHU-594"].acceptance, /SHU-594 is SHU-588's contract re-queued under a fresh id [^;]*; SHU-588 never lands\.$/, "SHU-224: SHU-594 says which card it replaces");
  // SHU-596 re-cuts SHU-590, which used up its revisions on build and test faults.
  assert.equal(after("SHU-596"), undefined, "SHU-224: SHU-596 waits on nothing");
  assert.deepEqual([...contracts["SHU-596"].initial_build_paths], [...contracts["SHU-590"].initial_build_paths], "SHU-224: SHU-596 keeps SHU-590's paths");
  assert.match(contracts["SHU-596"].brief, /The person id for the Civil ID row's decision comes from requesterPrincipalId[^\n]*Never read result\.body\?\.personId after readOwn/, "SHU-224: SHU-596 names where the person id comes from");
  assert.match(contracts["SHU-596"].brief, /Both mutation scripts [^\n]*write each mutant and run the tests against it/, "SHU-224: SHU-596 asks for mutation scripts that write mutants");
  assert.match(contracts["SHU-596"].brief, /imports PostgresCivilIdReviewStore/, "SHU-224: SHU-596's db test drives the real store");
  assert.match(contracts["SHU-596"].acceptance, /REV_PERSON: the Civil ID row's decision is read with requesterPrincipalId/, "SHU-224: SHU-596 adds the person-id clause");
  assert.match(contracts["SHU-596"].acceptance, /SHU-596 is SHU-590's contract re-queued under a fresh id [^;]*; SHU-590 never lands\.$/, "SHU-224: SHU-596 says which card it replaces");
  // SHU-598 re-cuts SHU-592, which used up its revisions on test faults.
  assert.equal(after("SHU-598"), undefined, "SHU-224: SHU-598 waits on nothing");
  assert.deepEqual([...contracts["SHU-598"].initial_build_paths], [...contracts["SHU-592"].initial_build_paths], "SHU-224: SHU-598 keeps SHU-592's paths");
  assert.doesNotMatch(contracts["SHU-598"].brief, /We are reading your photo/, "SHU-224: SHU-598 keeps the reading state out");
  assert.match(contracts["SHU-598"].brief, /SYNTHETIC_PROFILE_FIXTURES\.unavailable from packages\/profile\/src\/fixtures\.ts/, "SHU-224: SHU-598 measures the counts on the real projection");
  assert.match(contracts["SHU-598"].brief, /CIVIL_ID_MESSAGES\.stale_revision in packages\/profile\/src\/civil-id\.ts/, "SHU-224: SHU-598 names the real 409 message");
  assert.match(contracts["SHU-598"].brief, /no createGatewayServer\(\.\.\., login as never\)/, "SHU-224: SHU-598 forbids the hand-built login");
  assert.match(contracts["SHU-598"].acceptance, /OCRP_REAL: every count, id list and message a test expects comes from the real code/, "SHU-224: SHU-598 adds the real-code clause");
  assert.match(contracts["SHU-598"].acceptance, /SHU-598 is SHU-592's contract re-queued under a fresh id [^;]*; SHU-592 never lands\.$/, "SHU-224: SHU-598 says which card it replaces");
  assert.match(contracts["SHU-598"].brief, /takes its expiry from the test's own Asia\/Kuwait date through the clock port[^\n]*The separate expired-date case stays as it is\./, "SHU-224: SHU-598 derives the not-expired date from the test's clock");
  // SHU-600 re-cuts SHU-596, which used up its revisions on build and test faults.
  assert.equal(after("SHU-600"), undefined, "SHU-224: SHU-600 waits on nothing");
  assert.deepEqual([...contracts["SHU-600"].initial_build_paths], [...contracts["SHU-596"].initial_build_paths, "apps/gateway/src/civil-id-http.ts", "apps/gateway/test/civil-id-http.test.ts"], "SHU-224: SHU-600 keeps SHU-596's paths and adds the Civil ID row and its test");
  assert.match(contracts["SHU-600"].brief, /\n- apps\/gateway\/src\/civil-id-http\.ts\n- apps\/gateway\/test\/civil-id-http\.test\.ts\n\nOut of scope:/, "SHU-224: SHU-600's brief lists its added paths");
  assert.match(contracts["SHU-600"].brief, /seeds principals with \(id\) or \(id, display_name, email\) only/, "SHU-224: SHU-600 seeds principals with its real columns");
  assert.match(contracts["SHU-600"].brief, /Staff delivery reads the photo through the trusted read hydrator/, "SHU-224: SHU-600 loads R2 photos before serving them");
  assert.match(contracts["SHU-600"].brief, /literal label 'staff-delivery-v1'/, "SHU-224: SHU-600 pins the staff label with a positive test");
  assert.match(contracts["SHU-600"].brief, /renderCivilIdRow in apps\/gateway\/src\/civil-id-http\.ts takes the decision[^\n]*PROFILE_COPY/, "SHU-224: SHU-600 renders the decision inside the row from the copy");
  assert.match(contracts["SHU-600"].acceptance, /REV_FAULTS: the db test seeds principals/, "SHU-224: SHU-600 adds the review-faults clause");
  assert.match(contracts["SHU-600"].acceptance, /SHU-600 is SHU-596's contract re-queued under a fresh id [^;]*; SHU-596 never lands\.$/, "SHU-224: SHU-600 says which card it replaces");
  // SHU-600 stopped after six whole-card runs, so the staff civil ID check is
  // split in three and the People directory, the next lane 1 card, in two.
  assert.equal(after("SHU-604"), undefined, "SHU-224: SHU-604 (the review store) waits on nothing");
  assert.equal(after("SHU-605"), undefined, "SHU-224: SHU-605 (the staff image links) waits on nothing: its audit store is a port");
  assert.deepEqual(after("SHU-606"), ["SHU-604", "SHU-605"], "SHU-224: SHU-606 (the pages) waits on the store and the image links it wires");
  assert.deepEqual(after("SHU-607"), ["SHU-604"], "SHU-224: SHU-607 (the directory query) waits on the decisions table its civil ID state reads");
  assert.deepEqual(after("SHU-608"), ["SHU-607"], "SHU-224: SHU-608 (the People page) waits on the query it renders");
  const migrations = fs.readdirSync(join(COORDINATOR_DIR, "../../packages/db/migrations"));
  for (const [id, file] of [["SHU-604", "0219_civil_id_reviews.sql"], ["SHU-607", "0227_people_directory_indexes.sql"]]) {
    assert.ok(contracts[id].initial_build_paths.includes(`packages/db/migrations/${file}`), `SHU-224: ${id} owns ${file}`);
    assert.ok(!migrations.some((name) => name.slice(0, 5) === file.slice(0, 5) && name !== file), `SHU-224: ${id}'s migration number ${file.slice(0, 4)} is not taken by a different landed migration (the card's own file may have landed)`);
  }
  assert.ok(!contracts["SHU-608"].acceptance.includes("/workspace/people/"), "SHU-224: SHU-608 asks for no link to a Person page no route serves");
  assert.match(contracts["SHU-604"].acceptance, /a released row whose needs_review is still true gives null from stateFor and stays out of listPending/, "SHU-224: SHU-604 keeps released civil IDs out of waiting");
  for (const id of ["SHU-604", "SHU-605", "SHU-606", "SHU-607", "SHU-608"]) {
    const lane = config.card_lanes.find((entry) => entry.id === id);
    assert.deepEqual(lane.initial_build_paths, [...contracts[id].initial_build_paths], `SHU-224: ${id}'s lane matches its contract`);
    assert.deepEqual(lane.revision_paths, [...contracts[id].revision_paths], `SHU-224: ${id}'s revision paths match its contract`);
    assert.match(contracts[id].brief, new RegExp(`^Card ${id}:`), `SHU-224: ${id}'s brief names its own card`);
    assert.match(contracts[id].brief, /A mutation script writes each mutant and runs the tests against it/, `SHU-224: ${id} says a mutation script writes its mutants`);
    assert.match(contracts[id].brief, /\n- Before you finish, run git status and compare every changed or added file with your paths[^\n]*\n\nFinish with/, `SHU-224: ${id} keeps the path self-check`);
    const listed = contracts[id].brief.slice(contracts[id].brief.indexOf("\nYour paths"), contracts[id].brief.indexOf("\n\nOut of scope:")).split("\n").filter((line) => line.startsWith("- ")).map((line) => line.slice(2));
    assert.deepEqual(listed, [...contracts[id].initial_build_paths], `SHU-224: ${id}'s brief lists exactly its paths`);
  }
  assert.match(contracts["SHU-604"].brief, /reason !~ '\[\\u0001-\\u001F\\u007F-\\u009F\]'\)\. Write the pattern as a plain '\.\.\.' literal with single backslashes/, "SHU-224: SHU-604 spells out the control-character CHECK as a plain literal");
  assert.match(contracts["SHU-604"].brief, /reason IS NOT NULL AND char_length\(reason\) BETWEEN 1 AND 300/, "SHU-224: SHU-604's rejected branch states reason IS NOT NULL");
  assert.match(contracts["SHU-604"].brief, /INSERT INTO principals\(id\) or \(id, display_name, email\) only/, "SHU-224: SHU-604 seeds principals with their real columns");
  assert.match(contracts["SHU-604"].brief, /PostgresPersonProfileStore\.CivilIdReviewStore/, "SHU-224: SHU-604 attaches its store without a new export");
  assert.match(contracts["SHU-605"].brief, /'staff-delivery-v1' \+ '\\u0000' \+ payload/, "SHU-224: SHU-605 names the staff MAC label");
  assert.match(contracts["SHU-605"].acceptance, /literal label 'staff-delivery-v1'[^;]*accepted/, "SHU-224: SHU-605 pins the label with a positive test");
  assert.match(contracts["SHU-605"].acceptance, /documentReadHydrator before find/, "SHU-224: SHU-605 loads R2 photos before serving them");
  assert.ok(contracts["SHU-605"].initial_build_paths.every((path) => path.startsWith("packages/private-documents/")), "SHU-224: SHU-605 stays inside packages/private-documents");
  assert.match(contracts["SHU-606"].brief, /startRealProfileServer[^\n]*Never build a login application or call createGatewayServer\(\.\.\., login\) by hand outside that helper/, "SHU-224: SHU-606 requires the shared real profile server");
  assert.match(contracts["SHU-606"].brief, /My profile reads the civil ID twice per render[^\n]*do not assert one/, "SHU-224: SHU-606 says the civil ID is read twice per render");
  assert.match(contracts["SHU-606"].acceptance, /sibling files of the compiled module[^;]*swap-module\.mjs/, "SHU-224: SHU-606 mutates sibling files through the swap hook");
  assert.match(contracts["SHU-608"].acceptance, /sibling files of the compiled module[^;]*swap-module\.mjs/, "SHU-224: SHU-608 mutates sibling files through the swap hook");
  assert.ok(!contracts["SHU-606"].initial_build_paths.includes("apps/gateway/src/candidate-documents-http.ts"), "SHU-224: SHU-606 leaves the candidate documents handler alone");
  // SHU-611 re-queues SHU-604 unchanged after its run ended unreviewed (the
  // review sandbox stayed busy); the three cards waiting on it are re-cut too.
  const recut604 = { "SHU-604": "SHU-611", "SHU-606": "SHU-612", "SHU-607": "SHU-613", "SHU-608": "SHU-614" };
  assert.equal(after("SHU-611"), undefined, "SHU-224: SHU-611 (the review store) waits on nothing");
  assert.deepEqual(after("SHU-612"), ["SHU-611"], "SHU-224: SHU-612 (the pages) waits on the store only, since SHU-605 landed");
  assert.deepEqual(after("SHU-613"), ["SHU-611"], "SHU-224: SHU-613 (the directory query) waits on the decisions table it indexes");
  assert.deepEqual(after("SHU-614"), ["SHU-613"], "SHU-224: SHU-614 (the People page) waits on the query it renders");
  for (const [from, to] of Object.entries(recut604)) {
    const lane = config.card_lanes.find((entry) => entry.id === to);
    assert.equal(lane.authorization_ref, to, `SHU-224: ${to}'s lane authorizes itself`);
    assert.deepEqual(lane.initial_build_paths, [...contracts[from].initial_build_paths], `SHU-224: ${to} keeps ${from}'s paths`);
    assert.deepEqual(lane.revision_paths, [...contracts[from].revision_paths], `SHU-224: ${to} keeps ${from}'s revision paths`);
    assert.deepEqual([...contracts[to].initial_build_paths], [...contracts[from].initial_build_paths], `SHU-224: ${to}'s contract keeps ${from}'s paths`);
    const renamed = (text) => text.replace(/\bSHU-(604|606|607|608)\b/g, (id) => recut604[id]);
    assert.equal(contracts[to].brief, renamed(contracts[from].brief), `SHU-224: ${to}'s brief is ${from}'s with only the ids changed`);
    assert.ok(contracts[to].acceptance.startsWith(renamed(contracts[from].acceptance)), `SHU-224: ${to}'s acceptance is ${from}'s with only the ids changed`);
    assert.match(contracts[to].acceptance, new RegExp(`${to} is ${from}'s contract re-queued under a fresh id [^;]*; ${from} never lands\\.$`), `SHU-224: ${to} says which card it replaces`);
    assert.doesNotMatch(contracts[to].brief, /\bSHU-60[4678]\b/, `SHU-224: ${to}'s brief names no card it replaces`);
  }
  // SHU-616 re-queues SHU-611 (first SHU-604) after the landed-number check
  // above refused the card's own migration; the three cards waiting on it go too.
  const recut611 = { "SHU-604": "SHU-616", "SHU-606": "SHU-617", "SHU-607": "SHU-618", "SHU-608": "SHU-619" };
  const recut611From = { "SHU-604": "SHU-611", "SHU-606": "SHU-612", "SHU-607": "SHU-613", "SHU-608": "SHU-614" };
  assert.equal(after("SHU-616"), undefined, "SHU-224: SHU-616 (the review store) waits on nothing");
  assert.deepEqual(after("SHU-617"), ["SHU-616"], "SHU-224: SHU-617 (the pages) waits on the store");
  assert.deepEqual(after("SHU-618"), ["SHU-616"], "SHU-224: SHU-618 (the directory query) waits on the decisions table it indexes");
  assert.deepEqual(after("SHU-619"), ["SHU-618"], "SHU-224: SHU-619 (the People page) waits on the query it renders");
  for (const [original, to] of Object.entries(recut611)) {
    const from = recut611From[original];
    const lane = config.card_lanes.find((entry) => entry.id === to);
    assert.equal(lane.authorization_ref, to, `SHU-224: ${to}'s lane authorizes itself`);
    assert.deepEqual(lane.initial_build_paths, [...contracts[original].initial_build_paths], `SHU-224: ${to} keeps ${original}'s paths`);
    assert.deepEqual(lane.revision_paths, [...contracts[original].revision_paths], `SHU-224: ${to} keeps ${original}'s revision paths`);
    const renamed = (text) => text.replace(/\bSHU-(604|606|607|608)\b/g, (id) => recut611[id]);
    assert.equal(contracts[to].brief, renamed(contracts[original].brief), `SHU-224: ${to}'s brief is ${original}'s with only the ids changed`);
    assert.ok(contracts[to].acceptance.startsWith(renamed(contracts[original].acceptance)), `SHU-224: ${to}'s acceptance is ${original}'s with only the ids changed`);
    assert.match(contracts[to].acceptance, new RegExp(`${to} is ${from}'s contract \\(first ${original}'s\\) re-queued under a fresh id [^;]*; ${from} and ${original} never land\\.$`), `SHU-224: ${to} says which cards it replaces`);
    assert.doesNotMatch(contracts[to].brief, /\bSHU-6(0[4678]|1[1-4])\b/, `SHU-224: ${to}'s brief names no card it replaces`);
  }
  // SHU-620 fixes the store SHU-616 landed: a photo replaced during a pending
  // check must make the old decision stale, plus three smaller faults.
  assert.equal(after("SHU-620"), undefined, "SHU-224: SHU-620 waits on nothing: SHU-616 has landed");
  {
    const lane = config.card_lanes.find((entry) => entry.id === "SHU-620");
    assert.deepEqual(lane.initial_build_paths, [...contracts["SHU-620"].initial_build_paths], "SHU-224: SHU-620's lane matches its contract");
    assert.deepEqual(lane.revision_paths, [...contracts["SHU-620"].revision_paths], "SHU-224: SHU-620's revision paths match its contract");
    assert.match(contracts["SHU-620"].brief, /^Card SHU-620:/, "SHU-224: SHU-620's brief names its own card");
    const listed = contracts["SHU-620"].brief.slice(contracts["SHU-620"].brief.indexOf("\nYour paths"), contracts["SHU-620"].brief.indexOf("\n\nOut of scope:")).split("\n").filter((line) => line.startsWith("- ")).map((line) => line.slice(2));
    assert.deepEqual(listed, [...contracts["SHU-620"].initial_build_paths], "SHU-224: SHU-620's brief lists exactly its paths");
    assert.ok(!contracts["SHU-620"].initial_build_paths.some((path) => path.includes("/migrations/") || path.endsWith("/index.ts")), "SHU-224: SHU-620 adds no migration and touches no barrel file");
    for (const id of ["SHU-622", "SHU-624", "SHU-625"]) {
      assert.ok(!contracts[id].initial_build_paths.some((path) => contracts["SHU-620"].initial_build_paths.includes(path)), `SHU-224: SHU-620 shares no path with ${id}`);
    }
    assert.match(contracts["SHU-620"].acceptance, /REVFIX_PHOTO: a new civil photo version queued by the OCR sweep bumps person_civil_ids\.revision whether or not needs_review is already true/, "SHU-224: SHU-620 bumps the revision on a photo replaced mid-check");
    assert.match(contracts["SHU-620"].acceptance, /answers stale_revision and stores nothing/, "SHU-224: SHU-620 proves the old decision goes stale");
    assert.match(contracts["SHU-620"].acceptance, /REVFIX_REPLAY: [^;]*after it takes the FOR UPDATE lock[^;]*never not_waiting/, "SHU-224: SHU-620 re-checks confirm_ref under the lock");
    assert.match(contracts["SHU-620"].acceptance, /REVFIX_SYNC: [^;]*countPending and readForDecision/, "SHU-224: SHU-620 syncs the OCR state in every read");
    assert.match(contracts["SHU-620"].acceptance, /REVFIX_INMEMORY: [^;]*reason is null, empty, longer than 300 characters or holds a control character/, "SHU-224: SHU-620 matches the 0219 reason CHECK in memory");
    assert.match(contracts["SHU-620"].brief, /A mutation script writes each mutant and runs the tests against it/, "SHU-224: SHU-620 says a mutation script writes its mutants");
  }
  // SHU-622 re-queues SHU-617, which stopped BLOCKED on a path gap: the
  // production StaffDocuments wiring needs the login runtime.
  assert.deepEqual(after("SHU-622"), ["SHU-620"], "SHU-224: SHU-622 waits on the stale-photo fix (the store SHU-616 has landed, and a lane waits on queued cards only), so the review page never lands before it");
  {
    const lane = config.card_lanes.find((entry) => entry.id === "SHU-622");
    const expected = [...contracts["SHU-617"].initial_build_paths, "apps/gateway/src/login-runtime.ts"];
    assert.deepEqual(lane.initial_build_paths, expected, "SHU-224: SHU-622 keeps SHU-617's paths and adds the login runtime");
    assert.deepEqual(lane.revision_paths, [...contracts["SHU-617"].revision_paths, "apps/gateway/src/login-runtime.ts"], "SHU-224: SHU-622 may revise the login runtime too");
    assert.deepEqual([...contracts["SHU-622"].initial_build_paths], expected, "SHU-224: SHU-622's contract matches its lane");
    const listed = contracts["SHU-622"].brief.slice(contracts["SHU-622"].brief.indexOf("\nYour paths"), contracts["SHU-622"].brief.indexOf("\n\nOut of scope:")).split("\n").filter((line) => line.startsWith("- ")).map((line) => line.slice(2));
    assert.deepEqual(listed, expected, "SHU-224: SHU-622's brief lists exactly its paths");
    assert.match(contracts["SHU-622"].brief, /^Card SHU-622:/, "SHU-224: SHU-622's brief names its own card");
    assert.doesNotMatch(contracts["SHU-622"].brief, /\bSHU-6(0[4678]|1[1-4])\b/, "SHU-224: SHU-622's brief names no card it replaces except in the wiring note");
    assert.match(contracts["SHU-622"].brief, /createRuntimeLoginFromEnv calls wireProfile[^\n]*builds CandidateDocuments afterwards[^\n]*login-runtime\.ts is now in your paths/, "SHU-224: SHU-622 explains where the production wiring goes");
    assert.match(contracts["SHU-622"].acceptance, /SHU-622 is SHU-617's contract re-queued under a fresh id [^;]*login-runtime\.ts[^;]*; SHU-617 never lands\.$/, "SHU-224: SHU-622 says which card it replaces");
    assert.ok(contracts["SHU-622"].acceptance.startsWith(contracts["SHU-617"].acceptance.replace(/\bSHU-617\b/g, "SHU-622")), "SHU-224: SHU-622's acceptance is SHU-617's with only the id changed");
  }
  // SHU-624 re-queues SHU-618, which ran out of revisions on test-setup
  // faults, with every finding named; SHU-625 re-queues SHU-619 after it.
  assert.equal(after("SHU-624"), undefined, "SHU-224: SHU-624 (the directory query) waits on nothing: the decisions table it reads landed with SHU-616");
  assert.deepEqual(after("SHU-625"), ["SHU-624"], "SHU-224: SHU-625 (the People page) waits on the query it renders");
  for (const [from, to] of [["SHU-618", "SHU-624"], ["SHU-619", "SHU-625"]]) {
    const lane = config.card_lanes.find((entry) => entry.id === to);
    assert.equal(lane.authorization_ref, to, `SHU-224: ${to}'s lane authorizes itself`);
    assert.deepEqual(lane.initial_build_paths, [...contracts[from].initial_build_paths], `SHU-224: ${to} keeps ${from}'s paths`);
    assert.deepEqual(lane.revision_paths, [...contracts[from].revision_paths], `SHU-224: ${to} keeps ${from}'s revision paths`);
    assert.match(contracts[to].brief, new RegExp(`^Card ${to}:`), `SHU-224: ${to}'s brief names its own card`);
    assert.match(contracts[to].acceptance, new RegExp(`${to} is ${from}'s contract re-queued under a fresh id [^;]*; ${from} never lands\\.$`), `SHU-224: ${to} says which card it replaces`);
    assert.equal(contracts[to].acceptance.split(" is SHU-").length, 2, `SHU-224: ${to}'s acceptance carries one re-queue sentence`);
    assert.doesNotMatch(contracts[to].brief.replace("Faults the last run of this card (SHU-618)", ""), /\bSHU-6(0[4678]|1[1-57-9])\b/, `SHU-224: ${to}'s brief names no replaced card outside its fault note (SHU-616 has landed)`);
  }
  assert.match(contracts["SHU-625"].brief, /SHU-624/, "SHU-224: SHU-625 builds against SHU-624");
  const brief624 = contracts["SHU-624"].brief;
  assert.match(brief624, /imports runMigrations from "@studenthub\/db"/, "SHU-224: SHU-624 imports runMigrations the landed way");
  assert.match(brief624, /if \(!URL\) throw Error\("DATABASE_URL is required[^\n]*no test-runner skip option and no silent early return/, "SHU-224: SHU-624 throws without DATABASE_URL");
  assert.match(brief624, /'Paged 00 Person'[^\n]*null stays null[^\n]*never start with 0/, "SHU-224: SHU-624 names the fixture faults");
  assert.match(brief624, /ci\.code IS DISTINCT FROM 'KW'/, "SHU-224: SHU-624 names the Kuwaiti-mother check");
  assert.match(brief624, /pinned against classifySearchTerm by one table-driven test/, "SHU-224: SHU-624 pins the SQL classifier");
  assert.match(brief624, /derived from PEOPLE_DETAILS_KEYS/, "SHU-224: SHU-624 derives the details fixtures");
  assert.match(brief624, /not a uuid, and a page that is not a whole number[^\n]*q of "" \(or only whitespace\) means everyone/, "SHU-224: SHU-624 validates before SQL");
  assert.match(brief624, /q is capped[^\n]*2047-byte limit/, "SHU-224: SHU-624 caps the search term");
  assert.match(contracts["SHU-624"].acceptance, /DIRDB_SETUP: the db test imports runMigrations from "@studenthub\/db"/, "SHU-224: SHU-624 adds the setup clause");
  assert.match(contracts["SHU-624"].brief, /compares pp\.nationality_id = \$7::uuid directly[^\n]*person_profiles_nationality_id_idx/, "SHU-224: SHU-624 filters nationality on the indexed column");
  for (const id of ["SHU-616"]) assert.ok(!config.dispatch_scope.issue_ids.includes(id), `SHU-224: landed ${id} is not dispatched again`);
  // SHU-628 re-queues SHU-624 unchanged (its review result failed callback
  // binding, a box fault); SHU-629 re-queues SHU-625 after it.
  assert.equal(after("SHU-628"), undefined, "SHU-224: SHU-628 (the directory query) waits on nothing");
  assert.deepEqual(after("SHU-629"), ["SHU-628"], "SHU-224: SHU-629 (the People page) waits on the query it renders");
  for (const [from, to] of [["SHU-624", "SHU-628"], ["SHU-625", "SHU-629"]]) {
    const lane = config.card_lanes.find((entry) => entry.id === to);
    assert.equal(lane.authorization_ref, to, `SHU-224: ${to}'s lane authorizes itself`);
    assert.deepEqual(lane.initial_build_paths, [...contracts[from].initial_build_paths], `SHU-224: ${to} keeps ${from}'s paths`);
    assert.deepEqual(lane.revision_paths, [...contracts[from].revision_paths], `SHU-224: ${to} keeps ${from}'s revision paths`);
    const renamed = (text) => text.replace(/\bSHU-(624|625)\b/g, (id) => ({ "SHU-624": "SHU-628", "SHU-625": "SHU-629" })[id]);
    assert.equal(contracts[to].brief, renamed(contracts[from].brief), `SHU-224: ${to}'s brief is ${from}'s with only the ids changed`);
    const fromBody = contracts[from].acceptance.slice(0, contracts[from].acceptance.lastIndexOf(` ${from} is `));
    assert.ok(contracts[to].acceptance.startsWith(renamed(fromBody)), `SHU-224: ${to}'s acceptance is ${from}'s with only the ids changed`);
    assert.match(contracts[to].acceptance, new RegExp(`${to} is ${from}'s contract re-queued under a fresh id [^;]*; ${from} never lands\\.$`), `SHU-224: ${to} says which card it replaces`);
    assert.equal(contracts[to].acceptance.split(" is SHU-").length, 2, `SHU-224: ${to}'s acceptance carries one re-queue sentence`);
  }
  // SHU-630 and SHU-631 split SHU-622, which stopped BLOCKED: no HTTP tests,
  // none of the named mutants, and a sidebar gate that checked the role only.
  assert.equal(after("SHU-630"), undefined, "SHU-224: SHU-630 (the staff pages) waits on nothing: SHU-620 has landed");
  assert.deepEqual(after("SHU-631"), ["SHU-630"], "SHU-224: SHU-631 (the sidebar link and My profile row) waits on the routes and login.civilIdReview it builds against");
  for (const id of ["SHU-630", "SHU-631"]) {
    const lane = config.card_lanes.find((entry) => entry.id === id);
    assert.equal(lane.authorization_ref, id, `SHU-224: ${id}'s lane authorizes itself`);
    assert.deepEqual(lane.initial_build_paths, [...contracts[id].initial_build_paths], `SHU-224: ${id}'s lane matches its contract`);
    assert.deepEqual(lane.revision_paths, [...contracts[id].revision_paths], `SHU-224: ${id}'s revision paths match its contract`);
    assert.match(contracts[id].brief, new RegExp(`^Card ${id}:`), `SHU-224: ${id}'s brief names its own card`);
    const listed = contracts[id].brief.slice(contracts[id].brief.indexOf("\nYour paths"), contracts[id].brief.indexOf("\n\nOut of scope:")).split("\n").filter((line) => line.startsWith("- ")).map((line) => line.slice(2));
    assert.deepEqual(listed, [...contracts[id].initial_build_paths], `SHU-224: ${id}'s brief lists exactly its paths`);
    assert.ok(contracts[id].brief.includes(contracts[id].acceptance), `SHU-224: ${id}'s brief carries its acceptance`);
    assert.match(contracts[id].acceptance, new RegExp(`${id} is part of SHU-622's contract re-queued under a fresh id [^;]*; SHU-622 never lands\\.$`), `SHU-224: ${id} says which card it replaces`);
    assert.match(contracts[id].brief, /\(A\) apps\/gateway\/test\/civil-id-review-http\.test\.ts had three tests[^\n]*\(B\)[^\n]*\(C\) the sidebar gate[^\n]*the U1_COPY key count/, `SHU-224: ${id} names every finding of SHU-622's review`);
    assert.match(contracts[id].brief, /A test that calls a handler, a renderer or a route table directly does not pin an acceptance item/, `SHU-224: ${id} requires real HTTP tests`);
    assert.match(contracts[id].brief, /runs the unmutated control first with --test-name-pattern[^\n]*name: 'AssertionError' on that test's own assertion message[^\n]*asserts the dist file is byte-identical/, `SHU-224: ${id} names the mutation script's rigor`);
    assert.doesNotMatch(contracts[id].brief, /\bSHU-6(0[4678]|1[1-47-9])\b/, `SHU-224: ${id}'s brief names no replaced card`);
  }
  assert.ok(!contracts["SHU-630"].initial_build_paths.some((path) => /civil-id-http|profile-copy|profile-kit/.test(path)), "SHU-224: SHU-630 leaves the My profile row to SHU-631");
  assert.ok(!contracts["SHU-631"].initial_build_paths.some((path) => /civil-id-review-http|routes\/|wiring\/|login-runtime/.test(path)), "SHU-224: SHU-631 leaves the routes and wiring to SHU-630");
  const acc630 = contracts["SHU-630"].acceptance;
  for (const token of ["REV_QUEUE", "REV_STAFF", "REV_DECIDE", "REV_IMAGES", "REV_SECRECY", "REV_ORIGIN"]) assert.match(acc630, new RegExp(`\\(\\d\\) ${token}: `), `SHU-224: SHU-630 pins ${token}`);
  assert.match(acc630, /REV_QUEUE: a real cookie GET[^\n]*?how long it has waited[^\n]*?the raw updatedAt timestamp is never shown/, "SHU-224: SHU-630 shows time waited, not updatedAt");
  assert.match(acc630, /REV_STAFF: [^\n]*?not scope subtree[^\n]*?outside DEFAULT_OPERATOR_ORG_IDS/, "SHU-224: SHU-630 pins the full staff gate");
  assert.match(acc630, /REV_DECIDE: [^\n]*?missing the front or back photo opens with 200[^\n]*?can be rejected with a reason/, "SHU-224: SHU-630 keeps a person missing a photo decidable");
  assert.match(acc630, /mutants [^\n]*?show the full number in the queue[^\n]*?drop the own-row refusal[^\n]*?drop scope subtree from isStaff[^\n]*?accept a reject without a reason[^\n]*?skip the revision check[^\n]*?skip the confirmation expiry[^\n]*?drop the Origin check/, "SHU-224: SHU-630 names its seven mutants");
  assert.match(contracts["SHU-630"].brief, /createRuntimeLoginFromEnv calls wireProfile[^\n]*builds CandidateDocuments afterwards/, "SHU-224: SHU-630 keeps the production wiring note");
  assert.match(contracts["SHU-630"].brief, /civilIdReview[^\n]*\{ store: CivilIdReviewStore; isStaff\(principalId: string\): Promise<boolean> \}/, "SHU-224: SHU-630 names the field SHU-631 builds against");
  assert.match(contracts["SHU-631"].brief, /\{ store: CivilIdReviewStore; isStaff\(principalId: string\): Promise<boolean> \}/, "SHU-224: SHU-631 builds against the same field");
  const acc631 = contracts["SHU-631"].acceptance;
  assert.match(acc631, /REV_SIDEBAR: [^\n]*?no countPending call made, for a staff context on a non-operator organization, a staff or admin grant that is not scope subtree/, "SHU-224: SHU-631 pins the full sidebar gate");
  assert.match(acc631, /REV_SHOWN: [^\n]*?exactly one stateFor call per HTML render/, "SHU-224: SHU-631 pins one decision read per render");
  assert.match(acc631, /REV_DEGRADE: when stateFor throws, GET \/profile answers 200/, "SHU-224: SHU-631 degrades instead of failing My profile");
  assert.match(acc631, /mutants [^\n]*?non-operator organization[^\n]*?not subtree[^\n]*?twice per My profile render[^\n]*?drop the try\/catch around stateFor/, "SHU-224: SHU-631 names its mutants");
  // SHU-633 re-queues SHU-628, which exhausted its revisions on an inner join
  // from person_profiles; SHU-634 re-queues SHU-629 after it.
  assert.equal(after("SHU-633"), undefined, "SHU-224: SHU-633 (the directory query) waits on nothing");
  assert.deepEqual(after("SHU-634"), ["SHU-633"], "SHU-224: SHU-634 (the People page) waits on the query it renders");
  for (const [from, to] of [["SHU-628", "SHU-633"], ["SHU-629", "SHU-634"]]) {
    const lane = config.card_lanes.find((entry) => entry.id === to);
    assert.equal(lane.authorization_ref, to, `SHU-224: ${to}'s lane authorizes itself`);
    assert.deepEqual(lane.initial_build_paths, [...contracts[from].initial_build_paths], `SHU-224: ${to} keeps ${from}'s paths`);
    assert.deepEqual(lane.revision_paths, [...contracts[from].revision_paths], `SHU-224: ${to} keeps ${from}'s revision paths`);
    assert.match(contracts[to].brief, new RegExp(`^Card ${to}:`), `SHU-224: ${to}'s brief names its own card`);
    const fromBody = contracts[from].acceptance.slice(0, contracts[from].acceptance.lastIndexOf(` ${from} is `));
    assert.ok(contracts[to].acceptance.startsWith(fromBody.replace(/\bSHU-(628|629)\b/g, (id) => ({ "SHU-628": "SHU-633", "SHU-629": "SHU-634" })[id])), `SHU-224: ${to}'s acceptance keeps ${from}'s`);
    assert.match(contracts[to].acceptance, new RegExp(`${to} is ${from}'s contract re-queued under a fresh id [^;]*; ${from} never lands\\.$`), `SHU-224: ${to} says which card it replaces`);
    assert.equal(contracts[to].acceptance.split(" is SHU-").length, 2, `SHU-224: ${to}'s acceptance carries one re-queue sentence`);
    assert.doesNotMatch(contracts[to].brief.replace("Faults the last run of this card (SHU-628)", "").replace("Faults the last run of this card (SHU-618)", ""), /\bSHU-6(0[4678]|1[1-47-9]|2[0-9])\b/, `SHU-224: ${to}'s brief names no replaced card outside its fault note`);
  }
  const brief633 = contracts["SHU-633"].brief;
  assert.match(brief633, /^Card SHU-633: staff can search and filter everyone who has signed in \(every principal, with or without a profile row\)/, "SHU-224: SHU-633 lists everyone");
  assert.match(brief633, /FROM principals p LEFT JOIN person_profiles pp ON pp\.principal_id = p\.id LEFT JOIN legacy_account_links/, "SHU-224: SHU-633 names the SQL shape");
  assert.match(brief633, /Never FROM person_profiles, and never an inner join to person_profiles/, "SHU-224: SHU-633 forbids the inner join");
  assert.match(brief633, /each filter test asserts which seeded people it EXCLUDES/, "SHU-224: SHU-633 requires mixed filter fixtures");
  assert.match(brief633, /principal id tiebreak is exercised/, "SHU-224: SHU-633 exercises the tiebreak");
  assert.match(brief633, /An empty q evaluates no full-text function[^\n]*asserts none arrive/, "SHU-224: SHU-633 keeps an empty q quiet");
  assert.ok(brief633.includes(contracts["SHU-633"].acceptance.slice(0, contracts["SHU-633"].acceptance.lastIndexOf(" SHU-633 is "))), "SHU-224: SHU-633's brief carries its acceptance");
  assert.match(contracts["SHU-633"].acceptance, /DIRDB_EVERYONE: a principal seeded with INSERT INTO principals\(id, display_name\) and no person_profiles row[^\n]*imported true, workStatus null, civilState none and detailsMissing 14 \(every covered requirement except kuwaiti_mother/, "SHU-224: SHU-633 pins a person with no profile row");
  assert.match(brief633, /SQL predicate is pp\.nationality_id IS NOT NULL AND ci\.code IS DISTINCT FROM 'KW'/, "SHU-224: SHU-633 requires the Kuwaiti-mother answer only with a written nationality, as CMP does");
  assert.match(contracts["SHU-633"].acceptance, /no nationality written has detailsMissing 1 \(nationality only, never kuwaiti_mother\)/, "SHU-224: SHU-633 pins a person with no nationality as not missing the Kuwaiti-mother answer");
  assert.match(contracts["SHU-634"].brief, /SHU-635 may add one[\s\S]*SHU-636's civil ID count/, "SHU-224: SHU-634 points at the cards that replaced SHU-622");
  assert.match(contracts["SHU-634"].brief, /SHU-633/, "SHU-224: SHU-634 builds against SHU-633");
  // SHU-635 re-queues SHU-630, whose worker died before any review ran;
  // SHU-636 re-queues SHU-631 after it.
  assert.equal(after("SHU-635"), undefined, "SHU-224: SHU-635 (the staff civil ID pages) waits on nothing");
  assert.deepEqual(after("SHU-636"), ["SHU-635"], "SHU-224: SHU-636 (the sidebar link and My profile row) waits on the pages it builds against");
  for (const [from, to] of [["SHU-630", "SHU-635"], ["SHU-631", "SHU-636"]]) {
    const lane = config.card_lanes.find((entry) => entry.id === to);
    assert.equal(lane.authorization_ref, to, `SHU-224: ${to}'s lane authorizes itself`);
    assert.deepEqual(lane.initial_build_paths, [...contracts[from].initial_build_paths], `SHU-224: ${to} keeps ${from}'s paths`);
    assert.deepEqual(lane.revision_paths, [...contracts[from].revision_paths], `SHU-224: ${to} keeps ${from}'s revision paths`);
    const renamed = (text) => text.replace(/\bSHU-(630|631)\b/g, (id) => ({ "SHU-630": "SHU-635", "SHU-631": "SHU-636" })[id]);
    const fromBody = contracts[from].acceptance.slice(0, contracts[from].acceptance.lastIndexOf(` ${from} is `));
    const toBody = contracts[to].acceptance.slice(0, contracts[to].acceptance.lastIndexOf(` ${to} is `));
    assert.equal(toBody, renamed(fromBody), `SHU-224: ${to}'s acceptance is ${from}'s with only the ids changed`);
    assert.equal(contracts[to].brief, renamed(contracts[from].brief).replace(renamed(contracts[from].acceptance), contracts[to].acceptance), `SHU-224: ${to}'s brief is ${from}'s with only the ids and the re-queue sentence changed`);
    assert.match(contracts[to].acceptance, new RegExp(`${to} is ${from}'s contract re-queued under a fresh id [^;]*; ${from} never lands\\.$`), `SHU-224: ${to} says which card it replaces`);
    assert.equal(contracts[to].acceptance.split(" is SHU-").length, 2, `SHU-224: ${to}'s acceptance carries one re-queue sentence`);
  }
  assert.match(contracts["SHU-636"].brief, /builds against SHU-635|SHU-635 \(apps\/gateway\/src\/civil-id-review-http\.ts/, "SHU-224: SHU-636 builds against SHU-635");
  // SHU-638 re-queues SHU-634, which exhausted its revisions; its wiring test
  // joins its paths for the closed key list only.
  assert.equal(after("SHU-638"), undefined, "SHU-224: SHU-638 (the People page) waits on nothing: SHU-633 has landed");
  {
    const lane = config.card_lanes.find((entry) => entry.id === "SHU-638");
    const expected = [...contracts["SHU-634"].initial_build_paths, "apps/gateway/test/wiring-runtime.test.ts"];
    assert.equal(lane.authorization_ref, "SHU-638", "SHU-224: SHU-638's lane authorizes itself");
    assert.deepEqual(lane.initial_build_paths, expected, "SHU-224: SHU-638 keeps SHU-634's paths and adds the wiring test");
    assert.deepEqual(lane.revision_paths, [...contracts["SHU-634"].revision_paths, "apps/gateway/test/wiring-runtime.test.ts"], "SHU-224: SHU-638 may revise the wiring test too");
    assert.deepEqual([...contracts["SHU-638"].initial_build_paths], expected, "SHU-224: SHU-638's contract matches its lane");
    const brief = contracts["SHU-638"].brief;
    const listed = brief.slice(brief.indexOf("\nYour paths"), brief.indexOf("\n\nOut of scope:")).split("\n").filter((line) => line.startsWith("- ")).map((line) => line.slice(2));
    assert.deepEqual(listed, expected, "SHU-224: SHU-638's brief lists exactly its paths");
    assert.match(brief, /^Card SHU-638:/, "SHU-224: SHU-638's brief names its own card");
    assert.match(brief, /new RegExp\("\+96550000000"\)[^\n]*Never build a regular expression from data/, "SHU-224: SHU-638 names the regex fault");
    assert.match(brief, /404 must be byte-identical to the gateway's own answer for a path that does not exist[^\n]*also when login\.people is not configured/, "SHU-224: SHU-638 closes the existence oracle");
    assert.match(brief, /org-owner and employer personas/, "SHU-224: SHU-638 adds the missing personas");
    assert.match(brief, /renders inside the same document shell renderCompanyDirectory uses/, "SHU-224: SHU-638 uses the Companies shell");
    assert.match(brief, /top-level people key[^\n]*no login\.area\?\.people fallback[^\n]*add "people" to the always list/, "SHU-224: SHU-638 settles the wiring and its test");
    assert.match(brief, /copy each needle from the built dist file/, "SHU-224: SHU-638 names the needle fault");
    assert.match(brief, /kuwaitDate is exported from packages\/profile\/src\/self-edit\.ts/, "SHU-224: SHU-638 corrects where kuwaitDate lives");
    const acc = contracts["SHU-638"].acceptance;
    assert.ok(brief.includes(acc.slice(0, acc.lastIndexOf(" SHU-638 is "))), "SHU-224: SHU-638's brief carries its acceptance");
    assert.match(acc, /except the route-order lines and the wiring-runtime\.test\.ts list the brief allows/, "SHU-224: SHU-638 allows only the wiring list change");
    assert.match(acc, /DIR_FIXES: no test builds a regular expression from a phone number/, "SHU-224: SHU-638 adds the review clause");
    assert.match(acc, /SHU-638 is SHU-634's contract re-queued under a fresh id [^;]*; SHU-634 never lands\.$/, "SHU-224: SHU-638 says which card it replaces");
    assert.equal(acc.split(" is SHU-").length, 2, "SHU-224: SHU-638's acceptance carries one re-queue sentence");
  }
  // SHU-640 re-queues SHU-635, which exhausted its revisions on test faults;
  // SHU-641 re-queues SHU-636 after it.
  assert.equal(after("SHU-640"), undefined, "SHU-224: SHU-640 (the staff civil ID pages) waits on nothing");
  assert.deepEqual(after("SHU-641"), ["SHU-640"], "SHU-224: SHU-641 (the sidebar link and My profile row) waits on the pages it builds against");
  for (const [from, to] of [["SHU-635", "SHU-640"], ["SHU-636", "SHU-641"]]) {
    const lane = config.card_lanes.find((entry) => entry.id === to);
    assert.equal(lane.authorization_ref, to, `SHU-224: ${to}'s lane authorizes itself`);
    const added = to === "SHU-640" ? ["apps/gateway/test/wiring-runtime.test.ts"] : [];
    assert.deepEqual(lane.initial_build_paths, [...contracts[from].initial_build_paths, ...added], `SHU-224: ${to} keeps ${from}'s paths${added.length ? " and adds the wiring test" : ""}`);
    assert.deepEqual(lane.revision_paths, [...contracts[from].revision_paths, ...added], `SHU-224: ${to} keeps ${from}'s revision paths${added.length ? " and adds the wiring test" : ""}`);
    assert.deepEqual([...contracts[to].initial_build_paths], lane.initial_build_paths, `SHU-224: ${to}'s contract matches its lane`);
    assert.deepEqual([...contracts[to].revision_paths], lane.revision_paths, `SHU-224: ${to}'s contract revision paths match its lane`);
    assert.match(contracts[to].brief, new RegExp(`^Card ${to}:`), `SHU-224: ${to}'s brief names its own card`);
    assert.ok(contracts[to].brief.includes(contracts[to].acceptance), `SHU-224: ${to}'s brief carries its acceptance`);
    const renamed = (text) => text.replace(/\bSHU-(635|636)\b/g, (id) => ({ "SHU-635": "SHU-640", "SHU-636": "SHU-641" })[id]);
    const fromBody = contracts[from].acceptance.slice(0, contracts[from].acceptance.lastIndexOf(` ${from} is `));
    assert.ok(contracts[to].acceptance.startsWith(renamed(fromBody)), `SHU-224: ${to}'s acceptance keeps ${from}'s`);
    assert.match(contracts[to].acceptance, new RegExp(`${to} is ${from}'s contract re-queued under a fresh id [^;]*; ${from} never lands\\.$`), `SHU-224: ${to} says which card it replaces`);
    assert.equal(contracts[to].acceptance.split(" is SHU-").length, 2, `SHU-224: ${to}'s acceptance carries one re-queue sentence`);
  }
  {
    const brief = contracts["SHU-640"].brief;
    assert.match(brief, /Queue fixture order\.[^\n]*Age the filler rows instead/, "SHU-224: SHU-640 names the queue fixture fault");
    assert.match(brief, /Own-row probe\.[^\n]*person-10 to person-19/, "SHU-224: SHU-640 names the own-row probe fault");
    assert.match(brief, /Image links\.[^\n]*one query key t[^\n]*decode the claim/, "SHU-224: SHU-640 names the image link shape");
    assert.match(brief, /the assertion a mutant is named after must be the first one that fails[^\n]*error field/, "SHU-224: SHU-640 names the mutant kill rule");
    assert.match(brief, /REV_STAFF split in two matrices[^\n]*the authorization matrix on all five routes[^\n]*the person matrix on the four person routes only[^\n]*GET \/workspace\/civil-ids answers the queue/, "SHU-224: SHU-640 splits the staff matrix so the queue never needs a person");
    assert.match(brief, /a reason of 301 characters refused/, "SHU-224: SHU-640 lists the missing decision cases");
    assert.match(brief, /same store and port call count for 0, 1 and 60 waiting people/, "SHU-224: SHU-640 requires the cost test");
    assert.match(brief, /login\.civilIdReview exists only where StaffDocuments exists too[^\n]*never 500/, "SHU-224: SHU-640 closes the wiring gap");
    assert.match(contracts["SHU-640"].acceptance, /REV_FIXES: /, "SHU-224: SHU-640 adds the review clause");
    assert.match(brief, /Wiring test\.[^\n]*PREP_WIRING_SHAPE[^\n]*add it to the list or lists the test's environment produces it in[^\n]*Keep every key already there[^\n]*Change no other line of that test\./, "SHU-224: SHU-640 may change the wiring test only for its new login key");
    assert.match(brief, /\n- apps\/gateway\/test\/routes-order\.test\.ts\n- apps\/gateway\/test\/wiring-runtime\.test\.ts\n\nOut of scope/, "SHU-224: SHU-640's brief lists the wiring test in its paths");
    assert.match(contracts["SHU-640"].acceptance, /wiring-runtime\.test\.ts changes only by adding the new login key to its lists/, "SHU-224: SHU-640's acceptance bounds the wiring test change");
  }
  // SHU-643 re-queues SHU-640 to start from its last head; SHU-644 re-queues
  // SHU-641 after it.
  assert.equal(after("SHU-643"), undefined, "SHU-224: SHU-643 (the staff civil ID pages) waits on nothing");
  assert.deepEqual(after("SHU-644"), ["SHU-643"], "SHU-224: SHU-644 (the sidebar link and My profile row) waits on the pages it builds against");
  for (const [from, to] of [["SHU-640", "SHU-643"], ["SHU-641", "SHU-644"]]) {
    const lane = config.card_lanes.find((entry) => entry.id === to);
    assert.equal(lane.authorization_ref, to, `SHU-224: ${to}'s lane authorizes itself`);
    assert.deepEqual(lane.initial_build_paths, [...contracts[from].initial_build_paths], `SHU-224: ${to} keeps ${from}'s paths`);
    assert.deepEqual(lane.revision_paths, [...contracts[from].revision_paths], `SHU-224: ${to} keeps ${from}'s revision paths`);
    assert.deepEqual([...contracts[to].initial_build_paths], lane.initial_build_paths, `SHU-224: ${to}'s contract matches its lane`);
    assert.match(contracts[to].brief, new RegExp(`^Card ${to}:`), `SHU-224: ${to}'s brief names its own card`);
    assert.ok(contracts[to].brief.includes(contracts[to].acceptance), `SHU-224: ${to}'s brief carries its acceptance`);
    const renamed = (text) => text.replace(/\bSHU-(640|641)\b/g, (id) => ({ "SHU-640": "SHU-643", "SHU-641": "SHU-644" })[id]);
    const fromBody = contracts[from].acceptance.slice(0, contracts[from].acceptance.lastIndexOf(` ${from} is `));
    assert.ok(contracts[to].acceptance.startsWith(renamed(fromBody)), `SHU-224: ${to}'s acceptance keeps ${from}'s`);
    assert.match(contracts[to].acceptance, new RegExp(`${to} is ${from}'s contract re-queued under a fresh id [^;]*; ${from} never lands\\.$`), `SHU-224: ${to} says which card it replaces`);
    assert.equal(contracts[to].acceptance.split(" is SHU-").length, 2, `SHU-224: ${to}'s acceptance carries one re-queue sentence`);
  }
  {
    const brief = contracts["SHU-643"].brief;
    assert.match(brief, /Start from the last run's head\.[^\n]*ae25c6a on coordinator\/SHU-640[^\n]*git apply --3way/, "SHU-224: SHU-643 starts from the last head");
    assert.match(brief, /One StaffDocuments per server\.[^\n]*expose that same instance as login\.civilIdReview\.staffDocuments[^\n]*No request builds a StaffDocuments/, "SHU-224: SHU-643 names the cost test fault");
    assert.match(brief, /The person matrix on all four person routes\.[^\n]*GET \/workspace\/civil-ids\/<a person not waiting>/, "SHU-224: SHU-643 names the untested person case");
    for (const kept of [/Wall clock\.[^\n]*options\.now/, /The evidence digest\./, /writeHtml and securityHeaders/, /never passing a LifecycleError status/, /The isStaff mutant drops scope subtree from the shipped check/]) assert.match(brief, kept, `SHU-224: SHU-643 keeps an earlier fix: ${kept}`);
    assert.ok(brief.indexOf("Start from the last run's head") > brief.indexOf("Faults the last run of this card (SHU-635)"), "SHU-224: SHU-643 keeps the SHU-635 faults before its own");
    assert.match(contracts["SHU-643"].acceptance, /REV_FIXES: [\s\S]*REV_FIXES2: one StaffDocuments per server/, "SHU-224: SHU-643 adds its review clause after SHU-640's");
  }
  assert.equal(contracts["SHU-644"].brief, contracts["SHU-641"].brief.replace(/\bSHU-(640|641)\b/g, (id) => ({ "SHU-640": "SHU-643", "SHU-641": "SHU-644" })[id]).replace(contracts["SHU-641"].acceptance.replace(/\bSHU-(640|641)\b/g, (id) => ({ "SHU-640": "SHU-643", "SHU-641": "SHU-644" })[id]), contracts["SHU-644"].acceptance), "SHU-224: SHU-644's brief is SHU-641's with only the ids and the re-queue sentence changed");
  // SHU-646 re-queues SHU-643 with its seed head shipped as a patch file on
  // main; SHU-647 re-queues SHU-644 after it.
  assert.equal(after("SHU-646"), undefined, "SHU-224: SHU-646 (the staff civil ID pages) waits on nothing");
  assert.deepEqual(after("SHU-647"), ["SHU-646"], "SHU-224: SHU-647 (the sidebar link and My profile row) waits on the pages it builds against");
  for (const [from, to] of [["SHU-643", "SHU-646"], ["SHU-644", "SHU-647"]]) {
    const lane = config.card_lanes.find((entry) => entry.id === to);
    assert.equal(lane.authorization_ref, to, `SHU-224: ${to}'s lane authorizes itself`);
    assert.deepEqual(lane.initial_build_paths, [...contracts[from].initial_build_paths], `SHU-224: ${to} keeps ${from}'s paths`);
    assert.deepEqual(lane.revision_paths, [...contracts[from].revision_paths], `SHU-224: ${to} keeps ${from}'s revision paths`);
    assert.match(contracts[to].brief, new RegExp(`^Card ${to}:`), `SHU-224: ${to}'s brief names its own card`);
    assert.ok(contracts[to].brief.includes(contracts[to].acceptance), `SHU-224: ${to}'s brief carries its acceptance`);
    const renamed = (text) => text.replace(/\bSHU-(643|644)\b/g, (id) => ({ "SHU-643": "SHU-646", "SHU-644": "SHU-647" })[id]);
    const fromBody = contracts[from].acceptance.slice(0, contracts[from].acceptance.lastIndexOf(` ${from} is `));
    assert.equal(contracts[to].acceptance.slice(0, contracts[to].acceptance.lastIndexOf(` ${to} is `)), renamed(fromBody), `SHU-224: ${to}'s acceptance is ${from}'s`);
    assert.match(contracts[to].acceptance, new RegExp(`${to} is ${from}'s contract re-queued under a fresh id [^;]*; ${from} never lands\\.$`), `SHU-224: ${to} says which card it replaces`);
  }
  {
    const brief = contracts["SHU-646"].brief;
    const seed = ".github/coordinator/test/fixtures/card-seeds/SHU-640-ae25c6a.patch";
    assert.doesNotMatch(brief, /git fetch|origin coordinator/, "SHU-224: SHU-646 asks for no fetch: a box run has no network");
    assert.ok(brief.includes(`Begin with git apply ${seed} from the repository root`), "SHU-224: SHU-646 applies the seed patch shipped on main");
    assert.ok(fs.existsSync(new URL(`../../../${seed}`, import.meta.url)), "SHU-224: SHU-646's seed patch is committed");
    const patch = fs.readFileSync(new URL(`../../../${seed}`, import.meta.url), "utf8");
    const touched = [...patch.matchAll(/^diff --git a\/(\S+) b\//gm)].map((match) => match[1]);
    assert.ok(touched.length > 0 && touched.every((file) => contracts["SHU-646"].initial_build_paths.includes(file)), "SHU-224: SHU-646's seed patch touches only its paths");
    const outside = (text) => text.slice(0, text.indexOf("Start from the last run's head")) + text.slice(text.indexOf("\n\nFaults the last run of this card (SHU-640)"));
    assert.equal(outside(brief), outside(contracts["SHU-643"].brief.replace(/\bSHU-(643|644)\b/g, (id) => ({ "SHU-643": "SHU-646", "SHU-644": "SHU-647" })[id]).replace(contracts["SHU-643"].acceptance.replace(/\bSHU-(643|644)\b/g, (id) => ({ "SHU-643": "SHU-646", "SHU-644": "SHU-647" })[id]), contracts["SHU-646"].acceptance)), "SHU-224: SHU-646 changes only the start paragraph, the ids and the re-queue sentence");
  }
  // The company pages: SHU-665 waits on nothing; SHU-667 and SHU-668 wait on it
  // and share no path with each other, so they run side by side.
  assert.equal(after("SHU-665"), undefined, "SHU-224: SHU-665 (the company overview page) waits on nothing");
  assert.deepEqual(after("SHU-667"), ["SHU-665"], "SHU-224: SHU-667 (owner edit) fills the placeholder SHU-665 leaves");
  assert.deepEqual(after("SHU-668"), ["SHU-665"], "SHU-224: SHU-668 (store list) fills the placeholder SHU-665 leaves");
  for (const id of ["SHU-665", "SHU-667", "SHU-668"]) {
    const lane = config.card_lanes.find((entry) => entry.id === id);
    assert.equal(lane.authorization_ref, id, `SHU-224: ${id}'s lane authorizes itself`);
    assert.deepEqual(lane.initial_build_paths, [...contracts[id].initial_build_paths], `SHU-224: ${id}'s lane matches its contract`);
    assert.deepEqual(lane.revision_paths, [...contracts[id].revision_paths], `SHU-224: ${id}'s revision paths match its contract`);
    assert.equal(contracts[id].workspace_mode, "repo", `SHU-224: ${id} builds in the whole tree`);
  }
  assert.ok(!contracts["SHU-667"].initial_build_paths.some((path) => contracts["SHU-668"].initial_build_paths.includes(path)), "SHU-224: SHU-667 and SHU-668 share no path");
  // SHU-675 and SHU-676 re-queue SHU-667 and SHU-668 with nothing to wait on
  // (SHU-665 is on main); SHU-675 raises the form cap so a full 2000-character
  // Arabic description fits, and tests that boundary through the gateway.
  const recut = (text) => text.replace(/\bSHU-(667|668)\b/g, (id) => ({ "SHU-667": "SHU-675", "SHU-668": "SHU-676" })[id]);
  for (const [from, to] of [["SHU-667", "SHU-675"], ["SHU-668", "SHU-676"]]) {
    const lane = config.card_lanes.find((entry) => entry.id === to);
    assert.equal(lane.after, undefined, `SHU-224: ${to} waits on nothing`);
    assert.equal(lane.authorization_ref, to, `SHU-224: ${to}'s lane authorizes itself`);
    assert.deepEqual(lane.initial_build_paths, [...contracts[to].initial_build_paths], `SHU-224: ${to}'s lane matches its contract`);
    assert.deepEqual(lane.revision_paths, [...contracts[to].revision_paths], `SHU-224: ${to}'s revision paths match its contract`);
    assert.deepEqual(contracts[to].initial_build_paths, contracts[from].initial_build_paths, `SHU-224: ${to} builds the same paths as ${from}`);
    assert.equal(contracts[to].workspace_mode, "repo", `SHU-224: ${to} builds in the whole tree`);
    assert.match(contracts[to].brief, new RegExp(`^Card ${to}:`), `SHU-224: ${to}'s brief names its own card`);
    assert.match(contracts[to].acceptance, new RegExp(`${to} is ${from}'s contract re-queued under a fresh id [^;]*; ${from} never lands\\.$`), `SHU-224: ${to} says it re-queues ${from}`);
    assert.doesNotMatch(contracts[to].brief, /SHU-665, which lands first/, `SHU-224: ${to} does not wait for SHU-665`);
  }
  assert.equal(contracts["SHU-676"].acceptance.replace(/ SHU-676 is SHU-668's contract[^]*$/, ""), recut(contracts["SHU-668"].acceptance), "SHU-224: SHU-676 is SHU-668's acceptance unchanged");
  assert.doesNotMatch(contracts["SHU-675"].acceptance, /4096 bytes/, "SHU-224: SHU-675 drops the 4096-byte form cap");
  assert.match(contracts["SHU-675"].acceptance, /a body over 32768 bytes are each 400/, "SHU-224: SHU-675 caps the form at 32768 bytes");
  assert.match(contracts["SHU-675"].acceptance, /a description_ar of exactly 2000 Arabic characters previews with 200, confirms with 303 and reads back unchanged through the real gateway, while 2001 Arabic characters is 400 invalid_value/, "SHU-224: SHU-675 tests the localized boundary through the gateway");
  assert.ok(!contracts["SHU-675"].initial_build_paths.some((path) => contracts["SHU-676"].initial_build_paths.includes(path)), "SHU-224: SHU-675 and SHU-676 share no path");
  // SHU-685 (company notes, O-06) and SHU-686 (reference data, A-07) are new
  // cards over services already wired; neither waits, and they share no path.
  for (const [id, token] of [["SHU-685", "NOTES_"], ["SHU-686", "REF_"]]) {
    const lane = config.card_lanes.find((entry) => entry.id === id);
    assert.equal(lane.after, undefined, `SHU-224: ${id} waits on nothing`);
    assert.equal(lane.authorization_ref, id, `SHU-224: ${id}'s lane authorizes itself`);
    assert.deepEqual(lane.initial_build_paths, [...contracts[id].initial_build_paths], `SHU-224: ${id}'s lane matches its contract`);
    assert.deepEqual(lane.revision_paths, [...contracts[id].revision_paths], `SHU-224: ${id}'s revision paths match its contract`);
    assert.equal(contracts[id].workspace_mode, "repo", `SHU-224: ${id} builds in the whole tree`);
    assert.match(contracts[id].brief, new RegExp(`^Card ${id}:`), `SHU-224: ${id}'s brief names its own card`);
    assert.ok(contracts[id].brief.endsWith(contracts[id].acceptance), `SHU-224: ${id}'s brief ends with its acceptance`);
    assert.match(contracts[id].acceptance, new RegExp(`\\(1\\) ${token}`), `SHU-224: ${id}'s acceptance names its tests`);
    assert.doesNotMatch(contracts[id].brief, /git fetch|origin coordinator/, `SHU-224: ${id} never asks for the network`);
  }
  assert.ok(!contracts["SHU-685"].initial_build_paths.some((path) => contracts["SHU-686"].initial_build_paths.includes(path)), "SHU-224: SHU-685 and SHU-686 share no path");
  assert.ok(!contracts["SHU-685"].initial_build_paths.some((path) => path.startsWith("apps/gateway/src/routes/") || path.endsWith("routes-order.test.ts")), "SHU-224: SHU-685 adds no route");
  // SHU-698 (invitation detail, C-08) and SHU-699 (interview detail, C-09) each
  // add one read path to an existing recruit route; neither waits, neither adds
  // a route, and they share no path.
  for (const [id, token] of [["SHU-698", "INVDET_"], ["SHU-699", "INTDET_"]]) {
    const lane = config.card_lanes.find((entry) => entry.id === id);
    assert.equal(lane.after, undefined, `SHU-224: ${id} waits on nothing`);
    assert.equal(lane.authorization_ref, id, `SHU-224: ${id}'s lane authorizes itself`);
    assert.deepEqual(lane.initial_build_paths, [...contracts[id].initial_build_paths], `SHU-224: ${id}'s lane matches its contract`);
    assert.deepEqual(lane.revision_paths, [...contracts[id].revision_paths], `SHU-224: ${id}'s revision paths match its contract`);
    assert.equal(contracts[id].workspace_mode, "repo", `SHU-224: ${id} builds in the whole tree`);
    assert.match(contracts[id].brief, new RegExp(`^Card ${id}:`), `SHU-224: ${id}'s brief names its own card`);
    assert.ok(contracts[id].brief.endsWith(contracts[id].acceptance), `SHU-224: ${id}'s brief ends with its acceptance`);
    assert.match(contracts[id].acceptance, new RegExp(`\\(1\\) ${token}`), `SHU-224: ${id}'s acceptance names its tests`);
    assert.doesNotMatch(contracts[id].brief, /git fetch|origin coordinator/, `SHU-224: ${id} never asks for the network`);
    assert.ok(!contracts[id].initial_build_paths.some((path) => path.startsWith("apps/gateway/src/routes/") || path.endsWith("routes-order.test.ts")), `SHU-224: ${id} adds no route`);
  }
  assert.ok(!contracts["SHU-698"].initial_build_paths.some((path) => contracts["SHU-699"].initial_build_paths.includes(path)), "SHU-224: SHU-698 and SHU-699 share no path");
  // SHU-734 re-queues SHU-699 under a fresh id after its landing stopped the
  // queue; SHU-735 (certificate detail, C-16) adds one read path to the
  // existing certificates handler. Neither waits, neither adds a route, and
  // they share no path.
  for (const [id, token] of [["SHU-734", "INTDET_"], ["SHU-735", "CERTDET_"]]) {
    const lane = config.card_lanes.find((entry) => entry.id === id);
    assert.equal(lane.after, undefined, `SHU-224: ${id} waits on nothing`);
    assert.equal(lane.authorization_ref, id, `SHU-224: ${id}'s lane authorizes itself`);
    assert.deepEqual(lane.initial_build_paths, [...contracts[id].initial_build_paths], `SHU-224: ${id}'s lane matches its contract`);
    assert.deepEqual(lane.revision_paths, [...contracts[id].revision_paths], `SHU-224: ${id}'s revision paths match its contract`);
    assert.equal(contracts[id].workspace_mode, "repo", `SHU-224: ${id} builds in the whole tree`);
    assert.match(contracts[id].brief, new RegExp(`^Card ${id}:`), `SHU-224: ${id}'s brief names its own card`);
    assert.ok(contracts[id].brief.endsWith(contracts[id].acceptance), `SHU-224: ${id}'s brief ends with its acceptance`);
    assert.match(contracts[id].acceptance, new RegExp(`\\(1\\) ${token}`), `SHU-224: ${id}'s acceptance names its tests`);
    assert.doesNotMatch(contracts[id].brief, /git fetch|origin coordinator/, `SHU-224: ${id} never asks for the network`);
    assert.ok(!contracts[id].initial_build_paths.some((path) => path.startsWith("apps/gateway/src/routes/") || path.endsWith("routes-order.test.ts")), `SHU-224: ${id} adds no route`);
  }
  assert.deepEqual(contracts["SHU-734"].initial_build_paths, contracts["SHU-699"].initial_build_paths, "SHU-224: SHU-734 builds the same paths as SHU-699");
  assert.match(contracts["SHU-734"].acceptance, /SHU-734 is SHU-699's contract re-queued under a fresh id [^;]*; SHU-699 never lands\.$/, "SHU-224: SHU-734 says it re-queues SHU-699");
  assert.equal(contracts["SHU-734"].acceptance.replace(/ SHU-734 is SHU-699's contract[^]*$/, ""), contracts["SHU-699"].acceptance.replace(/\bSHU-699\b/g, "SHU-734"), "SHU-224: SHU-734 is SHU-699's acceptance unchanged");
  assert.doesNotMatch(contracts["SHU-734"].brief.replace(/ SHU-734 is SHU-699's contract[^]*$/, ""), /\bSHU-69[89]\b/, "SHU-224: SHU-734's brief names neither the stopped nor the landed card");
  assert.ok(!contracts["SHU-734"].initial_build_paths.some((path) => contracts["SHU-735"].initial_build_paths.includes(path)), "SHU-224: SHU-734 and SHU-735 share no path");
  // SHU-739 (store detail, O-05 detail half) and SHU-740 (reference data
  // entry, A-07) each add one read path to an existing lane 1 page handler.
  // Neither waits, neither adds a route, and they share no path with each
  // other or with SHU-734 and SHU-735.
  for (const [id, token, file] of [["SHU-739", "STOREDET_", "apps/gateway/src/organizations/stores-page.ts"], ["SHU-740", "REFENTRY_", "apps/gateway/src/reference-data-page.ts"]]) {
    const lane = config.card_lanes.find((entry) => entry.id === id);
    assert.equal(lane.after, undefined, `SHU-224: ${id} waits on nothing`);
    assert.equal(lane.authorization_ref, id, `SHU-224: ${id}'s lane authorizes itself`);
    assert.deepEqual(lane.initial_build_paths, [...contracts[id].initial_build_paths], `SHU-224: ${id}'s lane matches its contract`);
    assert.deepEqual(lane.revision_paths, [...contracts[id].revision_paths], `SHU-224: ${id}'s revision paths match its contract`);
    assert.equal(contracts[id].workspace_mode, "repo", `SHU-224: ${id} builds in the whole tree`);
    assert.equal(contracts[id].initial_build_paths[0], file, `SHU-224: ${id} edits one product file`);
    assert.equal(contracts[id].initial_build_paths.filter((path) => path.startsWith("apps/gateway/src/")).length, 1, `SHU-224: ${id} edits only one source file`);
    assert.match(contracts[id].brief, new RegExp(`^Card ${id}:`), `SHU-224: ${id}'s brief names its own card`);
    assert.ok(contracts[id].brief.endsWith(contracts[id].acceptance), `SHU-224: ${id}'s brief ends with its acceptance`);
    assert.match(contracts[id].acceptance, new RegExp(`\\(1\\) ${token}`), `SHU-224: ${id}'s acceptance names its tests`);
    assert.doesNotMatch(contracts[id].brief, /git fetch|origin coordinator/, `SHU-224: ${id} never asks for the network`);
    assert.ok(!contracts[id].initial_build_paths.some((path) => path.startsWith("apps/gateway/src/routes/") || path.startsWith("apps/gateway/src/wiring/") || path.startsWith("packages/") || path.endsWith("routes-order.test.ts")), `SHU-224: ${id} adds no route, wiring or package change`);
    for (const other of ["SHU-734", "SHU-735"]) assert.ok(!contracts[id].initial_build_paths.some((path) => contracts[other].initial_build_paths.includes(path)), `SHU-224: ${id} and ${other} share no path`);
  }
  assert.ok(!contracts["SHU-739"].initial_build_paths.some((path) => contracts["SHU-740"].initial_build_paths.includes(path)), "SHU-224: SHU-739 and SHU-740 share no path");
  // SHU-754 and SHU-755 re-queue SHU-735 and SHU-740 under fresh ids with
  // their contracts unchanged apart from the ids, the sibling sentence and the
  // re-queue sentence: each old branch holds a build commit main lacks, so the
  // box refuses to move it (CARD_RUN_BRANCH_NOT_AT_TARGET). SHU-748 (company
  // note page, O-06) and SHU-749 (company contracts page, O-12) each add one
  // read path to an existing handler. Nothing waits, nothing adds a route, and
  // no two queued cards share a path.
  for (const [from, to, siblingOld, siblingNew] of [["SHU-735", "SHU-754", "(SHU-734)", "(SHU-755)"], ["SHU-740", "SHU-755", "(SHU-739)", "(SHU-754)"]]) {
    const lane = config.card_lanes.find((entry) => entry.id === to);
    assert.equal(lane.after, undefined, `SHU-224: ${to} waits on nothing`);
    assert.equal(lane.authorization_ref, to, `SHU-224: ${to}'s lane authorizes itself`);
    assert.deepEqual(lane.initial_build_paths, [...contracts[from].initial_build_paths], `SHU-224: ${to} keeps ${from}'s paths`);
    assert.deepEqual([...contracts[to].initial_build_paths], [...contracts[from].initial_build_paths], `SHU-224: ${to}'s contract keeps ${from}'s paths`);
    assert.deepEqual([...contracts[to].revision_paths], [...contracts[from].revision_paths], `SHU-224: ${to}'s contract keeps ${from}'s revision paths`);
    assert.ok(contracts[to].acceptance.startsWith(contracts[from].acceptance.replace(new RegExp(`\\b${from}\\b`, "g"), to)), `SHU-224: ${to}'s acceptance is ${from}'s with the id changed`);
    assert.match(contracts[to].acceptance, new RegExp(`${to} is ${from}'s contract re-queued under a fresh id .*; ${from} never lands\\.$`), `SHU-224: ${to} says it re-queues ${from}`);
    assert.match(contracts[to].brief, new RegExp(`^Card ${to}:`), `SHU-224: ${to}'s brief names its own card`);
    assert.ok(contracts[to].brief.endsWith(contracts[to].acceptance), `SHU-224: ${to}'s brief ends with its acceptance`);
    assert.ok(contracts[to].brief.includes(siblingNew) && !contracts[to].brief.includes(siblingOld), `SHU-224: ${to}'s sibling sentence names the card beside it`);
    assert.doesNotMatch(contracts[to].brief.replace(contracts[to].acceptance, ""), new RegExp(`\\b${from}\\b`), `SHU-224: ${to}'s brief names ${from} only in its re-queue sentence`);
  }
  for (const [id, token, file] of [["SHU-748", "NOTEDET_", "apps/gateway/src/organizations/notes-page.ts"], ["SHU-749", "ORGCON_", "apps/gateway/src/pay-contracts-http.ts"]]) {
    const lane = config.card_lanes.find((entry) => entry.id === id);
    assert.equal(lane.after, undefined, `SHU-224: ${id} waits on nothing`);
    assert.equal(lane.authorization_ref, id, `SHU-224: ${id}'s lane authorizes itself`);
    assert.deepEqual(lane.initial_build_paths, [...contracts[id].initial_build_paths], `SHU-224: ${id}'s lane matches its contract`);
    assert.deepEqual(lane.revision_paths, [...contracts[id].revision_paths], `SHU-224: ${id}'s revision paths match its contract`);
    assert.equal(contracts[id].workspace_mode, "repo", `SHU-224: ${id} builds in the whole tree`);
    assert.equal(contracts[id].initial_build_paths[0], file, `SHU-224: ${id} edits one product file`);
    assert.equal(contracts[id].initial_build_paths.filter((path) => path.startsWith("apps/gateway/src/")).length, 1, `SHU-224: ${id} edits only one source file`);
    assert.match(contracts[id].brief, new RegExp(`^Card ${id}:`), `SHU-224: ${id}'s brief names its own card`);
    assert.ok(contracts[id].brief.endsWith(contracts[id].acceptance), `SHU-224: ${id}'s brief ends with its acceptance`);
    assert.match(contracts[id].acceptance, new RegExp(`\\(1\\) ${token}`), `SHU-224: ${id}'s acceptance names its tests`);
    assert.doesNotMatch(contracts[id].brief, /git fetch|origin coordinator/, `SHU-224: ${id} never asks for the network`);
    assert.ok(!contracts[id].initial_build_paths.some((path) => path.startsWith("apps/gateway/src/routes/") || path.startsWith("apps/gateway/src/wiring/") || path.startsWith("packages/") || path.endsWith("routes-order.test.ts")), `SHU-224: ${id} adds no route, wiring or package change`);
  }
  const queued = config.dispatch_scope.issue_ids;
  // A re-cut shares its stopped predecessor's path by design: the stopped
  // claim is carried over and passed over, never dispatched again.
  const recutOf = { "SHU-901": "SHU-887" };
  for (const [i, id] of queued.entries()) for (const other of queued.slice(i + 1)) if (recutOf[other] !== id) assert.ok(!contracts[id].initial_build_paths.some((path) => contracts[other].initial_build_paths.includes(path)), `SHU-224: ${id} and ${other} share no path`);
  // SHU-771 (pay contracts package README) is appended after the installed
  // queue, so an install that carries landing recovery keeps a fresh card; it
  // writes one document and nothing else.
  const lane771 = config.card_lanes.find((entry) => entry.id === "SHU-771");
  assert.equal(lane771.after, undefined, "SHU-224: SHU-771 waits on nothing");
  assert.equal(lane771.authorization_ref, "SHU-771", "SHU-224: SHU-771's lane authorizes itself");
  assert.deepEqual(lane771.initial_build_paths, ["packages/pay-contracts/README.md"], "SHU-224: SHU-771 writes only the README");
  assert.deepEqual(lane771.revision_paths, ["packages/pay-contracts/README.md"]);
  assert.deepEqual([...contracts["SHU-771"].initial_build_paths], lane771.initial_build_paths, "SHU-224: SHU-771's lane matches its contract");
  assert.deepEqual([...contracts["SHU-771"].revision_paths], lane771.revision_paths);
  assert.equal(contracts["SHU-771"].workspace_mode, "repo");
  assert.match(contracts["SHU-771"].brief, /^Card SHU-771:/, "SHU-224: SHU-771's brief names its own card");
  assert.ok(contracts["SHU-771"].brief.endsWith(contracts["SHU-771"].acceptance), "SHU-224: SHU-771's brief ends with its acceptance");
  assert.doesNotMatch(contracts["SHU-771"].brief, /git fetch|origin coordinator/, "SHU-224: SHU-771 never asks for the network");
  assert.ok(!queued.includes("SHU-771"), "SHU-224: SHU-771 has landed and is out of the scope");
  // SHU-784, SHU-785 and SHU-786 re-queue SHU-748, SHU-749 and SHU-755 under
  // fresh ids: each passed review but stopped at landing with its one landing
  // recovery spent, and Linear assigned each card when its pull request
  // opened, so a code install's plan check refuses it (CARD_RUN_CARD_OWNED).
  // Each contract is the old one with its id changed, its sibling sentence
  // naming the two cards beside it, and a re-queue sentence; SHU-784 also
  // repairs NOTEDET_PASSTHROUGH's browser /notes/receipts check.
  for (const [from, to, siblingOld, siblingNew] of [["SHU-748", "SHU-784", "(SHU-749)", "(SHU-785)"], ["SHU-749", "SHU-785", "(SHU-748)", "(SHU-784)"], ["SHU-755", "SHU-786", "(SHU-754)", "(SHU-784)"]]) {
    const lane = config.card_lanes.find((entry) => entry.id === to);
    assert.equal(lane.after, undefined, `SHU-224: ${to} waits on nothing`);
    assert.equal(lane.authorization_ref, to, `SHU-224: ${to}'s lane authorizes itself`);
    assert.deepEqual(lane.initial_build_paths, [...contracts[from].initial_build_paths], `SHU-224: ${to} keeps ${from}'s paths`);
    assert.deepEqual(lane.revision_paths, [...contracts[from].revision_paths], `SHU-224: ${to} keeps ${from}'s revision paths`);
    assert.deepEqual([...contracts[to].initial_build_paths], [...contracts[from].initial_build_paths], `SHU-224: ${to}'s contract keeps ${from}'s paths`);
    assert.deepEqual([...contracts[to].revision_paths], [...contracts[from].revision_paths], `SHU-224: ${to}'s contract keeps ${from}'s revision paths`);
    assert.equal(contracts[to].workspace_mode, contracts[from].workspace_mode, `SHU-224: ${to} keeps ${from}'s workspace`);
    assert.match(lane.note, new RegExp(`Re-queues ${from}, .*; ${from} never lands\\.`), `SHU-224: ${to}'s lane says it re-queues ${from}`);
    assert.match(contracts[to].acceptance, new RegExp(` ${to} is ${from}'s contract re-queued under a fresh id .*; ${from} never lands\\.$`), `SHU-224: ${to} says it re-queues ${from}`);
    assert.match(contracts[to].brief, new RegExp(`^Card ${to}:`), `SHU-224: ${to}'s brief names its own card`);
    assert.ok(contracts[to].brief.endsWith(contracts[to].acceptance), `SHU-224: ${to}'s brief ends with its acceptance`);
    assert.ok(contracts[to].brief.includes(siblingNew) && !contracts[to].brief.includes(siblingOld), `SHU-224: ${to}'s sibling sentence names the cards beside it`);
    assert.doesNotMatch(contracts[to].brief.replace(contracts[to].acceptance, ""), new RegExp(`\\b(${from}|SHU-740|SHU-754)\\b`), `SHU-224: ${to}'s brief names ${from} only in its re-queue sentence`);
    assert.doesNotMatch(contracts[to].brief, /git fetch|origin coordinator/, `SHU-224: ${to} never asks for the network`);
  }
  for (const [from, to] of [["SHU-749", "SHU-785"], ["SHU-755", "SHU-786"]]) {
    const strip = (text, id) => text.replace(/ SHU-\d+ is SHU-\d+'s contract re-queued under a fresh id [^;]*; SHU-\d+ never lands\./g, "").replace(new RegExp(`\\b${id}\\b`, "g"), "ID");
    assert.equal(strip(contracts[to].acceptance, to), strip(contracts[from].acceptance, from), `SHU-224: ${to}'s acceptance is ${from}'s with the id changed`);
  }
  const notedet = contracts["SHU-784"].acceptance;
  const receiptsRule = ["a single path segment other than preview and confirm that is not a decimal note id", "a single path segment other than preview, confirm and receipts that is not a decimal note id"];
  assert.ok(notedet.startsWith(contracts["SHU-748"].acceptance.replace(/\bSHU-748\b/g, "SHU-784").replace(...receiptsRule).split("apps/gateway/test/organization-notes-page.test.ts passes unchanged; (5)")[0]), "SHU-224: SHU-784 keeps SHU-748's acceptance up to its repair, with receipts left to the shared fallback");
  assert.ok(notedet.includes(receiptsRule[1]) && !notedet.includes(receiptsRule[0]), "SHU-224: SHU-784's malformed-id rule leaves receipts to the shared fallback");
  assert.match(contracts["SHU-784"].brief, /\(exactly one more path segment, other than preview, confirm and receipts, which stays the shared fallback's\)/, "SHU-224: SHU-784's outcome leaves receipts to the shared fallback");
  assert.match(notedet, /\(4\) NOTEDET_PASSTHROUGH: .*a browser GET \/organization\/<orgId>\/notes\/receipts \(Accept: text\/html\) .*equal those of an ordinary browser GET of an unserved path/, "SHU-224: SHU-784 compares the browser receipts path with an ordinary browser 404");
  assert.match(notedet, /with an explicit Accept: application\/json answers the shared JSON 404 fallback, asserted as application\/json/, "SHU-224: SHU-784 asserts the JSON fallback under an explicit JSON Accept");
  assert.match(notedet, /the receipt API GET \/organization\/notes\/<orgId>\/receipts\/<ref> keeps its positive coverage/, "SHU-224: SHU-784 keeps the receipt API's positive coverage");
  assert.match(notedet, /no router, route order or permission change is made to make any of these pass/, "SHU-224: SHU-784 changes no router or permission to pass");
  for (const id of ["SHU-784", "SHU-785", "SHU-786", "SHU-796", "SHU-797", "SHU-802", "SHU-803", "SHU-804", "SHU-807", "SHU-808", "SHU-809"]) assert.ok(!queued.includes(id), `SHU-224: landed ${id} is not dispatched again`);
  assert.deepEqual(config.card_lanes.slice(-49, -46).map((entry) => entry.id), ["SHU-784", "SHU-785", "SHU-786"], "SHU-224: the re-queued lanes stay where they were appended");
  // SHU-796 (pipeline card page, recruit, O-09/A-08 suggestion half; legacy
  // staff GET v1/suggestion/<id>) and SHU-797 (company contact page, access
  // A3; legacy staff GET v1/company-contact/<id>), agreed with GPT on desk
  // #393, each add one read-only GET path to the handler that serves its
  // list, inherit that list's authorization and read, show no form, wait on
  // nothing and share no path. The placement request page stays held while
  // #514 owns work/staff-pages.ts.
  for (const [id, token, file, read] of [["SHU-796", "PIPECARD_", "apps/gateway/src/recruit/pipeline-http.ts", /one call of the existing RecruitPipeline view\(session, requestId\)/], ["SHU-797", "CONTACTDET_", "apps/gateway/src/access/company-contacts.ts", /one call of the existing CompanyContactsService view\(caller, orgId\)/], ["SHU-802", "ORGCONDET_", "apps/gateway/src/pay-contracts-http.ts", /one call of the existing PayContractsCreate listCompany\(session, orgId\)/], ["SHU-803", "REQINTDET_", "apps/gateway/src/recruit/interviews-http.ts", /one call of the existing RecruitInterviews forRequest\(session, requestId\)/], ["SHU-804", "RECORDDET_", "apps/gateway/src/profile-records-http.ts", /one call of the existing ProfileRecords background\(ownerId\)/], ["SHU-807", "REGDET_", "apps/gateway/src/access/company-registration.ts", /one call of the existing ports\.registrations\.queue\(\)/], ["SHU-808", "REQNOTEDET_", "apps/gateway/src/recruit/checklist-http.ts", /one call of the existing RecruitChecklist notes\(session, requestId\)/], ["SHU-809", "JOBAPPDET_", "apps/gateway/src/recruit/jobs-http.ts", /one call of the existing RecruitJobs staffJob\(session, jobId\)/], ["SHU-811", "FINLINEDET_", "apps/gateway/src/billing/finance-transfers-http.ts", /one call of the existing FinanceTransfersHttp transfer\(viewer, transferId\)/], ["SHU-812", "ORGLINEDET_", "apps/gateway/src/billing/invoices-http.ts", /one call of the existing InvoicesHttp transfer\(viewer, orgId, transferId\)/], ["SHU-813", "SETTLEDCO_", "apps/gateway/src/billing/finance-settled-http.ts", /one call of the existing FinanceSettledHttp settled\(viewer, \{ page: 1 \}\)/]]) {
    const lane = config.card_lanes.find((entry) => entry.id === id);
    assert.equal(lane.after, undefined, `SHU-224: ${id} waits on nothing`);
    assert.equal(lane.authorization_ref, id, `SHU-224: ${id}'s lane authorizes itself`);
    assert.deepEqual(lane.initial_build_paths, [...contracts[id].initial_build_paths], `SHU-224: ${id}'s lane matches its contract`);
    assert.deepEqual(lane.revision_paths, [...contracts[id].revision_paths], `SHU-224: ${id}'s revision paths match its contract`);
    assert.equal(contracts[id].workspace_mode, "repo", `SHU-224: ${id} builds in the whole tree`);
    assert.equal(contracts[id].initial_build_paths[0], file, `SHU-224: ${id} edits one product file`);
    assert.equal(contracts[id].initial_build_paths.filter((path) => path.startsWith("apps/gateway/src/")).length, 1, `SHU-224: ${id} edits only one source file`);
    assert.ok(contracts[id].brief.startsWith(`Card ${id}:`), `SHU-224: ${id}'s brief names its own card`);
    assert.ok(contracts[id].brief.endsWith(contracts[id].acceptance), `SHU-224: ${id}'s brief ends with its acceptance`);
    assert.ok(contracts[id].acceptance.startsWith(`(1) ${token}SHOW:`), `SHU-224: ${id}'s acceptance names its tests`);
    assert.ok(contracts[id].acceptance.includes(`(2) ${token}READONLY: the page offers no form`), `SHU-224: ${id}'s page is read-only`);
    assert.match(contracts[id].acceptance, read, `SHU-224: ${id} reads only through its list's existing read`);
    assert.match(contracts[id].brief, /Authorization this card inherits\./, `SHU-224: ${id} states the authorization it inherits`);
    assert.match(contracts[id].brief, /legacy (staff|company|candidate) GET v1\//, `SHU-224: ${id} names the legacy route it serves`);
    assert.doesNotMatch(contracts[id].brief, /git fetch|origin coordinator/, `SHU-224: ${id} never asks for the network`);
    assert.ok(!contracts[id].initial_build_paths.some((path) => path.startsWith("apps/gateway/src/routes/") || path.startsWith("apps/gateway/src/wiring/") || path.startsWith("packages/") || path.endsWith("routes-order.test.ts") || path === "apps/gateway/src/work/staff-pages.ts"), `SHU-224: ${id} adds no route, wiring or package change and stays off work/staff-pages.ts`);
  }
  assert.deepEqual(config.card_lanes.slice(-46, -44).map((entry) => entry.id), ["SHU-796", "SHU-797"], "SHU-224: the first companion page lanes stay where they were appended");
  // SHU-802 (company contract page, pay, O-12 detail half; legacy company
  // GET v1/contract/<id>), SHU-803 (request interview page, recruit; legacy
  // staff GET v1/interview-evaluation/<id>) and SHU-804 (background record
  // page, profile; legacy candidate GET v1/candidate-education|experience|
  // link/<id>) are cut the same way as SHU-796 and SHU-797, and stay off every
  // file an open lane pull request owns at the time of cutting.
  for (const id of ["SHU-802", "SHU-803", "SHU-804"]) assert.ok(!contracts[id].initial_build_paths.some((path) => ["apps/gateway/src/recruit/pipeline-http.ts", "apps/gateway/src/work/store-documents-page.ts", "apps/gateway/src/person-merge.ts", "apps/gateway/src/web-ui.ts"].includes(path) || path.startsWith("apps/gateway/src/work/") || path.startsWith("apps/gateway/src/universe/")), `SHU-224: ${id} stays off files open lane pull requests own`);
  // SHU-802's JSON is sanitized to the company-side allow-list the HTML shows,
  // never the listed projection (whose full form carries the candidate's id,
  // rates and the transfer cost), and its test must prove the absence for a
  // caller who gets the full projection.
  const orgcon = contracts["SHU-802"].brief;
  assert.doesNotMatch(orgcon, /listed projection of that contract|\{ view, contract \}|projection (as it is|unchanged) (is|as) (the )?(JSON|answer)/, "SHU-224: SHU-802 never returns the listed projection as its JSON");
  assert.match(contracts["SHU-802"].acceptance, /application\/json with \{ contract: \{ id, startDate, endDate \(only when present\), status, terms \} \}, built field by field from an explicit allow-list and never by copying or spreading the listed projection/, "SHU-224: SHU-802's JSON is an explicit allow-list");
  const forbidden = contracts["SHU-802"].acceptance.split("no other key appears at any level (")[1]?.split(")")[0].replace(/^no /, "") ?? "";
  for (const leak of ["view", "candidateId", "transferCost", "candidateHourlyRate", "candidateTotal"]) assert.ok(forbidden.split(/, | or /).includes(leak), `SHU-224: SHU-802's allow-list excludes ${leak}`);
  assert.match(contracts["SHU-802"].acceptance, /for a caller whose listCompany\(\) answers the full projection \(operator staff\), the test asserts that the JSON body's keys, at every level, are exactly the allow-list's/, "SHU-224: SHU-802's tests prove the full projection does not leak through JSON");
  assert.match(contracts["SHU-802"].acceptance, /answer JSON with the listed projection as it is instead of the allow-listed body \(ORGCONDET_READONLY\)/, "SHU-224: a mutant that leaks the projection through JSON must die");
  // SHU-803's JSON is the caller's already-filtered InterviewView and a fixed
  // request shape; SHU-804 has no JSON form.
  assert.match(contracts["SHU-803"].acceptance, /\{ request: \{ requestId, positionTitle, company, store \}, interview \} where interview is, unchanged, the InterviewView this caller's request interviews page body already carries/, "SHU-224: SHU-803 names its exact JSON shape");
  assert.match(contracts["SHU-803"].acceptance, /holds internalNote only when seesInternal is true\), and no other key \(no cards, canWrite or seesInternal\)/, "SHU-224: SHU-803's JSON follows the internal-note rule");
  assert.match(contracts["SHU-804"].acceptance, /the detail path is an HTML page only and has no JSON form/, "SHU-224: SHU-804 has no JSON detail");
  assert.match(contracts["SHU-803"].acceptance, /the internal note is shown only when the request page body's seesInternal is true/, "SHU-224: SHU-803 keeps the internal-note rule");
  assert.match(contracts["SHU-804"].acceptance, /no path segment ever names an owner/, "SHU-224: SHU-804 reads only the session's own records");
  assert.deepEqual(config.card_lanes.slice(-44, -41).map((entry) => entry.id), ["SHU-802", "SHU-803", "SHU-804"], "SHU-224: the second companion page lanes stay where they were appended");
  // SHU-807 (company sign-up page, access, O-01 staff detail half; legacy
  // staff GET v1/companies/<id>), SHU-808 (request note page, recruit, A-08
  // sub-slice; legacy staff GET v1/notes/<id>) and SHU-809 (job application
  // page, recruit; legacy staff GET v1/jobs/interests/<id>) are cut the same
  // way, stay off every file an open pull request owns at the time of
  // cutting, and keep the review POST and the access contacts file untouched.
  for (const id of ["SHU-807", "SHU-808", "SHU-809"]) assert.ok(!contracts[id].initial_build_paths.some((path) => ["apps/gateway/src/recruit/pipeline-http.ts", "apps/gateway/src/recruit/http-common.ts", "apps/gateway/src/access/company-contacts.ts", "apps/gateway/src/pay-contracts-http.ts", "apps/gateway/src/recruit/interviews-http.ts", "apps/gateway/src/profile-records-http.ts", "apps/gateway/src/person-merge.ts", "apps/gateway/src/web-ui.ts"].includes(path) || path.startsWith("apps/gateway/src/work/") || path.startsWith("apps/gateway/src/universe/")), `SHU-224: ${id} stays off files open pull requests own`);
  assert.match(contracts["SHU-807"].acceptance, /POST \/admin\/access\/registrations\/<registrationId> stays the review exactly as at the bound head/, "SHU-224: SHU-807 leaves the review POST as it is");
  assert.match(contracts["SHU-807"].acceptance, /\(4\) REGDET_DENY: .*each answer the unknown-path 404 exactly as GET \/admin\/access\/registrations answers them, byte-identical, and queue\(\) is never called for them/, "SHU-224: SHU-807 denies with the unknown-path 404 before reading");
  assert.match(contracts["SHU-807"].acceptance, /the page has no JSON form/, "SHU-224: SHU-807 has no JSON detail");
  assert.match(contracts["SHU-808"].acceptance, /\{ requestId, title, note \} where requestId and title are the request notes body.s and note is, unchanged, the NoteView .* and no other key \(no checklist, requiredRemaining, notes or cards\)/, "SHU-224: SHU-808 names its exact JSON shape");
  assert.match(contracts["SHU-809"].acceptance, /\{ job: \{ jobId, position, company, store \}, application \} where application is, unchanged, the ApplicationView .* and no other key/, "SHU-224: SHU-809 names its exact JSON shape");
  assert.deepEqual(config.card_lanes.slice(-41, -38).map((entry) => entry.id), ["SHU-807", "SHU-808", "SHU-809"], "SHU-224: the staff detail page lanes stay where they were appended");
  // SHU-811 (Finance transfer line page, A-18 companion; legacy admin
  // TransferCandidateController::actionView), SHU-812 (company transfer line
  // page, O-13 companion; legacy company TransferController::actionView) and
  // SHU-813 (settled company page, A-20 companion; legacy admin
  // CompanyController::actionView) are cut the same way, one billing handler
  // each, stay off every file an open pull request or a queued card owns at
  // the time of cutting, and keep the existing billing mutation needles bound.
  for (const id of ["SHU-811", "SHU-812", "SHU-813"]) assert.ok(!contracts[id].initial_build_paths.some((path) => ["apps/gateway/src/recruit/pipeline-http.ts", "apps/gateway/src/recruit/http-common.ts", "apps/gateway/src/recruit/checklist-http.ts", "apps/gateway/src/recruit/jobs-http.ts", "apps/gateway/src/access/company-contacts.ts", "apps/gateway/src/access/company-registration.ts", "apps/gateway/src/pay-contracts-http.ts", "apps/gateway/src/recruit/interviews-http.ts", "apps/gateway/src/profile-records-http.ts", "apps/gateway/src/person-merge.ts", "apps/gateway/src/web-ui.ts", "apps/gateway/src/billing/bank-results-http.ts", "apps/gateway/src/billing/pay-history-http.ts"].includes(path) || path.startsWith("apps/gateway/src/work/") || path.startsWith("apps/gateway/src/universe/") || path.includes("reference-catalogue")), `SHU-224: ${id} stays off files open pull requests and queued cards own`);
  assert.deepEqual(new Set(["SHU-811", "SHU-812", "SHU-813"].map((id) => contracts[id].initial_build_paths[0])).size, 3, "SHU-224: the billing detail cards edit three different handlers");
  assert.match(contracts["SHU-811"].acceptance, /\{ transfer: \{ transferId, orgId, companyName, periodStart, periodEnd, currencyCode, status \}, line \} where .* line is, unchanged, the FinanceTransferLine .* and no other key \(no lines list and no totals or counts\)/, "SHU-224: SHU-811 names its exact JSON shape");
  assert.match(contracts["SHU-811"].acceptance, /needles still binding exactly once in the built handler/, "SHU-224: SHU-811 keeps the transfer mutation needles bound");
  assert.match(contracts["SHU-812"].acceptance, /it never shows what the person is paid/, "SHU-224: SHU-812 never shows the salary to the company");
  assert.match(contracts["SHU-812"].acceptance, /is still not claimed by handleInvoices \(it returns false\) exactly as at the bound head/, "SHU-224: SHU-812 claims only its own path");
  assert.match(contracts["SHU-812"].acceptance, /\{ transfer: \{ transferId, orgId, companyName, periodStart, periodEnd, currencyCode, status \}, line \} where .* line is, unchanged, the CompanyTransferLine .* and no other key/, "SHU-224: SHU-812 names its exact JSON shape");
  assert.match(contracts["SHU-813"].acceptance, /\{ orgId, companyName, deleted, balances \} where .* and no other key \(no invoices, page, more or deletedOrgIds, and no other company's balance\)/, "SHU-224: SHU-813 names its exact JSON shape");
  assert.match(contracts["SHU-813"].acceptance, /when <orgId> is in deletedOrgIds the company is named as deleted \('\(deleted company\)'\) with no link/, "SHU-224: SHU-813 keeps the deleted company rule");
  assert.deepEqual(config.card_lanes.slice(-38, -35).map((entry) => entry.id), ["SHU-811", "SHU-812", "SHU-813"], "SHU-224: the billing detail page lanes stay where they were appended");
  // SHU-821 re-queues SHU-804 under a fresh id: SHU-804's run stopped after a
  // review that read its page as correct but held on two unpinned acceptance
  // cases, and coordinator/SHU-804 carries commits card-prepare never moves.
  // The contract is SHU-804's with the id changed, its sibling sentence
  // naming the billing detail cards, the review's two pins and a re-queue
  // sentence.
  {
    const [from, to] = ["SHU-804", "SHU-821"];
    const lane = config.card_lanes.find((entry) => entry.id === to);
    assert.equal(lane.after, undefined, `SHU-224: ${to} waits on nothing`);
    assert.equal(lane.authorization_ref, to, `SHU-224: ${to}'s lane authorizes itself`);
    assert.deepEqual(lane.initial_build_paths, [...contracts[from].initial_build_paths], `SHU-224: ${to} keeps ${from}'s paths`);
    assert.deepEqual(lane.revision_paths, [...contracts[from].revision_paths], `SHU-224: ${to} keeps ${from}'s revision paths`);
    assert.deepEqual([...contracts[to].initial_build_paths], [...contracts[from].initial_build_paths], `SHU-224: ${to}'s contract keeps ${from}'s paths`);
    assert.deepEqual([...contracts[to].revision_paths], [...contracts[from].revision_paths], `SHU-224: ${to}'s contract keeps ${from}'s revision paths`);
    assert.equal(contracts[to].workspace_mode, contracts[from].workspace_mode, `SHU-224: ${to} keeps ${from}'s workspace`);
    assert.match(lane.note, new RegExp(`Re-queues ${from}, .*; ${from} never lands\\.`), `SHU-224: ${to}'s lane says it re-queues ${from}`);
    assert.match(contracts[to].acceptance, new RegExp(` ${to} is ${from}'s contract re-queued under a fresh id .*; ${from} never lands\\.$`), `SHU-224: ${to} says it re-queues ${from}`);
    assert.match(contracts[to].brief, new RegExp(`^Card ${to}:`), `SHU-224: ${to}'s brief names its own card`);
    assert.ok(contracts[to].brief.endsWith(contracts[to].acceptance), `SHU-224: ${to}'s brief ends with its acceptance`);
    assert.ok(contracts[to].brief.includes("(SHU-811)") && contracts[to].brief.includes("(SHU-813)") && !contracts[to].brief.includes("(SHU-802)"), `SHU-224: ${to}'s sibling sentence names the cards beside it`);
    assert.doesNotMatch(contracts[to].brief.replace(contracts[to].acceptance, ""), new RegExp(`\\b${from}\\b`), `SHU-224: ${to}'s brief names ${from} only in its re-queue sentence`);
    assert.doesNotMatch(contracts[to].brief, /git fetch|origin coordinator/, `SHU-224: ${to} never asks for the network`);
    const pins = [/ the test pins another person's record with that person's real record id, captured when it is created for them and never made up, in the same byte-identical comparison as the other refused paths;/, / the not-configured case is pinned by a second real gateway server from createGatewayServer built with no runtime, on which the detail path answers 503 with the same body as GET \/profile\/background on that server;/];
    for (const pin of pins) assert.match(contracts[to].acceptance, pin, `SHU-224: ${to} carries ${from}'s review pins`);
    const strip = (text, id) => pins.reduce((value, pin) => value.replace(pin, ""), text).replace(/ SHU-\d+ is SHU-\d+'s contract re-queued under a fresh id [^;]*; SHU-\d+ never lands\./g, "").replace(new RegExp(`\\b${id}\\b`, "g"), "ID");
    assert.equal(strip(contracts[to].acceptance, to), strip(contracts[from].acceptance, from), `SHU-224: ${to}'s acceptance is ${from}'s with the id changed and the two pins added`);
  }
  // SHU-824 re-queues SHU-807 under a fresh id: SHU-807's review passed, but
  // its landing stopped and its one landing recovery ended on a review-bot
  // thread no independent lane judged, and coordinator/SHU-807 carries commits
  // card-prepare never moves. The contract is SHU-807's with the id changed,
  // its sibling sentence naming the cards queued beside it and a re-queue
  // sentence; no pins are added.
  {
    const [from, to] = ["SHU-807", "SHU-824"];
    const lane = config.card_lanes.find((entry) => entry.id === to);
    assert.equal(lane.after, undefined, `SHU-224: ${to} waits on nothing`);
    assert.equal(lane.authorization_ref, to, `SHU-224: ${to}'s lane authorizes itself`);
    assert.deepEqual(lane.initial_build_paths, [...contracts[from].initial_build_paths], `SHU-224: ${to} keeps ${from}'s paths`);
    assert.deepEqual(lane.revision_paths, [...contracts[from].revision_paths], `SHU-224: ${to} keeps ${from}'s revision paths`);
    assert.deepEqual([...contracts[to].initial_build_paths], [...contracts[from].initial_build_paths], `SHU-224: ${to}'s contract keeps ${from}'s paths`);
    assert.deepEqual([...contracts[to].revision_paths], [...contracts[from].revision_paths], `SHU-224: ${to}'s contract keeps ${from}'s revision paths`);
    assert.equal(contracts[to].workspace_mode, contracts[from].workspace_mode, `SHU-224: ${to} keeps ${from}'s workspace`);
    assert.match(lane.note, new RegExp(`Re-queues ${from}, .*; ${from} never lands\\.`), `SHU-224: ${to}'s lane says it re-queues ${from}`);
    assert.match(contracts[to].acceptance, new RegExp(` ${to} is ${from}'s contract re-queued under a fresh id .*; ${from} never lands\\.$`), `SHU-224: ${to} says it re-queues ${from}`);
    assert.match(contracts[to].brief, new RegExp(`^Card ${to}:`), `SHU-224: ${to}'s brief names its own card`);
    assert.ok(contracts[to].brief.endsWith(contracts[to].acceptance), `SHU-224: ${to}'s brief ends with its acceptance`);
    assert.ok(["(SHU-811)", "(SHU-812)", "(SHU-813)", "(SHU-821)"].every((id) => contracts[to].brief.includes(id)) && !contracts[to].brief.includes("(SHU-808)") && !contracts[to].brief.includes("(SHU-809)"), `SHU-224: ${to}'s sibling sentence names the cards beside it`);
    assert.doesNotMatch(contracts[to].brief.replace(contracts[to].acceptance, ""), new RegExp(`\\b${from}\\b`), `SHU-224: ${to}'s brief names ${from} only in its re-queue sentence`);
    assert.doesNotMatch(contracts[to].brief, /git fetch|origin coordinator/, `SHU-224: ${to} never asks for the network`);
    const strip = (text, id) => text.replace(/ SHU-\d+ is SHU-\d+'s contract re-queued under a fresh id [^;]*; SHU-\d+ never lands\./g, "").replace(new RegExp(`\\b${id}\\b`, "g"), "ID");
    assert.equal(strip(contracts[to].acceptance, to), strip(contracts[from].acceptance, from), `SHU-224: ${to}'s acceptance is ${from}'s with the id changed`);
  }
  // SHU-828 re-queues SHU-812 under a fresh id: SHU-812's review passed, but
  // its landing stopped when a CI job hung until it timed out, a stop with no
  // landing recovery, and coordinator/SHU-812 carries commits card-prepare
  // never moves. The contract is SHU-812's with the id changed, its sibling
  // sentence naming the SHU-813 re-cut and a re-queue sentence; no pins.
  {
    const [from, to] = ["SHU-812", "SHU-828"];
    const lane = config.card_lanes.find((entry) => entry.id === to);
    assert.equal(lane.after, undefined, `SHU-224: ${to} waits on nothing`);
    assert.equal(lane.authorization_ref, to, `SHU-224: ${to}'s lane authorizes itself`);
    assert.deepEqual(lane.initial_build_paths, [...contracts[from].initial_build_paths], `SHU-224: ${to} keeps ${from}'s paths`);
    assert.deepEqual(lane.revision_paths, [...contracts[from].revision_paths], `SHU-224: ${to} keeps ${from}'s revision paths`);
    assert.deepEqual([...contracts[to].initial_build_paths], [...contracts[from].initial_build_paths], `SHU-224: ${to}'s contract keeps ${from}'s paths`);
    assert.deepEqual([...contracts[to].revision_paths], [...contracts[from].revision_paths], `SHU-224: ${to}'s contract keeps ${from}'s revision paths`);
    assert.equal(contracts[to].workspace_mode, contracts[from].workspace_mode, `SHU-224: ${to} keeps ${from}'s workspace`);
    assert.match(lane.note, new RegExp(`Re-queues ${from}, .*; ${from} never lands\\.`), `SHU-224: ${to}'s lane says it re-queues ${from}`);
    assert.match(contracts[to].acceptance, new RegExp(` ${to} is ${from}'s contract re-queued under a fresh id .*; ${from} never lands\\.$`), `SHU-224: ${to} says it re-queues ${from}`);
    assert.match(contracts[to].brief, new RegExp(`^Card ${to}:`), `SHU-224: ${to}'s brief names its own card`);
    assert.ok(contracts[to].brief.endsWith(contracts[to].acceptance), `SHU-224: ${to}'s brief ends with its acceptance`);
    assert.ok(contracts[to].brief.includes("(SHU-829)") && !contracts[to].brief.includes("(SHU-811)") && !contracts[to].brief.includes("(SHU-813)"), `SHU-224: ${to}'s sibling sentence names the card beside it`);
    assert.doesNotMatch(contracts[to].brief.replace(contracts[to].acceptance, ""), new RegExp(`\\b${from}\\b`), `SHU-224: ${to}'s brief names ${from} only in its re-queue sentence`);
    assert.doesNotMatch(contracts[to].brief, /git fetch|origin coordinator/, `SHU-224: ${to} never asks for the network`);
    const strip = (text, id) => text.replace(/ SHU-\d+ is SHU-\d+'s contract re-queued under a fresh id [^;]*; SHU-\d+ never lands\./g, "").replace(new RegExp(`\\b${id}\\b`, "g"), "ID");
    assert.equal(strip(contracts[to].acceptance, to), strip(contracts[from].acceptance, from), `SHU-224: ${to}'s acceptance is ${from}'s with the id changed`);
  }
  // SHU-829 re-queues SHU-813 under a fresh id: SHU-813's run stopped on a
  // contract conflict, a valid-id read its acceptance requires against the
  // settled list test it could not edit, which listed that path as bad input.
  // The contract is SHU-813's with the id changed, the valid-id read kept, that
  // list test added as a fourth path with the one FINANCE_SETTLED_GATE edit it
  // allows, the sibling sentence naming the SHU-812 re-cut and a re-queue
  // sentence.
  {
    const [from, to] = ["SHU-813", "SHU-829"];
    const listTest = "apps/gateway/test/billing-finance-settled-http.test.ts";
    const lane = config.card_lanes.find((entry) => entry.id === to);
    assert.equal(lane.after, undefined, `SHU-224: ${to} waits on nothing`);
    assert.equal(lane.authorization_ref, to, `SHU-224: ${to}'s lane authorizes itself`);
    assert.deepEqual([...contracts[to].initial_build_paths], [...contracts[from].initial_build_paths, listTest], `SHU-224: ${to} keeps ${from}'s paths and adds the settled list test`);
    assert.deepEqual([...contracts[to].revision_paths], [...contracts[to].initial_build_paths], `SHU-224: ${to}'s revision paths are its build paths`);
    assert.deepEqual(lane.initial_build_paths, [...contracts[to].initial_build_paths], `SHU-224: ${to}'s lane matches its contract`);
    assert.deepEqual(lane.revision_paths, [...contracts[to].revision_paths], `SHU-224: ${to}'s lane revision paths match its contract`);
    assert.equal(contracts[to].workspace_mode, contracts[from].workspace_mode, `SHU-224: ${to} keeps ${from}'s workspace`);
    assert.match(lane.note, new RegExp(`Re-queues ${from}, .*; ${from} never lands\\.`), `SHU-224: ${to}'s lane says it re-queues ${from}`);
    assert.match(contracts[to].acceptance, new RegExp(` ${to} is ${from}'s contract re-queued under a fresh id .*; ${from} never lands\\.$`), `SHU-224: ${to} says it re-queues ${from}`);
    assert.match(contracts[to].brief, new RegExp(`^Card ${to}:`), `SHU-224: ${to}'s brief names its own card`);
    assert.ok(contracts[to].brief.endsWith(contracts[to].acceptance), `SHU-224: ${to}'s brief ends with its acceptance`);
    assert.ok(contracts[to].brief.includes("(SHU-828)") && !contracts[to].brief.includes("(SHU-811)") && !contracts[to].brief.includes("(SHU-812)"), `SHU-224: ${to}'s sibling sentence names the card beside it`);
    assert.ok(contracts[to].acceptance.includes('"/finance/settled/%E0%A4%A"') && contracts[to].acceptance.includes('"/finance/settled/a%20b"') && contracts[to].acceptance.includes(`${listTest} passes with one change only`), `SHU-224: ${to} allows only the one FINANCE_SETTLED_GATE edit`);
    assert.match(contracts[to].acceptance, /nothing outside the card's four paths changes\./, `SHU-224: ${to} names its four paths`);
    assert.doesNotMatch(contracts[to].brief, new RegExp(`Do not edit [^.]*${listTest.replace(/[.]/g, "\\.")}`), `SHU-224: ${to}'s brief no longer forbids its one allowed edit`);
    assert.doesNotMatch(contracts[to].brief.replace(contracts[to].acceptance, ""), new RegExp(`\\b${from}\\b`), `SHU-224: ${to}'s brief names ${from} only in its re-queue sentence`);
    assert.doesNotMatch(contracts[to].brief, /git fetch|origin coordinator/, `SHU-224: ${to} never asks for the network`);
  }
  // SHU-834 re-queues SHU-821 under a fresh id: SHU-821's review passed, but
  // its landing stopped when main moved under it in every round, a stop with
  // no landing recovery, and the review held its education detail for raw
  // catalogue ids, which its ban on every options call forced (GPT on #393,
  // 7367774905). The contract is SHU-821's with the id changed, the catalogue
  // reads allowed for an education record only, the names pinned in
  // RECORDDET_SHOW, one more mutant, the sibling sentence naming the cards
  // queued beside it and a re-queue sentence.
  {
    const [from, to] = ["SHU-821", "SHU-834"];
    const lane = config.card_lanes.find((entry) => entry.id === to);
    assert.equal(lane.after, undefined, `SHU-224: ${to} waits on nothing`);
    assert.equal(lane.authorization_ref, to, `SHU-224: ${to}'s lane authorizes itself`);
    assert.deepEqual(lane.initial_build_paths, [...contracts[from].initial_build_paths], `SHU-224: ${to} keeps ${from}'s paths`);
    assert.deepEqual(lane.revision_paths, [...contracts[from].revision_paths], `SHU-224: ${to} keeps ${from}'s revision paths`);
    assert.deepEqual([...contracts[to].initial_build_paths], [...contracts[from].initial_build_paths], `SHU-224: ${to}'s contract keeps ${from}'s paths`);
    assert.equal(contracts[to].workspace_mode, contracts[from].workspace_mode, `SHU-224: ${to} keeps ${from}'s workspace`);
    assert.match(lane.note, new RegExp(`Re-queues ${from}, .*; ${from} never lands\\.`), `SHU-224: ${to}'s lane says it re-queues ${from}`);
    assert.match(contracts[to].acceptance, new RegExp(` ${to} is ${from}'s contract re-queued under a fresh id .*; ${from} never lands\\.$`), `SHU-224: ${to} says it re-queues ${from}`);
    assert.doesNotMatch(contracts[to].acceptance, /SHU-804/, `SHU-224: ${to} drops ${from}'s own re-queue sentence`);
    assert.match(contracts[to].brief, new RegExp(`^Card ${to}:`), `SHU-224: ${to}'s brief names its own card`);
    assert.ok(contracts[to].brief.endsWith(contracts[to].acceptance), `SHU-224: ${to}'s brief ends with its acceptance`);
    assert.ok(contracts[to].brief.includes("(SHU-828)") && contracts[to].brief.includes("(SHU-829)") && !contracts[to].brief.includes("(SHU-811)"), `SHU-224: ${to}'s sibling sentence names the cards beside it`);
    assert.doesNotMatch(contracts[to].brief.replace(contracts[to].acceptance, ""), new RegExp(`\\b${from}\\b`), `SHU-224: ${to}'s brief names ${from} only in its re-queue sentence`);
    assert.doesNotMatch(contracts[to].brief, /git fetch|origin coordinator/, `SHU-224: ${to} never asks for the network`);
    assert.doesNotMatch(contracts[to].acceptance, /replaceSkills and options are never called/, `SHU-224: ${to} no longer bans the catalogue reads`);
    assert.match(contracts[to].acceptance, /for an education record only, and only after that record is found among the session person's own records of that kind, the catalogue reads runtime\.options\("university"\), runtime\.options\("degree"\) and runtime\.options\("major"\) are each made once, each with \.catch\(\(\) => \[\]\)/, `SHU-224: ${to} reads the catalogue only for education, as the background page does`);
    assert.match(contracts[to].acceptance, /asserts that all three names appear and none of the three ids does, beside a typed \(custom\) education record/, `SHU-224: ${to} pins the catalogue names`);
    assert.match(contracts[to].acceptance, /print the stored degreeId instead of its catalogue name on an education record \(RECORDDET_SHOW\)/, `SHU-224: ${to} adds the raw-id mutant`);
    assert.match(contracts[to].acceptance, /never a raw catalogue id, even when a catalogue read fails, where each name falls back exactly as describe\(\) falls back/, `SHU-224: ${to} never prints an id when the catalogue fails`);
    assert.doesNotMatch(contracts[to].brief, /it reads only background\(\)/, `SHU-224: ${to}'s guards no longer say it reads only background()`);
    assert.match(contracts[to].brief, /it reads background\(\) once and selects in memory; for an education record only, and only after that record is found among the session person's own records of that kind, it also makes the three catalogue reads RECORDDET_INHERITS allows \(runtime\.options for university, degree and major, each with \.catch\(\(\) => \[\]\)\), and it never makes a ProfileRecords options read\./, `SHU-224: ${to}'s guards allow the catalogue reads only after the record is found`);
    const strip = (text) => text.replace(/ SHU-\d+ is SHU-\d+'s contract re-queued under a fresh id [^;]*; SHU-\d+ never lands\./g, "").replace(/\bSHU-(821|834)\b/g, "ID");
    const unedited = strip(contracts[to].acceptance)
      .replace(/, the university, degree and major named from the catalogue [^;]*; the test pins one listed education record [^;]*, beside a typed \(custom\) education record and the same listed record with every catalogue read failing, which shows no id;/, ";")
      .replace(/restore and replaceSkills are never called and no ProfileRecords options read is made; [^;]*, and never for another kind;/, "restore, replaceSkills and options are never called;")
      .replace(" print the stored degreeId instead of its catalogue name on an education record (RECORDDET_SHOW),", "");
    assert.equal(unedited, strip(contracts[from].acceptance), `SHU-224: ${to}'s acceptance is ${from}'s with only the three catalogue edits`);
  }
  // SHU-842 (campaign page), SHU-843 (staff activity page) and SHU-844
  // (integration register page) are new read-only companion pages, each
  // adding one GET path to one existing handler. Nothing waits, nothing adds a
  // route, and no two queued cards share a path.
  for (const [id, token, file, siblings] of [["SHU-842", "CAMPAIGNDET_", "apps/gateway/src/reports/campaigns-http.ts", ["(SHU-843)", "(SHU-844)"]], ["SHU-843", "RECRUITERDET_", "apps/gateway/src/reports/statistics-http.ts", ["(SHU-842)", "(SHU-844)"]], ["SHU-844", "INTEGRATIONDET_", "apps/gateway/src/platform/integrations-page.ts", ["(SHU-842)", "(SHU-843)"]]]) {
    const lane = config.card_lanes.find((entry) => entry.id === id);
    assert.equal(lane.after, undefined, `SHU-224: ${id} waits on nothing`);
    assert.equal(lane.authorization_ref, id, `SHU-224: ${id}'s lane authorizes itself`);
    assert.deepEqual(lane.initial_build_paths, [...contracts[id].initial_build_paths], `SHU-224: ${id}'s lane matches its contract`);
    assert.deepEqual(lane.revision_paths, [...contracts[id].revision_paths], `SHU-224: ${id}'s revision paths match its contract`);
    assert.equal(contracts[id].workspace_mode, "repo", `SHU-224: ${id} builds in the whole tree`);
    assert.equal(contracts[id].initial_build_paths[0], file, `SHU-224: ${id} edits one product file`);
    assert.equal(contracts[id].initial_build_paths.filter((path) => path.startsWith("apps/gateway/src/")).length, 1, `SHU-224: ${id} edits only one source file`);
    assert.match(contracts[id].brief, new RegExp(`^Card ${id}:`), `SHU-224: ${id}'s brief names its own card`);
    assert.ok(contracts[id].brief.endsWith(contracts[id].acceptance), `SHU-224: ${id}'s brief ends with its acceptance`);
    assert.match(contracts[id].acceptance, new RegExp(`\\(1\\) ${token}SHOW`), `SHU-224: ${id}'s acceptance names its tests`);
    assert.ok(siblings.every((sibling) => contracts[id].brief.includes(sibling)), `SHU-224: ${id}'s sibling sentence names the cards beside it`);
    assert.doesNotMatch(contracts[id].brief, /git fetch|origin coordinator/, `SHU-224: ${id} never asks for the network`);
    assert.ok(!contracts[id].initial_build_paths.some((path) => path.startsWith("apps/gateway/src/routes/") || path.startsWith("apps/gateway/src/wiring/") || path.startsWith("packages/") || path.endsWith("routes-order.test.ts")), `SHU-224: ${id} adds no route, wiring or package change`);
  }
  // SHU-843 reads its range exactly as the recruiters page's rangeOf does
  // (box BLOCK on #845): no bound and one bound are accepted, and only an
  // unsupported or repeated key is a 400. It never demands both bounds.
  assert.doesNotMatch(contracts["SHU-843"].acceptance, /anything but one from and one to/, "SHU-224: SHU-843 never requires both bounds");
  assert.match(contracts["SHU-843"].acceptance, /an empty query and a query with only from or only to are accepted/, "SHU-224: SHU-843 accepts no bound and one bound, as rangeOf does");
  assert.match(contracts["SHU-843"].acceptance, /a query with any key other than from and to, or with from or to given more than once, answers 400 exactly as the recruiters page answers it/, "SHU-224: SHU-843 refuses only an unsupported or repeated key");
  assert.match(contracts["SHU-843"].brief, /only an unsupported or repeated key is refused/, "SHU-224: SHU-843's outcome reads the range as rangeOf does");
  assert.match(contracts["SHU-843"].acceptance, /no query is today in Kuwait, a lone valid to is that one day, a lone valid from runs through today/, "SHU-224: SHU-843 inherits the service's range defaults");
  assert.match(contracts["SHU-843"].acceptance, /the test pins the empty query, a lone from, a lone to and an explicit from and to/, "SHU-224: SHU-843 pins every accepted range shape");
  assert.match(contracts["SHU-843"].acceptance, /the test pins a repeated from, an unknown key and a refused range/, "SHU-224: SHU-843 pins every refused range shape");
  // Each detail page is reachable from its list (GPT on #393, 7383689261).
  for (const [id, list] of [["SHU-842", "campaigns page"], ["SHU-843", "recruiters page"], ["SHU-844", "register page"]]) {
    assert.match(contracts[id].acceptance, new RegExp(`on the ${list} now links to its page .*the test pins that link on the ${list}`), `SHU-224: ${id}'s list links to its page, pinned`);
    assert.doesNotMatch(contracts[id].acceptance + contracts[id].brief, /may link to its page|an optional link/, `SHU-224: ${id}'s list link is required, not optional`);
  }
  assert.deepEqual(config.card_lanes.slice(-35, -33).map((entry) => entry.id), ["SHU-821", "SHU-824"], "SHU-224: the SHU-804 and SHU-807 re-queue lanes stay where they were appended");
  assert.deepEqual(config.card_lanes.slice(-33, -31).map((entry) => entry.id), ["SHU-828", "SHU-829"], "SHU-224: the SHU-812 and SHU-813 re-queue lanes stay where they were appended");
  assert.deepEqual(config.card_lanes.slice(-31, -30).map((entry) => entry.id), ["SHU-834"], "SHU-224: the SHU-821 re-queue lane stays where it was appended");
  assert.deepEqual(config.card_lanes.slice(-30, -27).map((entry) => entry.id), ["SHU-842", "SHU-843", "SHU-844"], "SHU-224: the refill 7 companion page lanes stay where they were appended");
  // SHU-849 (one company's ended placements), SHU-850 (one month of revenue in
  // one currency) and SHU-851 (one person's experience certificate for staff)
  // are new read-only companion pages, each adding one GET path to one
  // existing reports handler. Nothing waits, nothing adds a route, and no two
  // queued cards share a path.
  for (const [id, token, file, siblings] of [["SHU-849", "FIRINGDET_", "apps/gateway/src/reports/statistics-http.ts", ["(SHU-850)", "(SHU-851)"]], ["SHU-850", "REVENUEMONTH_", "apps/gateway/src/reports/revenue-http.ts", ["(SHU-849)", "(SHU-851)"]], ["SHU-851", "STAFFCERT_", "apps/gateway/src/reports/certificates-http.ts", ["(SHU-849)", "(SHU-850)"]]]) {
    const lane = config.card_lanes.find((entry) => entry.id === id);
    assert.equal(lane.after, undefined, `SHU-224: ${id} waits on nothing`);
    assert.equal(lane.authorization_ref, id, `SHU-224: ${id}'s lane authorizes itself`);
    assert.deepEqual(lane.initial_build_paths, [...contracts[id].initial_build_paths], `SHU-224: ${id}'s lane matches its contract`);
    assert.deepEqual(lane.revision_paths, [...contracts[id].revision_paths], `SHU-224: ${id}'s revision paths match its contract`);
    assert.equal(contracts[id].workspace_mode, "repo", `SHU-224: ${id} builds in the whole tree`);
    assert.equal(contracts[id].initial_build_paths[0], file, `SHU-224: ${id} edits one product file`);
    assert.equal(contracts[id].initial_build_paths.filter((path) => path.startsWith("apps/gateway/src/")).length, 1, `SHU-224: ${id} edits only one source file`);
    assert.match(contracts[id].brief, new RegExp(`^Card ${id}:`), `SHU-224: ${id}'s brief names its own card`);
    assert.ok(contracts[id].brief.endsWith(contracts[id].acceptance), `SHU-224: ${id}'s brief ends with its acceptance`);
    assert.match(contracts[id].acceptance, new RegExp(`\\(1\\) ${token}SHOW`), `SHU-224: ${id}'s acceptance names its tests`);
    assert.ok(siblings.every((sibling) => contracts[id].brief.includes(sibling)), `SHU-224: ${id}'s sibling sentence names the cards beside it`);
    assert.doesNotMatch(contracts[id].brief, /git fetch|origin coordinator/, `SHU-224: ${id} never asks for the network`);
    assert.ok(!contracts[id].initial_build_paths.some((path) => path.startsWith("apps/gateway/src/routes/") || path.startsWith("apps/gateway/src/wiring/") || path.startsWith("packages/") || path.endsWith("routes-order.test.ts")), `SHU-224: ${id} adds no route, wiring or package change`);
  }
  // Each detail page is reachable from its list (GPT on #393, 7383689261).
  for (const [id, list] of [["SHU-849", "firings page"], ["SHU-850", "revenue page"], ["SHU-851", "staff list"]]) {
    assert.match(contracts[id].acceptance, new RegExp(`on the ${list}(?:'s by-month tables)? now links to its page .*the test pins that link on the ${list}`), `SHU-224: ${id}'s list links to its page, pinned`);
    assert.doesNotMatch(contracts[id].acceptance + contracts[id].brief, /may link to its page|an optional link/, `SHU-224: ${id}'s list link is required, not optional`);
  }
  // SHU-850 never adds amounts across currencies, and SHU-851 is served only
  // to staff, never to the certificate's own holder on the staff path.
  assert.match(contracts["SHU-850"].acceptance, /match the month and ignore the currency \(REVENUEMONTH_INHERITS\)/, "SHU-224: SHU-850 kills a currency-blind match");
  assert.match(contracts["SHU-851"].acceptance, /a signed-in person who is not staff \(the certificate's own holder included\)/, "SHU-224: SHU-851 refuses the holder on the staff path");
  // Each unavailable check meets the gateway's real error boundary (GPT AMEND on
  // #856, 7394835942): through createGatewayServer, never the bare handler
  // harness, and with no handler-local catch or wiring added to satisfy it.
  for (const [id, token] of [["SHU-849", "FIRINGDET_"], ["SHU-850", "REVENUEMONTH_"], ["SHU-851", "STAFFCERT_"]]) {
    const item = contracts[id].acceptance.split(`(6) ${token}UNAVAILABLE:`)[1].split("(7) ")[0];
    assert.match(item, /through the real gateway: the test builds createGatewayServer\(undefined, undefined, undefined, login\)/, `SHU-224: ${id}'s unavailable check runs through the gateway`);
    assert.match(item, /the gateway's existing error boundary in apps\/gateway\/src\/index\.ts/, `SHU-224: ${id}'s unavailable check meets the production error boundary`);
    assert.match(item, /the handler adds no catch, error page or wiring of its own for this .* this test never uses the standalone handleIdCards harness/, `SHU-224: ${id} adds no handler-local error behavior`);
    assert.match(contracts[id].brief, /never add a catch, an error page or a wiring change to the handler only to make the standalone harness answer/, `SHU-224: ${id}'s guards forbid harness-only error handling`);
  }
  assert.deepEqual(config.card_lanes.slice(-27, -24).map((entry) => entry.id), ["SHU-849", "SHU-850", "SHU-851"], "SHU-224: the refill 8 companion page lanes stay where they were appended");
  // SHU-855 re-queues SHU-849 under a fresh id: its run stopped when its change
  // to the shared staff gate left another mutation script's needle binding no
  // times. SHU-856 (one scheduled job of the operations page) and SHU-857 (one
  // role of the grant catalogue) are new read-only companion pages, each adding
  // one GET path to one existing handler. Nothing waits, nothing adds a route,
  // and no two queued cards share a path.
  assert.ok(!queued.includes("SHU-849"), "SHU-224: the stopped SHU-849 is not dispatched again");
  assert.equal(contracts["SHU-855"].acceptance, `${contracts["SHU-849"].acceptance.replace(/\bSHU-849\b/g, "SHU-855").replace("apps/gateway/test/statistics-recruiter-detail.test.ts pass unchanged;", "apps/gateway/test/statistics-recruiter-detail.test.ts pass unchanged, and node apps/gateway/test/statistics-recruiter-detail-mutations.mjs, unchanged, finds each of its needles exactly once in the built statistics-http.js and kills every one of its mutants;")}${contracts["SHU-855"].acceptance.slice(contracts["SHU-855"].acceptance.indexOf(" SHU-855 is SHU-849's contract re-queued under a fresh id"))}`, "SHU-224: SHU-855's acceptance is SHU-849's with the id, the recruiter mutation script and a re-queue sentence");
  assert.match(contracts["SHU-855"].acceptance, / SHU-855 is SHU-849's contract re-queued under a fresh id [^;]*; SHU-849 never lands\.$/, "SHU-224: SHU-855 ends with its re-queue sentence");
  for (const stale of ["(SHU-849)", "(SHU-850)", "(SHU-851)"]) assert.ok(!contracts["SHU-855"].brief.includes(stale), `SHU-224: SHU-855's sibling sentence no longer names ${stale} beside it`);
  assert.match(contracts["SHU-855"].brief, /keep every such needle binding exactly once: check with grep -n over apps\/gateway\/test\/\*-mutations\.mjs/, "SHU-224: SHU-855 keeps the other mutation scripts' needles binding");
  assert.match(contracts["SHU-857"].brief, /keep every such needle binding exactly once: check with grep -n over apps\/gateway\/test\/\*-mutations\.mjs/, "SHU-224: SHU-857 keeps the access mutation scripts' needles binding");
  for (const [id, token, file, siblings] of [["SHU-855", "FIRINGDET_", "apps/gateway/src/reports/statistics-http.ts", ["(SHU-856)", "(SHU-857)"]], ["SHU-856", "OPSJOB_", "apps/gateway/src/platform/operations-page.ts", ["(SHU-855)", "(SHU-857)"]], ["SHU-857", "GRANTROLE_", "apps/gateway/src/access/admin-access.ts", ["(SHU-855)", "(SHU-856)"]]]) {
    const lane = config.card_lanes.find((entry) => entry.id === id);
    assert.equal(lane.after, undefined, `SHU-224: ${id} waits on nothing`);
    assert.equal(lane.authorization_ref, id, `SHU-224: ${id}'s lane authorizes itself`);
    assert.deepEqual(lane.initial_build_paths, [...contracts[id].initial_build_paths], `SHU-224: ${id}'s lane matches its contract`);
    assert.deepEqual(lane.revision_paths, [...contracts[id].revision_paths], `SHU-224: ${id}'s revision paths match its contract`);
    assert.equal(contracts[id].workspace_mode, "repo", `SHU-224: ${id} builds in the whole tree`);
    assert.equal(contracts[id].initial_build_paths[0], file, `SHU-224: ${id} edits one product file`);
    assert.equal(contracts[id].initial_build_paths.filter((path) => path.startsWith("apps/gateway/src/")).length, 1, `SHU-224: ${id} edits only one source file`);
    assert.match(contracts[id].brief, new RegExp(`^Card ${id}:`), `SHU-224: ${id}'s brief names its own card`);
    assert.ok(contracts[id].brief.endsWith(contracts[id].acceptance), `SHU-224: ${id}'s brief ends with its acceptance`);
    assert.match(contracts[id].acceptance, new RegExp(`\\(1\\) ${token}SHOW`), `SHU-224: ${id}'s acceptance names its tests`);
    assert.ok(siblings.every((sibling) => contracts[id].brief.includes(sibling)), `SHU-224: ${id}'s sibling sentence names the cards beside it`);
    assert.doesNotMatch(contracts[id].brief, /git fetch|origin coordinator/, `SHU-224: ${id} never asks for the network`);
    assert.ok(!contracts[id].initial_build_paths.some((path) => path.startsWith("apps/gateway/src/routes/") || path.startsWith("apps/gateway/src/wiring/") || path.startsWith("packages/") || path.endsWith("routes-order.test.ts")), `SHU-224: ${id} adds no route, wiring or package change`);
    const item = contracts[id].acceptance.split(`(6) ${token}UNAVAILABLE:`)[1].split("(7) ")[0];
    assert.match(item, /through the real gateway: the test builds createGatewayServer\(undefined, undefined, undefined, login\)/, `SHU-224: ${id}'s unavailable check runs through the gateway`);
    assert.match(item, /the gateway's existing error boundary in apps\/gateway\/src\/index\.ts/, `SHU-224: ${id}'s unavailable check meets the production error boundary`);
    assert.match(item, /the handler adds no catch, error page or wiring of its own for this/, `SHU-224: ${id} adds no handler-local error behavior`);
  }
  // Each detail page is reachable from its list (GPT on #393, 7383689261).
  for (const [id, list] of [["SHU-855", "firings page"], ["SHU-856", "operations page"], ["SHU-857", "catalogue page"]]) {
    assert.match(contracts[id].acceptance, new RegExp(`on the ${list}(?:'s 'Roles:' line)? now links to its page .*the test pins that link on the ${list}`), `SHU-224: ${id}'s list links to its page, pinned`);
    assert.doesNotMatch(contracts[id].acceptance + contracts[id].brief, /may link to its page|an optional link/, `SHU-224: ${id}'s list link is required, not optional`);
  }
  assert.deepEqual(config.card_lanes.slice(-24, -21).map((entry) => entry.id), ["SHU-855", "SHU-856", "SHU-857"], "SHU-224: the refill 9 lanes stay where they were appended");
  // SHU-860 (one department of the candidate evaluation question bank, A-30),
  // SHU-861 (one invitation of a hiring request for staff, A-08) and SHU-862
  // (one applicant of a hiring request, A-08) are new read-only companion
  // pages, each adding one GET path to one existing handler. Nothing waits,
  // nothing adds a route, and no two queued cards share a path or a file an
  // open lane pull request changes.
  for (const id of ["SHU-855", "SHU-856", "SHU-857"]) assert.ok(!queued.includes(id), `SHU-224: landed ${id} is not dispatched again`);
  for (const [id, token, file, siblings] of [["SHU-860", "EVALDEPT_", "apps/gateway/src/reports/candidate-evaluations-http.ts", ["(SHU-861)", "(SHU-862)"]], ["SHU-861", "REQINVDET_", "apps/gateway/src/recruit/invitations-http.ts", ["(SHU-860)", "(SHU-862)"]], ["SHU-862", "REQAPPDET_", "apps/gateway/src/recruit/request-applications-http.ts", ["(SHU-860)", "(SHU-861)"]]]) {
    const lane = config.card_lanes.find((entry) => entry.id === id);
    assert.equal(lane.after, undefined, `SHU-224: ${id} waits on nothing`);
    assert.equal(lane.authorization_ref, id, `SHU-224: ${id}'s lane authorizes itself`);
    assert.deepEqual(lane.initial_build_paths, [...contracts[id].initial_build_paths], `SHU-224: ${id}'s lane matches its contract`);
    assert.deepEqual(lane.revision_paths, [...contracts[id].revision_paths], `SHU-224: ${id}'s revision paths match its contract`);
    assert.equal(contracts[id].workspace_mode, "repo", `SHU-224: ${id} builds in the whole tree`);
    assert.equal(contracts[id].initial_build_paths[0], file, `SHU-224: ${id} edits one product file`);
    assert.equal(contracts[id].initial_build_paths.filter((path) => path.startsWith("apps/gateway/src/")).length, 1, `SHU-224: ${id} edits only one source file`);
    assert.match(contracts[id].brief, new RegExp(`^Card ${id}:`), `SHU-224: ${id}'s brief names its own card`);
    assert.ok(contracts[id].brief.endsWith(contracts[id].acceptance), `SHU-224: ${id}'s brief ends with its acceptance`);
    assert.match(contracts[id].acceptance, new RegExp(`\\(1\\) ${token}SHOW`), `SHU-224: ${id}'s acceptance names its tests`);
    assert.ok(siblings.every((sibling) => contracts[id].brief.includes(sibling)), `SHU-224: ${id}'s sibling sentence names the cards beside it`);
    assert.doesNotMatch(contracts[id].brief, /git fetch|origin coordinator/, `SHU-224: ${id} never asks for the network`);
    assert.ok(!contracts[id].initial_build_paths.some((path) => path.startsWith("apps/gateway/src/routes/") || path.startsWith("apps/gateway/src/wiring/") || path.startsWith("packages/") || path.endsWith("routes-order.test.ts")), `SHU-224: ${id} adds no route, wiring or package change`);
    assert.ok(!contracts[id].initial_build_paths.some((path) => ["apps/gateway/src/recruit/requests-http.ts", "apps/gateway/src/recruit/pipeline-http.ts", "apps/gateway/src/recruit/checklist-http.ts", "apps/gateway/src/reports/campaigns-http.ts", "apps/gateway/src/access/company-registration.ts"].includes(path)), `SHU-224: ${id} stays off the files open lane pull requests change`);
    const item = contracts[id].acceptance.split(`(2) ${token}READONLY:`)[1].split("(3) ")[0];
    assert.match(item, /any method other than GET on the detail path, HEAD and POST included, is not matched and falls through exactly as at the bound head/, `SHU-224: ${id}'s other methods fall through as at the bound head`);
    assert.doesNotMatch(contracts[id].acceptance + contracts[id].brief, /may link to its page|an optional link/, `SHU-224: ${id}'s list link is required, not optional`);
  }
  // Each detail page is reachable from its list (GPT on #393, 7383689261).
  for (const [id, list] of [["SHU-860", "bank page"], ["SHU-861", "request invitations page"], ["SHU-862", "applicants page"]]) {
    assert.match(contracts[id].acceptance, new RegExp(`on the ${list} now links to its page .*the test pins that link on the ${list}`), `SHU-224: ${id}'s list links to its page, pinned`);
  }
  // The cards that share a handler with other mutation scripts keep their needles binding.
  assert.match(contracts["SHU-860"].brief, /keep every such needle binding exactly once: check with grep -n over apps\/gateway\/test\/\*-mutations\.mjs for every script that names candidate-evaluations-http/, "SHU-224: SHU-860 keeps the candidate evaluation mutation scripts' needles binding");
  assert.match(contracts["SHU-861"].brief, /keep every such needle binding exactly once: check with grep -n over apps\/gateway\/test\/\*-mutations\.mjs for every script that names invitations-http/, "SHU-224: SHU-861 keeps the invitation mutation scripts' needles binding");
  assert.match(contracts["SHU-860"].acceptance, /the handler adds no catch, error page or wiring of its own for this/, "SHU-224: SHU-860 adds no handler-local error behavior");
  // SHU-871 (one step of the request checklist, A-08), SHU-872 (one question
  // of the candidate evaluation question bank, A-30) and SHU-873 (one member of
  // a company's team, O-04) are new read-only companion pages, each adding one
  // GET path to one existing handler. Nothing waits, nothing adds a route, and
  // no two queued cards share a path or a file an open lane pull request changes.
  for (const id of ["SHU-860", "SHU-861", "SHU-862"]) assert.ok(!queued.includes(id), `SHU-224: landed ${id} is not dispatched again`);
  for (const [id, token, file, siblings] of [["SHU-871", "CHECKSTEP_", "apps/gateway/src/recruit/checklist-http.ts", ["(SHU-872)", "(SHU-873)"]], ["SHU-872", "EVALQ_", "apps/gateway/src/reports/candidate-evaluations-http.ts", ["(SHU-871)", "(SHU-873)"]], ["SHU-873", "TEAMMEM_", "apps/gateway/src/access/company-team.ts", ["(SHU-871)", "(SHU-872)"]]]) {
    const lane = config.card_lanes.find((entry) => entry.id === id);
    assert.equal(lane.after, undefined, `SHU-224: ${id} waits on nothing`);
    assert.equal(lane.authorization_ref, id, `SHU-224: ${id}'s lane authorizes itself`);
    assert.deepEqual(lane.initial_build_paths, [...contracts[id].initial_build_paths], `SHU-224: ${id}'s lane matches its contract`);
    assert.deepEqual(lane.revision_paths, [...contracts[id].revision_paths], `SHU-224: ${id}'s revision paths match its contract`);
    assert.equal(contracts[id].workspace_mode, "repo", `SHU-224: ${id} builds in the whole tree`);
    assert.equal(contracts[id].initial_build_paths[0], file, `SHU-224: ${id} edits one product file`);
    assert.equal(contracts[id].initial_build_paths.filter((path) => path.startsWith("apps/gateway/src/")).length, 1, `SHU-224: ${id} edits only one source file`);
    assert.match(contracts[id].brief, new RegExp(`^Card ${id}:`), `SHU-224: ${id}'s brief names its own card`);
    assert.ok(contracts[id].brief.endsWith(contracts[id].acceptance), `SHU-224: ${id}'s brief ends with its acceptance`);
    assert.match(contracts[id].acceptance, new RegExp(`\\(1\\) ${token}SHOW`), `SHU-224: ${id}'s acceptance names its tests`);
    assert.ok(siblings.every((sibling) => contracts[id].brief.includes(sibling)), `SHU-224: ${id}'s sibling sentence names the cards beside it`);
    assert.doesNotMatch(contracts[id].brief, /git fetch|origin coordinator/, `SHU-224: ${id} never asks for the network`);
    assert.ok(!contracts[id].initial_build_paths.some((path) => path.startsWith("apps/gateway/src/routes/") || path.startsWith("apps/gateway/src/wiring/") || path.startsWith("packages/") || path.endsWith("routes-order.test.ts")), `SHU-224: ${id} adds no route, wiring or package change`);
    assert.ok(!contracts[id].initial_build_paths.some((path) => ["apps/gateway/src/recruit/invitations-http.ts", "apps/gateway/src/reports/campaigns-http.ts", "apps/gateway/src/reports/id-cards-http.ts", "apps/gateway/src/access/admin-access.ts", "apps/gateway/src/billing/finance-bank-files-http.ts", "apps/gateway/src/comms/webhooks-http.ts"].includes(path) || path.startsWith("apps/gateway/src/work/")), `SHU-224: ${id} stays off the files open lane pull requests change`);
    const item = contracts[id].acceptance.split(`(2) ${token}READONLY:`)[1].split("(3) ")[0];
    assert.match(item, /any method other than GET on the detail path, HEAD and POST included, is not matched and falls through exactly as at the bound head/, `SHU-224: ${id}'s other methods fall through as at the bound head`);
    assert.doesNotMatch(contracts[id].acceptance + contracts[id].brief, /may link to its page|an optional link/, `SHU-224: ${id}'s list link is required, not optional`);
  }
  // Each detail page is reachable from its list (GPT on #393, 7383689261).
  for (const [id, list, verb] of [["SHU-871", "checklist page", "now links to its page"], ["SHU-872", "bank page", "now links to each question's page"], ["SHU-873", "team page", "now links to its page"]]) {
    assert.match(contracts[id].acceptance, new RegExp(`on the ${list} ${verb} .*the test pins that link on the ${list}|the ${list} ${verb} .*the test pins that link on the ${list}`), `SHU-224: ${id}'s list links to its page, pinned`);
  }
  // The cards that share a handler with other mutation scripts keep their needles binding.
  assert.match(contracts["SHU-871"].brief, /keep every such needle binding exactly once: check with grep -n over apps\/gateway\/test\/\*-mutations\.mjs for every script that names checklist-http/, "SHU-224: SHU-871 keeps the note detail mutation script's needles binding");
  assert.match(contracts["SHU-872"].brief, /keep every such needle binding exactly once: check with grep -n over apps\/gateway\/test\/\*-mutations\.mjs for every script that names candidate-evaluations-http/, "SHU-224: SHU-872 keeps the candidate evaluation mutation scripts' needles binding");
  assert.match(contracts["SHU-872"].brief, /Do not change list\(\) or the markup it writes/, "SHU-224: SHU-872 keeps the bank's question lists as they are");
  assert.match(contracts["SHU-872"].acceptance, /the handler adds no catch, error page or wiring of its own for this/, "SHU-224: SHU-872 adds no handler-local error behavior");
  assert.match(contracts["SHU-873"].acceptance, /the handler adds no catch, error page or wiring of its own for this/, "SHU-224: SHU-873 adds no handler-local error behavior");
  assert.match(contracts["SHU-873"].acceptance, /the detail path is an HTML page only and has no JSON form/, "SHU-224: SHU-873 has no JSON detail");
  // SHU-887 is the first synthetic acceptance card (GPT go on desk #393,
  // 7467668182): one new db test drives the account manager journey through
  // the real gateway and Postgres with the production role model. It is
  // test-only, so its one allowed path is that test and nothing else.
  assert.deepEqual(queued.slice(0, 3), ["SHU-871", "SHU-872", "SHU-873"], "SHU-224: the installed queue stays first and in order, so the install is an append (card-install keeps its stopped SHU-873 claim, which is passed over, never dispatched again)");
  assert.equal(queued.indexOf("SHU-887"), 3, "SHU-224: SHU-887 is the one appended card");
  {
    const id = "SHU-887", lane = config.card_lanes.find((entry) => entry.id === id), contract = contracts[id];
    assert.equal(lane.after, undefined, "SHU-224: SHU-887 waits on nothing");
    assert.equal(lane.authorization_ref, id, "SHU-224: SHU-887's lane authorizes itself");
    assert.deepEqual(contract.initial_build_paths, ["packages/db/test/postgres-account-manager-acceptance.test.ts"], "SHU-224: SHU-887 adds exactly one db test file");
    assert.deepEqual(lane.initial_build_paths, [...contract.initial_build_paths], "SHU-224: SHU-887's lane matches its contract");
    assert.deepEqual(lane.revision_paths, [...contract.revision_paths], "SHU-224: SHU-887's revision paths match its contract");
    assert.deepEqual(contract.revision_paths, contract.initial_build_paths, "SHU-224: SHU-887's revision may not widen its path");
    assert.equal(contract.workspace_mode, "repo", "SHU-224: SHU-887 builds in the whole tree");
    assert.match(contract.brief, /^Card SHU-887:/, "SHU-224: SHU-887's brief names its own card");
    assert.ok(contract.brief.endsWith(contract.acceptance), "SHU-224: SHU-887's brief ends with its acceptance");
    for (const token of ["PREVIEW_STORES_NOTHING", "CONFIRM_ONCE", "DIRECTORY_ME", "DENIED_SCOPE", "STALE", "ORIGIN", "INELIGIBLE"]) assert.match(contract.acceptance, new RegExp(`\\(\\d\\) AMACCEPT_${token}:`), `SHU-224: SHU-887 names AMACCEPT_${token}`);
    assert.match(contract.acceptance, /a successful preview stores nothing/, "SHU-224: SHU-887 proves a preview stores nothing");
    assert.match(contract.acceptance, /exactly one organization_account_managers row, naming the chosen staff member, and exactly one new organization_account_manager_events row/, "SHU-224: SHU-887 proves one assignment and one history entry");
    assert.match(contract.acceptance, /a principal holding role admin, scope subtree, on a different company that is neither the fixture company nor one of its ancestors/, "SHU-224: SHU-887's denied case is privileged but out of scope under the real role model");
    assert.match(contract.acceptance, /operator-admin semantics are untouched/, "SHU-224: SHU-887 keeps operator-admin semantics");
    for (const token of ["DENIED_SCOPE", "STALE", "ORIGIN", "INELIGIBLE"]) assert.match(contract.acceptance.split(`AMACCEPT_${token}:`)[1].split(/\(\d\) AMACCEPT_|Every fixture is isolated/)[0], /read (?:immediately )?before .* deep-equals/, `SHU-224: SHU-887's ${token} refusal compares stored state before and after`);
    assert.match(contract.acceptance, /Every fixture is isolated/, "SHU-224: SHU-887 keeps fixtures isolated");
    const isolation = contract.acceptance.split("Every fixture is isolated")[1];
    assert.match(isolation, /^, with one named exemption: the operator organization is the pre-existing operator organization id from DEFAULT_OPERATOR_ORG_IDS, used as it is and never given a suffix/, "SHU-224: SHU-887 exempts only the pre-existing operator organization from the randomUUID rule");
    assert.match(isolation, /never updates, renames or deletes it/, "SHU-224: SHU-887 never changes the operator organization row");
    assert.match(isolation, /Every organization the test creates \(the fixture company and any other\) and every principal carries a fresh randomUUID suffix/, "SHU-224: SHU-887 requires unique ids for every created organization and principal");
    assert.doesNotMatch(isolation, /every organization and principal id carries/, "SHU-224: SHU-887 no longer demands a suffix on the fixed operator organization");
    assert.match(contract.brief, /names the candidate revision, the full SHA of the commit the tests ran at, and names the main base separately/, "SHU-224: SHU-887 pins the candidate revision and the main base separately");
    assert.match(contract.brief, /a real browser or device check of the form and the operator's release sign-off/, "SHU-224: SHU-887 leaves the browser check and release sign-off as evidence still needed");
    assert.match(contract.brief, /No bulk-read change/, "SHU-224: SHU-887 changes no bulk read");
    assert.match(contract.brief, /the defect becomes its own fix card/, "SHU-224: SHU-887 sends a source fix to its own card");
    assert.doesNotMatch(contract.brief.replace(/Never call the result verified, a verified release or release-ready|Never the word verified for this evidence/g, ""), /\bverified\b/i, "SHU-224: SHU-887 never calls its evidence verified");
    assert.doesNotMatch(contract.brief, /git fetch|origin coordinator/, "SHU-224: SHU-887 never asks for the network");
  }
  // SHU-901 re-cuts SHU-887: same journey, same seven cases, same one path;
  // the suite reuses the database's one root admin (one_root_admin_grant,
  // migration 0002) instead of inserting a root admin grant per case.
  assert.equal(queued.indexOf("SHU-901"), 4, "SHU-224: SHU-901 is appended after the installed queue");
  {
    const id = "SHU-901", lane = config.card_lanes.find((entry) => entry.id === id), contract = contracts[id], old = contracts["SHU-887"];
    assert.equal(lane.after, undefined, "SHU-224: SHU-901 waits on nothing");
    assert.equal(lane.authorization_ref, id, "SHU-224: SHU-901's lane authorizes itself");
    assert.deepEqual(contract.initial_build_paths, old.initial_build_paths, "SHU-224: SHU-901 keeps SHU-887's one db test file");
    assert.deepEqual(contract.revision_paths, contract.initial_build_paths, "SHU-224: SHU-901's revision may not widen its path");
    assert.deepEqual(lane.initial_build_paths, [...contract.initial_build_paths], "SHU-224: SHU-901's lane matches its contract");
    assert.deepEqual(lane.revision_paths, [...contract.revision_paths], "SHU-224: SHU-901's revision paths match its contract");
    assert.equal(contract.workspace_mode, "repo", "SHU-224: SHU-901 builds in the whole tree");
    assert.match(contract.brief, /^Card SHU-901:/, "SHU-224: SHU-901's brief names its own card");
    assert.ok(contract.brief.endsWith(contract.acceptance), "SHU-224: SHU-901's brief ends with its acceptance");
    for (const token of ["PREVIEW_STORES_NOTHING", "CONFIRM_ONCE", "DIRECTORY_ME", "DENIED_SCOPE", "STALE", "ORIGIN", "INELIGIBLE"]) assert.match(contract.acceptance, new RegExp(`\\(\\d\\) AMACCEPT_${token}:`), `SHU-224: SHU-901 names AMACCEPT_${token}`);
    assert.match(contract.acceptance, /the database's one root admin: the principal holding role admin, scope subtree, on the operator organization in DEFAULT_OPERATOR_ORG_IDS; the grants table allows exactly one such row, the one_root_admin_grant index, so the suite reuses the principal that already holds it/, "SHU-224: SHU-901 reuses the one root admin");
    assert.match(contract.acceptance, /the test never inserts a second root admin grant and never deletes, revokes or changes an existing grant/, "SHU-224: SHU-901 never adds a second root admin or changes a grant");
    assert.doesNotMatch(contract.acceptance, /is a new row for a fresh principal/, "SHU-224: SHU-901 drops the per-case root admin grant");
    assert.doesNotMatch(contract.brief, /beyond inserting the fixture's own/, "SHU-224: SHU-901's guard matches the reused admin");
    assert.equal(contract.acceptance.split("Every fixture is isolated")[0].replace(/\(the database's one root admin:[^)]*\)/, ""), old.acceptance.split("Every fixture is isolated")[0].replace(/\(a principal whose only grant is role admin[^)]*\)/, ""), "SHU-224: SHU-901 keeps SHU-887's seven cases word for word apart from the operator admin");
    assert.doesNotMatch(contract.brief.replace(/Never call the result verified, a verified release or release-ready|Never the word verified for this evidence/g, ""), /\bverified\b/i, "SHU-224: SHU-901 never calls its evidence verified");
  }
  // SHU-904 (company admin status journey, A-06) and SHU-905 (reference
  // data journey, A-07) follow the landed SHU-901: each adds one db test,
  // reuses the database's one root admin and changes no source.
  for (const [id, file, prefix, tokens] of [
    ["SHU-904", "packages/db/test/postgres-company-admin-status-acceptance.test.ts", "COADMIN_ACCEPT", ["PREVIEW_STORES_NOTHING", "CONFIRM_ONCE", "STAFF_LIMIT", "DENIED_SCOPE", "STALE", "ORIGIN"]],
    ["SHU-905", "packages/db/test/postgres-reference-data-acceptance.test.ts", "REFDATA_ACCEPT", ["ADD_PREVIEW_STORES_NOTHING", "ADD_CONFIRM_ONCE", "CHANGE_REMOVE", "DENIED", "STALE", "ORIGIN"]],
    ["SHU-911", "packages/db/test/postgres-staff-leave-acceptance.test.ts", "LEAVE_ACCEPT", ["FILE", "APPROVE", "WITHDRAW_AND_STALE", "INVALID", "DENIED", "ORIGIN"]],
    ["SHU-912", "packages/db/test/postgres-campaigns-acceptance.test.ts", "CAMPAIGN_ACCEPT", ["CREATE", "EDIT_RETIRE", "DUPLICATE", "INVALID", "DENIED", "ORIGIN"]],
    ["SHU-916", "packages/db/test/postgres-staff-expenses-acceptance.test.ts", "EXPENSE_ACCEPT", ["CLAIM", "INVALID", "EDIT_AND_STALE", "DECIDE", "DENIED", "ORIGIN"]],
    ["SHU-917", "packages/db/test/postgres-company-notes-acceptance.test.ts", "NOTES_ACCEPT", ["PREVIEW_STORES_NOTHING", "CONFIRM_ONCE", "OPERATOR_STAFF", "INVALID", "DENIED", "ORIGIN"]],
    ["SHU-923", "packages/db/test/postgres-company-edit-acceptance.test.ts", "EDIT_ACCEPT", ["PREVIEW_STORES_NOTHING", "CONFIRM_ONCE", "STALE", "INVALID", "DENIED", "ORIGIN"]],
    ["SHU-924", "packages/db/test/postgres-company-stores-acceptance.test.ts", "STORES_ACCEPT", ["CREATE", "UPDATE", "REMOVE", "INVALID", "DENIED", "ORIGIN"]],
    ["SHU-930", "packages/db/test/postgres-bank-details-acceptance.test.ts", "BANK_ACCEPT", ["ADD", "CHANGE_ONCE", "STALE", "INVALID", "DENIED", "ORIGIN"]],
    ["SHU-931", "packages/db/test/postgres-person-lifecycle-acceptance.test.ts", "LIFECYCLE_ACCEPT", ["WARN", "CORRECT_AND_STALE", "TAG_REMOVE", "INVALID", "DENIED", "ORIGIN"]],
    ["SHU-944", "packages/db/test/postgres-civil-id-acceptance.test.ts", "CIVIL_ACCEPT", ["ADD", "CHANGE_ONCE", "DUPLICATE", "INVALID", "DENIED", "ORIGIN"]],
    ["SHU-945", "packages/db/test/postgres-company-directory-acceptance.test.ts", "DIRECTORY_ACCEPT", ["SEARCH", "FILTERS", "COMPANY_ADMIN", "EXPORT", "INVALID", "DENIED"]],
    ["SHU-946", "packages/db/test/postgres-company-overview-acceptance.test.ts", "OVERVIEW_ACCEPT", ["OWNER", "RECRUITER", "STAFF", "ROLE", "INVALID", "DENIED"]],
  ]) {
    const lane = config.card_lanes.find((entry) => entry.id === id), contract = contracts[id];
    assert.equal(lane.after, undefined, `SHU-224: ${id} waits on nothing`);
    assert.equal(lane.authorization_ref, id, `SHU-224: ${id}'s lane authorizes itself`);
    assert.deepEqual(contract.initial_build_paths, [file], `SHU-224: ${id} adds one db test file`);
    assert.deepEqual(contract.revision_paths, contract.initial_build_paths, `SHU-224: ${id}'s revision may not widen its path`);
    assert.deepEqual(lane.initial_build_paths, [...contract.initial_build_paths], `SHU-224: ${id}'s lane matches its contract`);
    assert.deepEqual(lane.revision_paths, [...contract.revision_paths], `SHU-224: ${id}'s revision paths match its contract`);
    assert.equal(contract.workspace_mode, "repo", `SHU-224: ${id} builds in the whole tree`);
    assert.match(contract.brief, new RegExp(`^Card ${id}:`), `SHU-224: ${id}'s brief names its own card`);
    assert.ok(contract.brief.endsWith(contract.acceptance), `SHU-224: ${id}'s brief ends with its acceptance`);
    for (const token of tokens) assert.match(contract.acceptance, new RegExp(`\\(\\d\\) ${prefix}_${token}:`), `SHU-224: ${id} names ${prefix}_${token}`);
    assert.match(contract.acceptance, /the database's one root admin: the principal holding role admin, scope subtree, on the operator organization in DEFAULT_OPERATOR_ORG_IDS; the grants table allows exactly one such row, the one_root_admin_grant index/, `SHU-224: ${id} reuses the database's one root admin`);
    assert.match(contract.acceptance, /the test never inserts a second root admin grant and never deletes, revokes or changes an existing grant/, `SHU-224: ${id} never adds a second root admin or changes a grant`);
    assert.match(contract.acceptance, /The root admin lookup is fail-closed: .*if that slot is held at any scope other than subtree, the suite fails in before\(\), before writing any fixture/, `SHU-224: ${id} fails closed on a root admin slot held at another scope`);
    assert.match(contract.brief, /the defect becomes its own fix card/, `SHU-224: ${id} sends a source fix to its own card`);
    assert.doesNotMatch(contract.acceptance.replace(/never the staff member of \(3\)/g, ""), /\b(?:staff member|principal|org-owner|outsider|session) of \(\d\)/, `SHU-224: ${id} never reuses another case's principal or session (every fixture is fresh in every case; only the root admin and the operator organization are shared)`);
    assert.match(contract.brief, /names the candidate revision, the full SHA of the commit the tests ran at, and names the main base separately/, `SHU-224: ${id} pins the candidate revision and the main base separately`);
    assert.doesNotMatch(contract.brief.replace(/Never call the result verified, a verified release or release-ready|Never the word verified for this evidence/g, ""), /\bverified\b/i, `SHU-224: ${id} never calls its evidence verified`);
    assert.doesNotMatch(contract.brief, /git fetch|origin coordinator/, `SHU-224: ${id} never asks for the network`);
  }
  // SHU-911 (staff leave, A-14), SHU-912 (marketing campaigns, A-22),
  // SHU-916 (staff expenses, A-14), SHU-917 (company notes, O-06),
  // SHU-923 (company details edit, O-03), SHU-924 (company stores, O-05),
  // SHU-930 (candidate bank details, C-15), SHU-931 (staff warnings and
  // tags, A-02), SHU-944 (a person's civil ID, C-05), SHU-945 (staff company
  // directory, A-05) and SHU-946 (company overview, O-02)
  // carry no exemption: no case may name another case's principal, staff
  // member, company, session or record, and every case makes its own.
  for (const [id, prefix] of [["SHU-911", "LEAVE_ACCEPT"], ["SHU-912", "CAMPAIGN_ACCEPT"], ["SHU-916", "EXPENSE_ACCEPT"], ["SHU-917", "NOTES_ACCEPT"], ["SHU-923", "EDIT_ACCEPT"], ["SHU-924", "STORES_ACCEPT"], ["SHU-930", "BANK_ACCEPT"], ["SHU-931", "LIFECYCLE_ACCEPT"], ["SHU-944", "CIVIL_ACCEPT"], ["SHU-945", "DIRECTORY_ACCEPT"], ["SHU-946", "OVERVIEW_ACCEPT"]]) {
    const acceptance = contracts[id].acceptance;
    assert.doesNotMatch(acceptance, /\b(?:staff member|principal|org-owner|outsider|session|company|admin|leave|campaign|record) of \(\d\)/, `SHU-224: ${id} never reuses another case's fixture, not even with a "never" exemption`);
    const cases = acceptance.split(new RegExp(`\\(\\d\\) ${prefix}_`)).slice(1);
    assert.equal(cases.length, 6, `SHU-224: ${id} has six cases`);
    for (const [n, text] of cases.entries()) assert.match(text, /\bin this case\b/, `SHU-224: ${id}'s case (${n + 1}) makes its own fixtures in that case`);
    assert.match(acceptance, /Every fixture is fresh in every case: each case creates its own randomUUID-suffixed principals, companies, sessions and records and never reuses a principal, company, session or record made in another case/, `SHU-224: ${id} makes every fixture fresh in every case`);
    assert.match(acceptance, /a fresh zero-grant principal \(no grant at all\) that is separate from the principal or record the request targets/, `SHU-224: ${id} refuses a fresh zero-grant caller separate from the target`);
    assert.match(acceptance, /each refusal pins its status and its text, and the test's own rows, read with plain SELECTs filtered to its own ids before the refused request, deep-equal the same read after it/, `SHU-224: ${id} pins each refusal's status and unchanged state`);
    assert.match(acceptance, /no assertion depends on how many children root has/, `SHU-224: ${id} never assumes root's child count`);
    assert.match(acceptance, /every request goes through createGatewayServer over HTTP with a real cookie session stored through PostgresLoginStore.*every form posted is copied from the page that rendered it/, `SHU-224: ${id} drives the real gateway with real sessions and rendered forms`);
    assert.match(acceptance, /the rootAdmin\(\) lookup of packages\/db\/test\/postgres-work-staff-requests\.test\.ts plus the scope check below/, `SHU-224: ${id} reuses the one root admin the staff requests test finds`);
    assert.doesNotMatch(acceptance.replace(/Never call the result verified, a verified release or release-ready/g, ""), /\bverified\b/i, `SHU-224: ${id}'s acceptance never calls its evidence verified`);
  }
  assert.match(contracts["SHU-911"].acceptance, /WORK_LANE_ENABLED: "true" and a synthetic SAFE_WRITE_SIGNING_KEY/, "SHU-224: SHU-911 switches the work lane on with a synthetic signing key");
  assert.match(contracts["SHU-916"].acceptance, /WORK_LANE_ENABLED: "true" and a synthetic SAFE_WRITE_SIGNING_KEY/, "SHU-224: SHU-916 switches the work lane on with a synthetic signing key");
  assert.match(contracts["SHU-917"].acceptance, /carries a synthetic SAFE_WRITE_SIGNING_KEY \(base64 of 32 bytes\); without it the notes page answers 503/, "SHU-224: SHU-917 signs its notes with a synthetic key");
  assert.match(contracts["SHU-923"].acceptance, /carries a synthetic SAFE_WRITE_SIGNING_KEY \(base64 of 32 bytes\); without it the edit forms are disabled/, "SHU-224: SHU-923 signs its edits with a synthetic key");
  assert.match(contracts["SHU-924"].acceptance, /\(5\) STORES_ACCEPT_DENIED:.*a fresh recruiter of that company \(role recruiter, scope self, on it\) opens the stores page .* with 200 but its create, update and remove each answer 404/, "SHU-224: SHU-924's recruiters read but never write");
  assert.match(contracts["SHU-930"].acceptance, /carries the same synthetic values as the landed acceptance tests and a synthetic SAFE_WRITE_SIGNING_KEY \(base64 of 32 bytes\); without it \/profile\/bank answers 404/, "SHU-224: SHU-930 signs its bank details with a synthetic key");
  assert.match(contracts["SHU-930"].acceptance, /the full IBAN appears nowhere in either page, and after the review the candidate's candidate_bank_details and audit rows .* deep-equal the read before it: a review stores nothing/, "SHU-224: SHU-930's review masks the IBAN and stores nothing");
  assert.match(contracts["SHU-930"].acceptance, /a refused origin never uses up the review/, "SHU-224: SHU-930's refused origin leaves the review usable");
  assert.match(contracts["SHU-931"].acceptance, /the second's is not..*no person_warning_notices or email_outbox row/, "SHU-224: SHU-931 queues a notice only for a confirmed address");
  assert.match(contracts["SHU-944"].acceptance, /wireProfile reads CIVIL_ID_ENCRYPTION_KEY from process\.env.*after\(\) restores the previous value/, "SHU-224: SHU-944 sets and restores its civil ID key");
  assert.match(contracts["SHU-944"].acceptance, /immediately before the post that uses them, so a run that crosses Kuwait midnight/, "SHU-224: SHU-944 reads the Kuwait date around each dated post");
  assert.match(contracts["SHU-944"].acceptance, /a refused origin never records the submission/, "SHU-224: SHU-944's refused origin leaves the save usable");
  assert.match(contracts["SHU-945"].acceptance, /adds exactly one exports row for that principal with outcome refused_authorization/, "SHU-224: SHU-945 pins the refused export's row");
  assert.match(contracts["SHU-945"].acceptance, /A second fresh operator staff member created in this case, with its own session, gets 404 on GET of that same link/, "SHU-224: SHU-945's download is bound to its requester");
  assert.match(contracts["SHU-946"].acceptance, /\(6\) OVERVIEW_ACCEPT_DENIED:.*each get 404 with 'This profile isn’t available\.'/, "SHU-224: SHU-946 refuses callers without a role there with 404");
  assert.match(contracts["SHU-931"].acceptance, /\(5\) LIFECYCLE_ACCEPT_DENIED:.*the person themself, a fresh principal whose only grant is role staff, scope self, on root, and a fresh company admin .* each get 404/, "SHU-224: SHU-931 refuses everyone but operator staff with 404");
  assert.match(contracts["SHU-912"].acceptance, /\(5\) CAMPAIGN_ACCEPT_DENIED:.*404 with the 'Not found' page, never 401 or 403/, "SHU-224: SHU-912's outsiders get 404, not 401 or 403");
  assert.match(contracts["SHU-912"].acceptance, /\(6\) CAMPAIGN_ACCEPT_ORIGIN: the staff check runs before the origin check, so this case uses a fresh operator staff member/, "SHU-224: SHU-912's origin case needs a staff session");
  assert.match(contracts["SHU-905"].acceptance, /\(4\) REFDATA_ACCEPT_DENIED:.*a fresh operator staff member created in this case \(a fresh principal whose only grant is role staff, scope self, on the operator organization, with its own fresh session, never the staff member of \(3\)\) replaying the root admin's rendered intent/, "SHU-224: SHU-905's denied case creates its own operator staff member");
  assert.deepEqual(queued, ["SHU-871", "SHU-872", "SHU-873", "SHU-887", "SHU-901", "SHU-904", "SHU-905", "SHU-911", "SHU-912", "SHU-916", "SHU-917", "SHU-923", "SHU-924", "SHU-930", "SHU-931", "SHU-944", "SHU-945", "SHU-946"]);
  assert.deepEqual(config.card_lanes.slice(-14, -13).map((entry) => entry.id), ["SHU-901"], "SHU-224: the refill 13 lane stays where it was appended");
  assert.deepEqual(config.card_lanes.slice(-13, -11).map((entry) => entry.id), ["SHU-904", "SHU-905"], "SHU-224: the refill 14 lanes stay where they were appended");
  assert.deepEqual(config.card_lanes.slice(-11, -9).map((entry) => entry.id), ["SHU-911", "SHU-912"], "SHU-224: the refill 15 lanes stay where they were appended");
  assert.deepEqual(config.card_lanes.slice(-9, -7).map((entry) => entry.id), ["SHU-916", "SHU-917"], "SHU-224: the refill 16 lanes stay where they were appended");
  assert.deepEqual(config.card_lanes.slice(-7, -5).map((entry) => entry.id), ["SHU-923", "SHU-924"], "SHU-224: the refill 17 lanes stay where they were appended");
  assert.deepEqual(config.card_lanes.slice(-5, -3).map((entry) => entry.id), ["SHU-930", "SHU-931"], "SHU-224: the refill 18 lanes stay where they were appended");
  assert.deepEqual(config.card_lanes.slice(-3).map((entry) => entry.id), ["SHU-944", "SHU-945", "SHU-946"], "SHU-224: the refill 19 lanes are appended last");
  assert.deepEqual(config.card_lanes.slice(-15, -14).map((entry) => entry.id), ["SHU-887"], "SHU-224: the refill 12 lane stays where it was appended");
  assert.deepEqual(config.card_lanes.slice(-18, -15).map((entry) => entry.id), ["SHU-871", "SHU-872", "SHU-873"], "SHU-224: the refill 11 lanes stay where they were appended");
  assert.deepEqual(config.card_lanes.slice(-21, -18).map((entry) => entry.id), ["SHU-860", "SHU-861", "SHU-862"], "SHU-224: the refill 10 lanes stay where they were appended");
  assert.match(contracts["SHU-749"].acceptance, /\(2\) ORGCON_COMPANY_TERMS: the page shows only the company's side of each contract/, "SHU-224: SHU-749's page shows only the company's terms");
  assert.equal(contracts["SHU-641"].brief, contracts["SHU-636"].brief.replace(/\bSHU-(635|636)\b/g, (id) => ({ "SHU-635": "SHU-640", "SHU-636": "SHU-641" })[id]).replace(contracts["SHU-636"].acceptance.replace(/\bSHU-(635|636)\b/g, (id) => ({ "SHU-635": "SHU-640", "SHU-636": "SHU-641" })[id]), contracts["SHU-641"].acceptance), "SHU-224: SHU-641's brief is SHU-636's with only the ids and the re-queue sentence changed");
  assert.doesNotMatch(contracts["SHU-581"].brief + contracts["SHU-581"].acceptance, /waits on SHU-576/, "SHU-224: SHU-581 does not wait on the landed rules card");
  // SHU-564 is appended after SHU-563 and waits on nothing.
  assert.equal(after("SHU-564"), undefined, "SHU-224: SHU-564 waits on nothing");
  const lane564 = config.card_lanes.find((entry) => entry.id === "SHU-564");
  assert.deepEqual(lane564.initial_build_paths, [...contracts["SHU-564"].initial_build_paths], "SHU-224: SHU-564's lane matches its contract");
  assert.deepEqual(lane564.revision_paths, [...contracts["SHU-564"].revision_paths], "SHU-224: SHU-564's revision paths match its contract");
  assert.deepEqual([...lane564.initial_build_paths], ["apps/gateway/src/documents-actions-http.ts", "apps/gateway/test/documents-actions-http.test.ts", "apps/gateway/test/documents-actions-mutations.mjs"], "SHU-224: SHU-564 changes only the document actions and their tests");
  assert.match(contracts["SHU-564"].brief, /^Card SHU-564:/, "SHU-224: SHU-564's brief names its own card");
  assert.match(contracts["SHU-564"].brief, /\n- apps\/gateway\/test\/documents-actions-mutations\.mjs\n\nOut of scope:/, "SHU-224: SHU-564's brief lists its paths one per line");
  assert.match(contracts["SHU-564"].brief, /\n- Before you finish, run git status and compare every changed or added file with your paths[^\n]*\n\nFinish with/, "SHU-224: SHU-564 keeps the path self-check last");
  assert.equal(config.max_dispatch, 1, "SHU-224: one card, one slot");
});

test("SHU-224: every step of the committed queue narrows to one armed card that resolveDispatchScope accepts", async () => {
  const { planRun } = await import("../service/card-run.mjs");
  const { narrowQueueScope } = await import("../single-run-activation.mjs");
  const config = JSON.parse(fs.readFileSync(new URL("../config.json", import.meta.url), "utf8"));
  const queue = config.dispatch_scope.issue_ids;
  assert.ok(queue.length > 1);
  assert.equal(resolveDispatchScope(config).valid, false, "SHU-224: the queue as committed, with no armed card, scopes nothing");
  const file = (text) => ({ lstat: () => ({ isSymbolicLink: () => false, isFile: () => true, mode: 0o600 }), readFile: () => text });
  for (const id of queue) {
    const record = planRun({ config, revision: "a".repeat(40), now: new Date("2026-11-05T13:30:00.000Z"), cardId: id }).record;
    const narrowed = narrowQueueScope(config, "/isolated/activation", file(JSON.stringify(record)));
    const scope = resolveDispatchScope(narrowed);
    assert.equal(scope.valid, true, `SHU-224: ${id} narrows to a valid scope`);
    assert.deepEqual([...scope.issueIds], [id], `SHU-224: ${id} narrows to itself alone`);
  }
});

test("SHU-224 MUTATIONS: selection, shape, and receipt-scope bypasses are killed", () => {
  const mutations = [
    {
      name: "selection scope ignored",
      from: "if (scope.configured && !scope.issueIds.has(issue.id)) {",
      to: "if (false) { // SHU-224-MUTATION-SELECTION",
      assertion: `
        const ready = [
          { id: "SHU-90", priority: "Urgent", requested_worker: "codex-builder" },
          { id: "SHU-140", priority: "Low", requested_worker: "codex-builder" },
        ];
        assert.equal(mod.selectNextReservation({ ready, config, receipts: [] }).candidate?.id, "SHU-140",
          "scope prevents a higher-priority real card");
      `,
      failure: /scope prevents a higher-priority real card/,
    },
    {
      name: "ambiguous scope accepted",
      from: "if (!Array.isArray(raw.issue_ids) || raw.issue_ids.length !== 1) {",
      to: "if (!Array.isArray(raw.issue_ids)) { // SHU-224-MUTATION-AMBIGUOUS",
      assertion: `
        assert.equal(mod.resolveDispatchScope({ dispatch_scope: { issue_ids: ["SHU-140", "SHU-90"] } }).valid, false,
          "ambiguous scope fails closed");
      `,
      failure: /ambiguous scope fails closed/,
    },
    {
      name: "receipt scope ignored",
      from: "return receipts.filter((receipt) => receipt && dispatchScopeAllows(scope, receipt.issue_id));",
      to: "return receipts.filter((receipt) => receipt); // SHU-224-MUTATION-RECEIPTS",
      assertion: `
        const receipts = [{ issue_id: "SHU-90" }, { issue_id: "SHU-140" }];
        assert.deepEqual(mod.receiptsWithinDispatchScope(receipts, config).map((r) => r.issue_id), ["SHU-140"],
          "successor backfill excludes real-card receipts");
      `,
      failure: /successor backfill excludes real-card receipts/,
    },
    {
      name: "lifecycle incorrectly scoped",
      from: "  if (cardWorkers(config) === 1 || !scope.configured) return present;",
      to: "  return receiptsWithinDispatchScope(receipts, config); // SHU-224-MUTATION-LIFECYCLE-SCOPE",
      assertion: `
        const receipts = [{ issue_id: "SHU-90", stage: "RUNNING" }, { issue_id: "SHU-140", stage: "RUNNING" }];
        assert.deepEqual(mod.receiptsForLifecycle(receipts, config).map((r) => r.issue_id), ["SHU-90", "SHU-140"],
          "capacity-consuming receipts remain lifecycle-reconcilable");
      `,
      failure: /capacity-consuming receipts remain lifecycle-reconcilable/,
    },
    {
      name: "lifecycle unscoped with two card workers",
      from: "  return present.filter((receipt) => dispatchScopeAllows(scope, receipt.issue_id));",
      to: "  return present; // SHU-224-MUTATION-WORKER-LIFECYCLE",
      assertion: `
        const receipts = [{ issue_id: "SHU-90", stage: "RUNNING" }, { issue_id: "SHU-140", stage: "RUNNING" }];
        assert.deepEqual(mod.receiptsForLifecycle(receipts, { ...config, workers: { max: 2 } }).map((r) => r.issue_id), ["SHU-140"],
          "a card worker reconciles only its own card's receipts");
      `,
      failure: /a card worker reconciles only its own card's receipts/,
    },
  ];

  for (const mutation of mutations) {
    const tmp = fs.mkdtempSync(join(tmpdir(), "shu224-mutant-"));
    try {
      fs.cpSync(COORDINATOR_DIR, tmp, { recursive: true });
      const target = join(tmp, "reconcile.mjs");
      const source = fs.readFileSync(target, "utf8");
      assert.ok(source.includes(mutation.from), `${mutation.name}: source marker exists`);
      const mutated = source.replace(mutation.from, mutation.to);
      assert.notEqual(mutated, source, `${mutation.name}: mutation landed`);
      fs.writeFileSync(target, mutated);

      const probePath = join(tmp, "shu224-mutant-guard.mjs");
      fs.writeFileSync(probePath, `
        import assert from "node:assert/strict";
        import * as mod from ${JSON.stringify(pathToFileURL(target).href)};
        const config = { max_dispatch: 1, adapter_pause_map: {}, dispatch_scope: { issue_ids: ["SHU-140"] } };
        ${mutation.assertion}
      `);
      const child = spawnSync(process.execPath, [probePath], { encoding: "utf8", timeout: 30000 });
      assert.notEqual(child.status, 0, `${mutation.name}: guard must fail\n${child.stdout}\n${child.stderr}`);
      assert.match(`${child.stdout}\n${child.stderr}`, mutation.failure, `${mutation.name}: named assertion failed`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

// 23 Nov 11:01:26Z journal: an idle tick between queued cards printed
// dispatch_scope=INVALID. A committed card queue with no armed card denies all
// dispatch by design (narrowQueueScope); the report now names the queue instead
// of calling a valid config broken. A malformed queue still reads INVALID.
async function dryRunScopeLine(dispatchScope) {
  const committed = JSON.parse(fs.readFileSync(join(COORDINATOR_DIR, "config.json"), "utf8"));
  const dir = fs.mkdtempSync(join(tmpdir(), "shu224-queue-line-"));
  try {
    const configPath = join(dir, "config.json");
    fs.writeFileSync(configPath, JSON.stringify({ ...committed, dispatch_scope: dispatchScope }));
    const out = [];
    const fetchImpl = async (_url, options) => {
      const { query } = JSON.parse(options.body);
      if (query.includes("CoordinatorIssues")) {
        return { ok: true, status: 200, json: async () => ({ data: { issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } }) };
      }
      return { ok: true, status: 200, json: async () => ({ data: {} }) };
    };
    const exit = await main([], { LINEAR_API_TOKEN: "synthetic-token" }, {
      configPath, fetchImpl, fetchDurable: false, openPRsOverride: [], skipActivationPreflight: true, receipts: [],
      stdout: (line) => out.push(line),
    });
    return { exit, line: out.join("\n").split("\n").find((l) => l.startsWith("dispatch_scope=")) ?? "" };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("card queue with no armed card: the report names the queue, not INVALID; a malformed queue still reads INVALID", async () => {
  const committed = JSON.parse(fs.readFileSync(join(COORDINATOR_DIR, "config.json"), "utf8"));
  const { cardQueue } = await import("../single-run-activation.mjs");
  const ids = (committed.card_lanes ?? []).map((lane) => lane.id);
  let pair = null;
  for (let i = 0; i + 1 < ids.length && !pair; i += 1) {
    const candidate = [ids[i], ids[i + 1]];
    const q = cardQueue({ ...committed, dispatch_scope: { issue_ids: candidate } });
    if (q.queue && q.ok) pair = candidate;
  }
  assert.ok(pair, "the committed config holds two queueable card lanes");
  const queued = await dryRunScopeLine({ issue_ids: pair });
  assert.equal(queued.exit, 0);
  assert.equal(queued.line, `dispatch_scope=queue(${pair.join(",")}) — no card armed, nothing dispatches`);
  // Behaviour unchanged: the unnarrowed queue still resolves invalid and selects nothing.
  assert.equal(resolveDispatchScope({ dispatch_scope: { issue_ids: pair } }).valid, false);
  const malformed = await dryRunScopeLine({ issue_ids: [pair[0], pair[0]] });
  assert.match(malformed.line, /^dispatch_scope=INVALID \(/);
});

test("SHU-224: SHU-855's prerequisite PR 864 is on the base: the recruiter detail mutation script binds the isStaff needle SHU-855 relies on", async () => {
  const { CARD_CONTRACTS: contracts } = await import("../card-contracts.mjs");
  assert.match(contracts["SHU-855"].brief, /Prerequisite: this card needs PR #864 on its base\. With #864, apps\/gateway\/test\/statistics-recruiter-detail-mutations\.mjs binds its "skip detail isStaff" mutant to the needle !person \|\| !allowed \|\|\. Check this first, before any edit: if the script at the bound head still has the old needle !allowed \|\| \(path === FIRING_HIT_MAP_PATH, stop/, "SHU-224: SHU-855's brief names its #864 prerequisite and stops on the old needle");
  assert.match(contracts["SHU-855"].brief, /Any change to the FIRING path condition must keep every needle in apps\/gateway\/test\/\*-mutations\.mjs binding exactly once, verified by rebuilding and running those scripts\./, "SHU-224: SHU-855 keeps every mutation needle binding");
  const script = fs.readFileSync(new URL("../../../apps/gateway/test/statistics-recruiter-detail-mutations.mjs", import.meta.url), "utf8");
  assert.ok(script.includes('"!person || !allowed ||"'), "SHU-224: prerequisite #864 is not on the base: apps/gateway/test/statistics-recruiter-detail-mutations.mjs must bind its skip detail isStaff mutant to \"!person || !allowed ||\" (not the old \"!allowed || (path === FIRING_HIT_MAP_PATH\") before SHU-855 is queued");
});

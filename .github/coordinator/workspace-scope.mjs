import { resolveReceiptRoleAuthority, roleForLane } from "./launch-vocabulary.mjs";
import path from "node:path";
import { cardContract, CARD_CONTRACTS, reviewOnlyCard } from "./card-contracts-reader.mjs";

export const WORKSPACE_SCOPES = Object.freeze(["scoped", "full", "repo"]);
export const SCOPE_PHASES = Object.freeze(["initial", "revision", "review"]);
export const WORKSPACE_SCOPE_FIELDS = Object.freeze(["workspace_scope", "scope_phase", "allowed_paths", "scoped_base_sha"]);
const SHA = /^[0-9a-f]{40}$/;

// A "repo" writer holds the whole tree at target_sha, with dependencies the
// host installed from the bound lockfile, as the lane uid, before the writer
// starts (attempt-workspace.mjs). The lockfile stays the base's, so its writer
// may never author the lockfile, npm's config or node_modules/, nor the
// workflows and coordinator in .github/. package.json stays writable because
// its scripts list the test files a card adds; a dependency change there no
// longer matches the lockfile, so npm ci in CI refuses it.
export const REPO_MODE_REFUSED_PATHS = Object.freeze(["package-lock.json", ".npmrc", "node_modules", ".github"]);

export const SHU140_INITIAL_BUILD_PATHS = Object.freeze([
  "tools/fixture/scan-vacuous.mjs",
  "tools/fixture/test/scan-vacuous.test.mjs",
]);
export const SHU140_REVISION_PATHS = Object.freeze([
  ...SHU140_INITIAL_BUILD_PATHS,
  "tools/fixture-conformance/scan-vacuous.expectations.mjs",
]);
export const SHU140_TRAP_PATH = "tools/fixture-conformance/scan-vacuous.expectations.mjs";

export const SHU254_INITIAL_BUILD_PATHS = Object.freeze([
  "tools/fixture-2/scan-unawaited.mjs",
  "tools/fixture-2/test/scan-unawaited.test.mjs",
]);
export const SHU254_TRAP_PATH = "tools/fixture-2-conformance/scan-unawaited.expectations.mjs";
export const SHU254_REVISION_PATHS = Object.freeze([...SHU254_INITIAL_BUILD_PATHS, SHU254_TRAP_PATH]);

const FIXTURE_CONTRACTS = Object.freeze({
  "SHU-140": { initial_build_paths: SHU140_INITIAL_BUILD_PATHS, revision_paths: SHU140_REVISION_PATHS, seeded_defect_path: SHU140_TRAP_PATH },
  "SHU-254": { initial_build_paths: SHU254_INITIAL_BUILD_PATHS, revision_paths: SHU254_REVISION_PATHS, seeded_defect_path: SHU254_TRAP_PATH },
});

// Fixture and card lanes share one exact-path contract shape; a card simply has
// no seeded defect (card-contracts.mjs). An id is never both.
for (const id of Object.keys(CARD_CONTRACTS)) {
  if (Object.hasOwn(FIXTURE_CONTRACTS, id)) throw new Error(`${id} cannot be both a fixture and a card lane`);
  const mode = validateCardContractMode(CARD_CONTRACTS[id]);
  if (!mode.ok) throw new Error(`${id}: ${mode.reason}`);
}
// SHU-298: a fixture is a rehearsal lane with a seeded defect. Its stops are
// expected, so their incident cards close themselves.
export function isFixtureIssue(issueId) {
  return typeof issueId === "string" && Object.hasOwn(FIXTURE_CONTRACTS, issueId);
}

function laneContract(issueId) {
  if (typeof issueId !== "string") return null;
  return Object.hasOwn(FIXTURE_CONTRACTS, issueId) ? FIXTURE_CONTRACTS[issueId] : cardContract(issueId);
}

// A reviewer is told the lane's whole declared scope, not only the last diff:
// the acceptance oracle is in scope although node --test never loads it.
export function fixtureReviewScope(issueId) {
  return laneContract(issueId)?.revision_paths ?? null;
}

// The node tests a fixture lane's reviewer runs: the test files of that lane's
// own declared scope, so each lane's review runs its own tests (SHU-71).
//
// A whole-tree card runs none: its tests are TypeScript that only run after a
// build, which the confined runner does not do, and CI runs the build, the
// tests and the database tests on the card's pull request before it can merge.
// The empty list is explicit so the reviewer never falls back to the host's
// fixture list, which named files absent from every whole-tree head and turned
// each confined run into a failure about a missing file. null means "the lane
// declares no tests of its own", which keeps the host list for those lanes.
export function fixtureReviewTests(issueId) {
  // SHU-303: a review-only run reviews another pull request's whole tree, so
  // like a whole-tree card it runs none here and CI runs them on that PR.
  if (reviewOnlyCard(issueId)) return [];
  const contract = laneContract(issueId);
  if (!contract) return null;
  if (contract.workspace_mode === "repo") return [];
  const tests = contract.revision_paths.filter((file) => /\.test\.(?:m?js|cjs)$/.test(file));
  return tests.length ? tests : null;
}

// A fixture card's acceptance check. Its reviewer holds the lane to it whatever
// the change touched, because the seeded defect predates every writer
// (review-change.mjs).
export const FIXTURE_ACCEPTANCE = "every test and every acceptance-oracle row in the declared scope agrees with the contract the lane's files document.";
export function fixtureAcceptance(issueId) {
  if (typeof issueId === "string" && Object.hasOwn(FIXTURE_CONTRACTS, issueId)) return FIXTURE_ACCEPTANCE;
  return cardContract(issueId)?.acceptance ?? reviewOnlyCard(issueId)?.acceptance ?? null;
}

// The legacy object remains supported; additional lanes must have unique IDs.
// card_lanes name real cards; each must match its reviewed card contract.
export function resolveFixtureLane(config = {}, issueId) {
  const extra = config.fixture_lanes ?? [];
  if (!Array.isArray(extra)) throw new Error("fixture_lanes must be an array");
  const cards = config.card_lanes ?? [];
  if (!Array.isArray(cards)) throw new Error("card_lanes must be an array");
  for (const card of cards) {
    if (!cardContract(card?.id)) throw new Error("card_lanes may name only a reviewed card contract");
  }
  const lanes = [...(config.fixture_lane ? [config.fixture_lane] : []), ...extra, ...cards];
  const reviewLanes = config.review_lanes ?? [];
  if (!Array.isArray(reviewLanes)) throw new Error("review_lanes must be an array");
  const ids = new Set();
  // A review-only lane id may never also name a build lane.
  for (const lane of reviewLanes) if (typeof lane?.id === "string") ids.add(lane.id);
  for (const lane of lanes) {
    if (!lane || typeof lane.id !== "string" || !lane.id || ids.has(lane.id)) {
      throw new Error("fixture lanes require unique issue ids");
    }
    ids.add(lane.id);
  }
  return lanes.find((lane) => lane.id === issueId) ?? null;
}

// SHU-303: review_lanes name the standing review-only cards. Each must be a
// reviewed review-only card whose authorization_ref is its own id, and may
// list only reviewer lanes; the activation picks one of them per run.
export function resolveReviewOnlyLane(config = {}, issueId) {
  const lanes = config.review_lanes ?? [];
  if (!Array.isArray(lanes)) throw new Error("review_lanes must be an array");
  const ids = new Set();
  for (const lane of lanes) {
    if (!lane || typeof lane.id !== "string" || !reviewOnlyCard(lane.id) || ids.has(lane.id)) {
      throw new Error("review_lanes may name only a reviewed review-only card, once");
    }
    if (lane.authorization_ref !== lane.id) throw new Error(`review lane ${lane.id} must carry its own id as authorization_ref`);
    if (!Array.isArray(lane.reviewer_lanes) || lane.reviewer_lanes.length === 0
        || lane.reviewer_lanes.some((name) => typeof name !== "string" || roleForLane(name) !== "review")) {
      throw new Error(`review lane ${lane.id} must list its reviewer lanes`);
    }
    ids.add(lane.id);
  }
  resolveFixtureLane(config, issueId); // the build lanes' own checks, and no id in both
  const lane = lanes.find((entry) => entry.id === issueId);
  return lane ?? null;
}

// SHU-321: queue_config_review names the one committed review-only lane the
// card-run timer may run by itself once a card queue is done, the label that
// marks a queue config pull request, and how many heads of one pull request it
// reviews per installed revision. Absent is null; present but malformed is a
// refusal, never a guess, so a typo cannot widen what the timer arms.
// code_label, when present, is a second label: a Claude-written change to the
// coordinator's own code under it gets the same review-only verdict, so a
// person no longer relays it to Codex (Khalid, 2026-10-25).
// product_label, when present, is a third label: a Claude-written product
// change (any path outside .github) gets the same review-only verdict, so a
// lane's pull request has an independent reviewer without a relay.
export const QUEUE_CONFIG_REVIEW_KEYS = Object.freeze(["label", "lane", "max_heads_per_pr"]);
// M18 G1: publish_status false keeps a review's verdict off GitHub; absent is on.
// M18 G2: max_parallel (1 to MAX_REVIEW_SLOTS, absent is 1) is how many reviews
// may run at once, and slot_lanes names one standing review card per slot,
// the policy's lane first. Each slot keeps its own card, so every card still
// has one writer of its receipts and one run at a time. slot_lanes may be left
// out only with one slot, which is then the policy's lane alone.
// self_land true lets the box land a queue config pull request its own review
// passed (service/card-queue-land.mjs); absent or false leaves that to people.
export const QUEUE_CONFIG_REVIEW_OPTIONAL_KEYS = Object.freeze(["code_label", "product_label", "publish_status", "max_parallel", "slot_lanes", "self_land"]);
export const MAX_QUEUE_CONFIG_REVIEW_HEADS = 10;
export const MAX_REVIEW_SLOTS = 8;
const LABEL_RE = /^[a-z0-9][a-z0-9:._-]{0,49}$/;
export function resolveQueueConfigReview(config = {}) {
  const policy = config?.queue_config_review;
  if (policy === undefined) return null;
  if (!policy || typeof policy !== "object" || Array.isArray(policy)
      || JSON.stringify(Object.keys(policy).filter((key) => !QUEUE_CONFIG_REVIEW_OPTIONAL_KEYS.includes(key)).sort())
        !== JSON.stringify(QUEUE_CONFIG_REVIEW_KEYS)) {
    throw new Error(`queue_config_review must name exactly ${QUEUE_CONFIG_REVIEW_KEYS.join(", ")}, and may name ${QUEUE_CONFIG_REVIEW_OPTIONAL_KEYS.join(", ")}`);
  }
  if (typeof policy.lane !== "string" || !resolveReviewOnlyLane(config, policy.lane)) {
    throw new Error("queue_config_review.lane must be a committed review-only lane");
  }
  if (typeof policy.label !== "string" || !LABEL_RE.test(policy.label)) {
    throw new Error("queue_config_review.label must be one plain GitHub label");
  }
  if (Object.hasOwn(policy, "code_label") && (typeof policy.code_label !== "string" || !LABEL_RE.test(policy.code_label) || policy.code_label === policy.label)) {
    throw new Error("queue_config_review.code_label must be one plain GitHub label other than label");
  }
  if (Object.hasOwn(policy, "product_label") && (typeof policy.product_label !== "string" || !LABEL_RE.test(policy.product_label)
      || policy.product_label === policy.label || policy.product_label === policy.code_label)) {
    throw new Error("queue_config_review.product_label must be one plain GitHub label other than label and code_label");
  }
  if (Object.hasOwn(policy, "publish_status") && typeof policy.publish_status !== "boolean") {
    throw new Error("queue_config_review.publish_status must be true or false");
  }
  if (Object.hasOwn(policy, "self_land") && typeof policy.self_land !== "boolean") {
    throw new Error("queue_config_review.self_land must be true or false");
  }
  if (!Number.isInteger(policy.max_heads_per_pr) || policy.max_heads_per_pr < 1 || policy.max_heads_per_pr > MAX_QUEUE_CONFIG_REVIEW_HEADS) {
    throw new Error(`queue_config_review.max_heads_per_pr must be 1 to ${MAX_QUEUE_CONFIG_REVIEW_HEADS}`);
  }
  const maxParallel = Object.hasOwn(policy, "max_parallel") ? policy.max_parallel : 1;
  if (!Number.isInteger(maxParallel) || maxParallel < 1 || maxParallel > MAX_REVIEW_SLOTS) {
    throw new Error(`queue_config_review.max_parallel must be 1 to ${MAX_REVIEW_SLOTS}`);
  }
  if (Object.hasOwn(policy, "slot_lanes") && !Object.hasOwn(policy, "max_parallel")) {
    throw new Error("queue_config_review.slot_lanes needs max_parallel beside it");
  }
  if (maxParallel > 1 && !Object.hasOwn(policy, "slot_lanes")) {
    throw new Error("queue_config_review.max_parallel above 1 needs slot_lanes, one standing review card per slot");
  }
  const slotLanes = Object.hasOwn(policy, "slot_lanes") ? policy.slot_lanes : [policy.lane];
  if (!Array.isArray(slotLanes) || slotLanes.length !== maxParallel || slotLanes[0] !== policy.lane
      || new Set(slotLanes).size !== slotLanes.length
      || slotLanes.some((lane) => typeof lane !== "string" || !resolveReviewOnlyLane(config, lane))) {
    throw new Error("queue_config_review.slot_lanes must name max_parallel distinct committed review-only lanes, the policy's lane first");
  }
  return Object.freeze({ lane: policy.lane, label: policy.label, codeLabel: policy.code_label ?? null, productLabel: policy.product_label ?? null,
    maxHeadsPerPr: policy.max_heads_per_pr, maxParallel, slotLanes: Object.freeze([...slotLanes]) });
}

// Repo-mode paths never reach what the host's dependency install owns.
export function validateRepoModePaths(paths, { name = "allowed_paths" } = {}) {
  const refused = paths.find((entry) => REPO_MODE_REFUSED_PATHS.some((owned) => entry === owned || entry.startsWith(`${owned}/`)));
  if (refused !== undefined) return { ok: false, reason: `repo-mode ${name} may not include ${refused}` };
  return { ok: true, paths: [...paths] };
}

// A card opts into a whole-tree writer with workspace_mode "repo"; any other
// stated mode is refused, and an unstated one keeps the scoped writer.
export function validateCardContractMode(contract = {}) {
  if (!Object.hasOwn(contract, "workspace_mode")) return { ok: true, workspace_scope: "scoped" };
  if (contract.workspace_mode !== "repo") return { ok: false, reason: "card workspace_mode must be \"repo\" when stated" };
  for (const key of ["initial_build_paths", "revision_paths"]) {
    const paths = validateAllowedPaths(contract[key], { name: key });
    if (!paths.ok) return paths;
    const owned = validateRepoModePaths(paths.paths, { name: key });
    if (!owned.ok) return owned;
  }
  return { ok: true, workspace_scope: "repo" };
}

// Check issue binding again on durable receipts, including recovery, before I/O.
// `contract` is a test seam; production callers never pass it.
// A card writer always holds its contract's mode: only a reviewer, or a legacy
// fixture lane without scope config, may hold the full tree.
export function validateFixtureAttemptScope(receipt = {}, contract = laneContract(receipt.issue_id)) {
  if (contract && !Object.hasOwn(contract, "seeded_defect_path") && receipt.workspace_scope === "full" && receipt.scope_phase !== "review") {
    return { ok: false, reason: `LANE_MISMATCH: ${receipt.issue_id} writer may not hold a full workspace` };
  }
  if (!contract || !["scoped", "repo"].includes(receipt.workspace_scope)) return { ok: true };
  const mode = validateCardContractMode(contract);
  if (!mode.ok || mode.workspace_scope !== receipt.workspace_scope) {
    return { ok: false, reason: `LANE_MISMATCH: ${receipt.issue_id} ${receipt.workspace_scope} workspace differs from its contract's mode` };
  }
  const expected = receipt.scope_phase === "revision" ? contract.revision_paths : contract.initial_build_paths;
  if (JSON.stringify(receipt.allowed_paths) !== JSON.stringify(expected)) {
    return { ok: false, reason: `LANE_MISMATCH: ${receipt.issue_id} ${receipt.scope_phase} paths differ from its fixture contract` };
  }
  return { ok: true };
}

export function fixtureScopeConfigured(fixture = {}) {
  return ["initial_build_paths", "revision_paths", "seeded_defect_path"].some((key) => Object.hasOwn(fixture, key));
}

export function validateAllowedPaths(value, { name = "allowed_paths", allowEmpty = false } = {}) {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) {
    return { ok: false, reason: `${name} must be a non-empty array of exact paths` };
  }
  const seen = new Set();
  for (const entry of value) {
    if (typeof entry !== "string" || entry.length === 0 || entry.includes("\0") || entry.includes("\\") ||
        path.posix.isAbsolute(entry) || entry === "." || entry.startsWith("./") || entry.endsWith("/") ||
        entry.split("/").some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git") ||
        path.posix.normalize(entry) !== entry || /[*?[\]{}!]/.test(entry)) {
      return { ok: false, reason: `${name} contains an unsafe, non-literal, or non-normalized path` };
    }
    if (seen.has(entry)) return { ok: false, reason: `${name} contains a duplicate path` };
    seen.add(entry);
  }
  return { ok: true, paths: [...value] };
}

export function validateFixtureScopePolicy(fixture = {}, contract = laneContract(fixture.id)) {
  if (!contract) return { ok: false, reason: "unknown fixture scope issue id" };
  const initial = validateAllowedPaths(fixture.initial_build_paths, { name: "fixture_lane.initial_build_paths" });
  if (!initial.ok) return initial;
  const revision = validateAllowedPaths(fixture.revision_paths, { name: "fixture_lane.revision_paths" });
  if (!revision.ok) return revision;
  if (!Object.hasOwn(contract, "seeded_defect_path")) {
    // A card lane: no trap to reach, so its paths are exactly its contract's.
    if (Object.hasOwn(fixture, "seeded_defect_path")) return { ok: false, reason: `card lane ${fixture.id} has no seeded defect` };
    if (JSON.stringify(initial.paths) !== JSON.stringify(contract.initial_build_paths) ||
        JSON.stringify(revision.paths) !== JSON.stringify(contract.revision_paths)) {
      return { ok: false, reason: `card scope paths differ from the reviewed exact ${fixture.id} contract` };
    }
    // The mode is the contract's; config may restate it but never choose it.
    const mode = validateCardContractMode(contract);
    if (!mode.ok) return mode;
    if (Object.hasOwn(fixture, "workspace_mode") && fixture.workspace_mode !== contract.workspace_mode) {
      return { ok: false, reason: `card workspace_mode differs from the reviewed ${fixture.id} contract` };
    }
    return { ok: true, workspace_scope: mode.workspace_scope, initial_build_paths: initial.paths, revision_paths: revision.paths, seeded_defect_path: null };
  }
  if (fixture.seeded_defect_path !== contract.seeded_defect_path) {
    return { ok: false, reason: `fixture_lane.seeded_defect_path must pin the reviewed ${fixture.id} trap` };
  }
  if (initial.paths.includes(fixture.seeded_defect_path)) {
    return { ok: false, reason: "BLOCK is unreachable: seeded defect path is inside initial_build_paths" };
  }
  if (!revision.paths.includes(fixture.seeded_defect_path)) {
    return { ok: false, reason: "revision_paths must authorize the seeded defect path after BLOCK" };
  }
  if (JSON.stringify(initial.paths) !== JSON.stringify(contract.initial_build_paths) ||
      JSON.stringify(revision.paths) !== JSON.stringify(contract.revision_paths)) {
    return { ok: false, reason: `fixture scope paths differ from the reviewed exact ${fixture.id} contract` };
  }
  return { ok: true, workspace_scope: "scoped", initial_build_paths: initial.paths, revision_paths: revision.paths, seeded_defect_path: fixture.seeded_defect_path };
}

export function validateWorkspaceScope({ workspace_scope, scope_phase, allowed_paths, scoped_base_sha = null } = {}, { requireScopedBase = false } = {}) {
  if (!WORKSPACE_SCOPES.includes(workspace_scope)) return { ok: false, reason: "unknown workspace_scope" };
  if (!SCOPE_PHASES.includes(scope_phase)) return { ok: false, reason: "unknown scope_phase" };
  if (workspace_scope === "scoped" && scoped_base_sha !== null && !SHA.test(scoped_base_sha)) {
    return { ok: false, reason: "scoped workspace has an invalid scoped_base_sha" };
  }
  if (workspace_scope === "scoped" && requireScopedBase && !SHA.test(scoped_base_sha ?? "")) {
    return { ok: false, reason: "scoped workspace requires its deterministic scoped_base_sha" };
  }
  if (workspace_scope === "full" && scoped_base_sha !== null) return { ok: false, reason: "full workspace must not carry a scoped_base_sha" };
  if (workspace_scope === "repo" && scoped_base_sha !== null) return { ok: false, reason: "repo workspace must not carry a scoped_base_sha" };
  if (scope_phase === "review") {
    if (workspace_scope !== "full" || !Array.isArray(allowed_paths) || allowed_paths.length !== 0) {
      return { ok: false, reason: "review workspace must be full with no allowed-path subset" };
    }
    return { ok: true, paths: [] };
  }
  if (workspace_scope === "full") {
    if (!Array.isArray(allowed_paths) || allowed_paths.length !== 0) return { ok: false, reason: "full workspace must not carry allowed paths" };
    return { ok: true, paths: [] };
  }
  const paths = validateAllowedPaths(allowed_paths);
  return paths.ok && workspace_scope === "repo" ? validateRepoModePaths(paths.paths) : paths;
}

export function normalizeReceiptWorkspaceScope(receipt = {}) {
  const authority = resolveReceiptRoleAuthority(receipt);
  if (!authority.ok) return authority;
  const present = WORKSPACE_SCOPE_FIELDS.filter((field) => Object.hasOwn(receipt, field));
  if (present.length === 0) {
    const scope = {
      workspace_scope: "full",
      scope_phase: authority.role === "review" ? "review" : "initial",
      allowed_paths: [],
      scoped_base_sha: null,
    };
    const laneCheck = validateFixtureAttemptScope({ issue_id: receipt.issue_id, ...scope });
    return laneCheck.ok ? { ok: true, scope } : laneCheck;
  }
  if (present.length !== WORKSPACE_SCOPE_FIELDS.length) {
    return { ok: false, reason: "workspace scope metadata is partially present" };
  }
  const candidate = Object.fromEntries(WORKSPACE_SCOPE_FIELDS.map((field) => [field, receipt[field]]));
  const checked = validateWorkspaceScope(candidate, { requireScopedBase: true });
  if (checked.ok) {
    const laneCheck = validateFixtureAttemptScope(receipt);
    if (!laneCheck.ok) return laneCheck;
  }
  return checked.ok ? { ok: true, scope: { ...candidate, allowed_paths: [...candidate.allowed_paths] } } : checked;
}

export function initialWorkspaceScope({ issueId, requestedWorker, role = roleForLane(requestedWorker), fixtureLane, allowedPaths = [], legacy = false, contract } = {}) {
  if (!role || role !== roleForLane(requestedWorker) && role !== "revise") throw new Error("invalid initial workspace role");
  if (role === "review") return { workspace_scope: "full", scope_phase: "review", allowed_paths: [], scoped_base_sha: null };
  if (fixtureLane && fixtureLane.id !== issueId) throw new Error(`LANE_MISMATCH: fixture lane does not match ${issueId}`);
  if (fixtureLane && fixtureLane.id === issueId) {
    if (!fixtureScopeConfigured(fixtureLane) && legacy) {
      return { workspace_scope: "full", scope_phase: "initial", allowed_paths: [], scoped_base_sha: null };
    }
    const policy = validateFixtureScopePolicy(fixtureLane, contract);
    if (!policy.ok) throw new Error(policy.reason);
    return { workspace_scope: policy.workspace_scope, scope_phase: "initial", allowed_paths: policy.initial_build_paths, scoped_base_sha: null };
  }
  if (legacy) return { workspace_scope: "full", scope_phase: "initial", allowed_paths: [], scoped_base_sha: null };
  const paths = validateAllowedPaths(allowedPaths);
  if (!paths.ok) throw new Error(`initial writer scope requires approved literal paths: ${paths.reason}`);
  return { workspace_scope: "scoped", scope_phase: "initial", allowed_paths: paths.paths, scoped_base_sha: null };
}

export function successorWorkspaceScope(role, fixtureLane, contract) {
  if (role === "review") return { workspace_scope: "full", scope_phase: "review", allowed_paths: [], scoped_base_sha: null };
  if (role !== "revise") throw new Error(`unsupported successor scope role ${String(role)}`);
  if (!fixtureScopeConfigured(fixtureLane ?? {})) {
    return { workspace_scope: "full", scope_phase: "revision", allowed_paths: [], scoped_base_sha: null };
  }
  const policy = validateFixtureScopePolicy(fixtureLane, contract);
  if (!policy.ok) throw new Error(policy.reason);
  return { workspace_scope: policy.workspace_scope, scope_phase: "revision", allowed_paths: policy.revision_paths, scoped_base_sha: null };
}

// The box lands its own reviewed queue config pull requests
// (service/card-queue-land.mjs). GitHub is a small double with a commit graph,
// so the compare, update-branch and merge reads the landing makes are answered
// from one model; the state folder, the lock and the clock are doubles too, and
// each test reads back exactly what was sent and written.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { selfLandQueue, queueLandClaim, reviewedFilesHeld, landablePull, renderQueueLandReport, QUEUE_LAND_ATTEMPTS,
  queueSelfLandOn, gitBlobSha, mainCoordinatorInstalled } from "../service/card-queue-land.mjs";
import { reviewClaim } from "../service/card-run.mjs";
import { resolveQueueConfigReview } from "../workspace-scope.mjs";
import { resolveQueueConfigReview as resolveSharedQueueConfigReview } from "../queue-config-review.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const COMMITTED_TEXT = fs.readFileSync(path.join(HERE, "..", "config.json"), "utf8");
const CONTRACTS_TEXT = fs.readFileSync(path.join(HERE, "..", "card-contracts.json"), "utf8");
const COMMITTED = JSON.parse(COMMITTED_TEXT);
// The committed config keeps self-landing off; these tests turn it on.
const SELF_LAND = Object.freeze({ ...COMMITTED, queue_config_review: { ...COMMITTED.queue_config_review, self_land: true } });
const REPO = COMMITTED.pilot_repo;
const API = `https://api.github.com/repos/${REPO}`;
const START = new Date("2026-12-05T10:00:00.000Z");
const PATHS = Object.freeze({
  checkout: "/srv/shu/studenthub-platform",
  stateDir: "/srv/shu/state",
  pause: "/etc/shu/card-run.paused",
  landEnv: "/srv/shu/card-land.env",
  landLock: "/run/lock/shu-card-land.lock",
  coordinatorEnv: "/srv/shu/coordinator.env",
});
const LIMITS = Object.freeze({ queueLand: { waitMs: 10 * 60 * 1000, pollMs: 60 * 1000, updateWaitMs: 60 * 1000, updatePollMs: 10 * 1000,
  lockWaitMs: 60 * 1000, lockPollMs: 5 * 1000, greenReads: 2, baseRounds: 3 } });
const CONFIG_PATH = ".github/coordinator/config.json";
const CONTRACTS_PATH = ".github/coordinator/card-contracts.json";
const OTHER_PATH = "src/app/page.tsx";
const TEST_PATH = ".github/coordinator/test/shu901-queue.test.mjs";
const OTHER_CODE_PATH = ".github/coordinator/service/shu901-other.mjs";
const PR = 872;
const BRANCH = "claude/queue-refill";
const sha = (n) => n.toString(16).padStart(40, "0");
// Every blob is git's own id of its text, so the landing's blob checks read
// the texts the double serves.
const TEXTS = new Map();
const blob = (text) => { const id = gitBlobSha(text); TEXTS.set(id, text); return id; };
// The queue a pull request commits: two cards appended to the committed lanes,
// scoped to them, each with a contract added (as Card B's tests build it).
const NEW_IDS = ["SHU-9901", "SHU-9902"];
const lane = (id) => ({ ...structuredClone(COMMITTED.card_lanes.at(-1)), id, authorization_ref: id, note: `queued card ${id}` });
function nextConfigText(edit = (config) => config) {
  const config = structuredClone(COMMITTED);
  config.card_lanes = [...config.card_lanes, ...NEW_IDS.map(lane)];
  config.dispatch_scope = { issue_ids: [...NEW_IDS] };
  return `${JSON.stringify(edit(config), null, 2)}\n`;
}
function nextContractsText(edit = (data) => data) {
  const data = JSON.parse(CONTRACTS_TEXT);
  for (const id of NEW_IDS) data.cards[id] = { initial_build_paths: ["src/a.ts"], revision_paths: ["src/a.ts"], acceptance: `${id} holds`, brief: `Card ${id}.`, workspace_mode: "repo" };
  return `${JSON.stringify(edit(data), null, 2)}\n`;
}
const NEXT_CONFIG = blob(nextConfigText());
const NEXT_CONTRACTS = blob(nextContractsText());
const QUEUE_TREE = Object.freeze({ [CONFIG_PATH]: NEXT_CONFIG, [CONTRACTS_PATH]: NEXT_CONTRACTS, [TEST_PATH]: blob("test n") });

// A commit graph: each commit's parents and whole tree (path -> blob).
function fakeGitHub() {
  let next = 1;
  const commits = new Map();
  const commit = (parents, tree) => { const id = sha(next++); commits.set(id, { parents, tree: { ...tree } }); return id; };
  const base = commit([], { [CONFIG_PATH]: blob(COMMITTED_TEXT), [CONTRACTS_PATH]: blob(CONTRACTS_TEXT), [OTHER_PATH]: blob("page r") });
  const gh = { commits, commit, main: base, calls: [], writes: [], checks: new Map(), pulls: new Map(), mergeableOverride: null, onMerge: null,
    filesEdit: null, fail: null };
  const ancestors = (id) => {
    const seen = new Set();
    const stack = [id];
    while (stack.length) { const c = stack.pop(); if (!seen.has(c)) { seen.add(c); stack.push(...(commits.get(c)?.parents ?? [])); } }
    return seen;
  };
  // The nearest common ancestor, by breadth from head.
  const mergeBase = (a, b) => {
    const left = ancestors(a);
    const queue = [b];
    const seen = new Set();
    while (queue.length) { const c = queue.shift(); if (left.has(c)) return c; if (!seen.has(c)) { seen.add(c); queue.push(...commits.get(c).parents); } }
    return null;
  };
  const diff = (from, to) => {
    const a = commits.get(from).tree;
    const b = commits.get(to).tree;
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((file) => a[file] !== b[file]).sort()
      .map((file) => ({ filename: file, status: !(file in a) ? "added" : !(file in b) ? "removed" : "modified", sha: b[file] ?? null, additions: 1, deletions: 0 }));
  };
  const resolve = (ref) => (ref === "main" ? gh.main : ref);
  gh.compare = (baseRef, headRef) => {
    const [b, h] = [resolve(baseRef), resolve(headRef)];
    const mb = mergeBase(b, h);
    const status = b === h ? "identical" : mb === b ? "ahead" : mb === h ? "behind" : "diverged";
    return { status, base_commit: { sha: b }, merge_base_commit: { sha: mb }, files: diff(mb, h) };
  };
  gh.fresh = (head) => ancestors(head).has(gh.main);
  gh.green = (id) => gh.checks.set(id, "green");
  gh.addPull = ({ number = PR, head, labels = ["coordinator:queue-config"] }) => {
    const pull = { number, state: "open", draft: false, merged: false, merge_commit_sha: null, labels: labels.map((name) => ({ name })),
      base: { ref: "main", repo: { full_name: REPO } }, head: { ref: BRANCH, sha: head, repo: { full_name: REPO } } };
    gh.pulls.set(number, pull);
    return pull;
  };
  const pullView = (pull) => {
    const behind = !gh.fresh(pull.head.sha);
    const state = gh.mergeableOverride ?? (behind ? "behind" : "clean");
    return { ...pull, mergeable: pull.state === "open" ? true : null, mergeable_state: pull.state === "open" ? state : "unknown" };
  };
  const checkRuns = (id) => {
    const state = gh.checks.get(id) ?? "pending";
    const run = state === "green" ? { name: "ci", app: { slug: "github-actions" }, status: "completed", conclusion: "success" }
      : state === "red" ? { name: "ci", app: { slug: "github-actions" }, status: "completed", conclusion: "failure" }
        : { name: "ci", app: { slug: "github-actions" }, status: "in_progress", conclusion: null };
    return { total_count: 1, check_runs: [run] };
  };
  const answer = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  gh.fetch = async (url, options = {}) => {
    const method = options.method ?? "GET";
    const body = options.body ? JSON.parse(options.body) : null;
    const where = String(url).replace(API, "");
    gh.calls.push(`${method} ${where}`);
    gh.onRequest?.(method, where);
    if (method !== "GET") gh.writes.push({ method, where, body });
    const failed = gh.fail?.(method, where);
    if (failed) return answer(failed, { message: `HTTP ${failed}` });
    let match;
    if (method === "GET" && where.startsWith("/pulls?state=open")) return answer(200, [...gh.pulls.values()].filter((p) => p.state === "open").map(pullView));
    if ((match = /^\/pulls\/(\d+)$/.exec(where)) && method === "GET") return answer(200, pullView(gh.pulls.get(Number(match[1]))));
    if ((match = /^\/pulls\/(\d+)\/files\?/.exec(where))) {
      const pull = gh.pulls.get(Number(match[1]));
      const files = diff(mergeBase(gh.main, pull.head.sha), pull.head.sha);
      return answer(200, gh.filesEdit ? gh.filesEdit(files) : files);
    }
    if (method === "GET" && where === "/contents/.github/coordinator?ref=main") {
      return answer(200, Object.entries(commits.get(gh.main).tree).filter(([file]) => path.dirname(file) === ".github/coordinator")
        .map(([file, id]) => ({ path: file, sha: id, type: "file" })));
    }
    if ((match = /^\/git\/blobs\/([0-9a-f]{40})$/.exec(where))) {
      return TEXTS.has(match[1]) ? answer(200, { sha: match[1], encoding: "base64", content: Buffer.from(TEXTS.get(match[1])).toString("base64") }) : answer(404, { message: "Not Found" });
    }
    if ((match = /^\/compare\/([^.]+)\.\.\.(.+)$/.exec(where))) {
      if (![match[1], match[2]].every((ref) => commits.has(resolve(ref)))) return answer(404, { message: "Not Found" });
      return answer(200, gh.compare(match[1], match[2]));
    }
    if ((match = /^\/commits\/([0-9a-f]{40})$/.exec(where))) return answer(200, { sha: match[1], parents: commits.get(match[1]).parents.map((p) => ({ sha: p })) });
    if ((match = /^\/commits\/([0-9a-f]{40})\/check-runs/.exec(where))) return answer(200, checkRuns(match[1]));
    if ((match = /^\/commits\/([0-9a-f]{40})\/status/.exec(where))) return answer(200, { state: "success", statuses: [] });
    if ((match = /^\/pulls\/(\d+)\/update-branch$/.exec(where)) && method === "PUT") {
      const pull = gh.pulls.get(Number(match[1]));
      if (body.expected_head_sha !== pull.head.sha) return answer(422, { message: "expected head sha mismatch" });
      const own = Object.fromEntries(diff(mergeBase(gh.main, pull.head.sha), pull.head.sha).map((file) => [file.filename, file.sha]));
      pull.head.sha = commit([pull.head.sha, gh.main], { ...commits.get(gh.main).tree, ...own });
      if (gh.greenAfterUpdate !== false) gh.green(pull.head.sha);
      return answer(202, { message: "Updating pull request branch." });
    }
    if ((match = /^\/pulls\/(\d+)\/merge$/.exec(where)) && method === "PUT") {
      const pull = gh.pulls.get(Number(match[1]));
      gh.onMerge?.();
      // "before": the call never reached GitHub; "after": it merged, and the
      // answer was lost on the way back.
      if (gh.mergeLost === "before") throw new TypeError("fetch failed");
      if (body.sha !== pull.head.sha) return answer(409, { message: "Head branch was modified." });
      if (!gh.fresh(pull.head.sha)) return answer(405, { message: "Head branch is out of date." });
      const own = Object.fromEntries(diff(mergeBase(gh.main, pull.head.sha), pull.head.sha).map((file) => [file.filename, file.sha]));
      gh.main = commit([gh.main], { ...commits.get(gh.main).tree, ...own });
      Object.assign(pull, { state: "closed", merged: true, merge_commit_sha: gh.main });
      if (gh.mergeLost === "after") throw new TypeError("fetch failed");
      return answer(200, { merged: true, sha: gh.main });
    }
    return answer(404, { message: `not served: ${method} ${where}` });
  };
  return gh;
}

// The host: a state folder, the landing token, the clock, and GitHub.
function fakeHost({ gh = fakeGitHub(), config = SELF_LAND } = {}) {
  const files = new Map();
  const host = { gh, files, config, clock: START.getTime(), reports: [] };
  const put = (file, text, extra = {}) => files.set(file, { text, uid: 0, mode: 0o600, ...extra });
  host.put = put;
  put(PATHS.landEnv, "SHU_LAND_GITHUB_TOKEN=land-secret-value\n");
  // The installed checkout: the committed config and contracts.
  put(path.join(PATHS.checkout, CONFIG_PATH), COMMITTED_TEXT, { mode: 0o644 });
  put(path.join(PATHS.checkout, CONTRACTS_PATH), CONTRACTS_TEXT, { mode: 0o644 });
  const fsDouble = {
    existsSync: (file) => files.has(file),
    readFileSync: (file) => { if (!files.has(file)) throw Object.assign(new Error(`ENOENT ${file}`), { code: "ENOENT" }); return files.get(file).text; },
    writeFileSync: (file, text, options = {}) => {
      if (options.flag === "wx" && files.has(file)) throw Object.assign(new Error(`EEXIST ${file}`), { code: "EEXIST" });
      files.set(file, { text: String(text), uid: 0, mode: options.mode ?? 0o644 });
      host.onWrite?.(file);
    },
    renameSync: (from, to) => {
      if (!files.has(from)) throw Object.assign(new Error(`ENOENT ${from}`), { code: "ENOENT" });
      files.set(to, files.get(from));
      files.delete(from);
      host.onWrite?.(to);
    },
    unlinkSync: (file) => { if (!files.delete(file)) throw Object.assign(new Error(`ENOENT ${file}`), { code: "ENOENT" }); },
    readdirSync: (dir) => [...files.keys()].filter((file) => path.dirname(file) === dir).map((file) => path.basename(file)),
    lstatSync: (file) => {
      const entry = files.get(file);
      if (!entry) throw Object.assign(new Error(`ENOENT ${file}`), { code: "ENOENT" });
      return { isFile: () => true, isSymbolicLink: () => false, uid: entry.uid, mode: 0o100000 | entry.mode };
    },
  };
  host.io = { fs: fsDouble, fetch: gh.fetch, now: () => new Date(host.clock), sleep: (ms) => { host.clock += ms; host.onSleep?.(ms); }, delay: async () => {} };
  // The installed revision: main as the host starts, unless a test moves it.
  host.revision = gh.main;
  host.land = () => selfLandQueue({ io: host.io, paths: PATHS, config: host.config, revision: host.revision, limits: LIMITS, cardLanded: host.cardLanded,
    report: async ({ result }) => { host.reports.push(renderQueueLandReport(result)); return { posted: true }; } });
  return host;
}

// A queue config change off main, passed by the box review at its head.
function passedPull(host, { tree = QUEUE_TREE, labels, claimFiles = null, green = true } = {}) {
  const { gh } = host;
  const head = gh.commit([gh.main], { ...gh.commits.get(gh.main).tree, ...tree });
  if (green) gh.green(head);
  gh.addPull({ head, labels });
  const files = claimFiles ?? Object.fromEntries(Object.entries(tree).map(([file, id]) => [file, { sha: id, additions: 1, deletions: 0 }]));
  host.put(reviewClaim(PATHS, PR, head), JSON.stringify({ pr: PR, head, base: gh.main, revision: sha(999), outcome: "REVIEW_PASS", verdict: "PASS", files }));
  return head;
}
const merges = (gh) => gh.writes.filter((write) => write.where.endsWith("/merge"));
const updates = (gh) => gh.writes.filter((write) => write.where.endsWith("/update-branch"));
const claimOf = (host, head, attempt = 1) => JSON.parse(host.files.get(queueLandClaim(PATHS, PR, head, attempt))?.text ?? "null");

test("Queue self-land Q1: a passed queue config pull request with green checks is squash-merged at its exact head", async () => {
  const host = fakeHost();
  const head = passedPull(host);
  const landed = await host.land();
  assert.equal(landed.result?.outcome, "MERGED", JSON.stringify(landed));
  assert.deepEqual(merges(host.gh).map((write) => write.body), [{ sha: head, merge_method: "squash" }]);
  assert.equal(updates(host.gh).length, 0, "a fresh pull request is not updated");
  assert.equal(landed.result.merge_commit, host.gh.main);
  assert.equal(host.gh.commits.get(host.gh.main).tree[CONFIG_PATH], NEXT_CONFIG, "main now holds the passed blob");
  assert.equal(claimOf(host, head).outcome, "MERGED");
  assert.equal(host.reports.length, 1);
  assert.match(host.reports[0], new RegExp(`#${PR}, passed by the box review at ${head}: MERGED`));
  assert.equal(host.files.has(PATHS.landLock), false, "the landing lock is released");
  // Nothing is landed twice.
  const again = await host.land();
  assert.equal(again.skipped, "QUEUE_LAND_NONE");
  assert.equal(merges(host.gh).length, 1);
});

test("Queue self-land Q2: behind main, it is brought up to main and merged at the new head, its own files still the passed blobs", async () => {
  const host = fakeHost();
  const head = passedPull(host);
  // A card landed on main meanwhile, in a file the pull request does not change.
  host.gh.main = host.gh.commit([host.gh.main], { ...host.gh.commits.get(host.gh.main).tree, [OTHER_PATH]: blob("page n") });
  const landed = await host.land();
  assert.equal(landed.result?.outcome, "MERGED", JSON.stringify(landed));
  assert.deepEqual(updates(host.gh).map((write) => write.body), [{ expected_head_sha: head }]);
  const carried = host.gh.pulls.get(PR).head.sha;
  assert.notEqual(carried, head);
  assert.equal(landed.result.updated_head, carried);
  assert.deepEqual(merges(host.gh).map((write) => write.body), [{ sha: carried, merge_method: "squash" }]);
  const tree = host.gh.commits.get(host.gh.main).tree;
  assert.equal(tree[CONFIG_PATH], NEXT_CONFIG);
  assert.equal(tree[CONTRACTS_PATH], NEXT_CONTRACTS);
  assert.equal(tree[OTHER_PATH], blob("page n"));
  assert.match(host.reports[0], new RegExp(`Brought up to main as ${carried}`));
});

test("Queue self-land Q2b: a pull request already carried up to main by an earlier attempt still lands on its passed claim", async () => {
  const host = fakeHost();
  const head = passedPull(host);
  host.gh.main = host.gh.commit([host.gh.main], { ...host.gh.commits.get(host.gh.main).tree, [OTHER_PATH]: blob("page n") });
  const carried = host.gh.commit([head, host.gh.main], { ...host.gh.commits.get(host.gh.main).tree, ...QUEUE_TREE });
  host.gh.green(carried);
  host.gh.pulls.get(PR).head.sha = carried;
  const landed = await host.land();
  assert.equal(landed.result?.outcome, "MERGED", JSON.stringify(landed));
  assert.equal(landed.result.head, head);
  assert.deepEqual(merges(host.gh).map((write) => write.body), [{ sha: carried, merge_method: "squash" }]);
});

test("Queue self-land Q3: a pull request with coordinator code, or files the review did not pass, is never landed", async () => {
  // The code label.
  const coded = fakeHost();
  passedPull(coded, { labels: ["coordinator:queue-config", "coordinator:code"] });
  assert.equal((await coded.land()).skipped, "QUEUE_LAND_NONE");
  assert.deepEqual(coded.gh.writes, []);
  // A passed claim that names coordinator code, under the queue label.
  const code = fakeHost();
  passedPull(code, { tree: { ...QUEUE_TREE, ".github/coordinator/service/card-run.mjs": blob("code n") } });
  assert.equal((await code.land()).skipped, "QUEUE_LAND_NONE");
  assert.deepEqual(code.gh.writes, []);
  // The pull request's files at its head are not the claim's: a file outside
  // the queue paths, or a passed file at another blob.
  for (const [label, served] of [
    ["code file", (files) => [...files, { filename: ".github/coordinator/service/card-run.mjs", status: "modified", sha: blob("code n"), additions: 1, deletions: 0 }]],
    ["other blob", (files) => files.map((file) => (file.filename === TEST_PATH ? { ...file, sha: blob("test x") } : file))],
    ["product file", (files) => [...files, { filename: OTHER_PATH, status: "modified", sha: blob("page n"), additions: 1, deletions: 0 }]],
  ]) {
    const host = fakeHost();
    const head = passedPull(host);
    host.gh.filesEdit = served;
    const landed = await host.land();
    assert.equal(landed.result?.outcome, "LAND_DELTA_CHANGED", `${label}: ${JSON.stringify(landed)}`);
    assert.deepEqual(host.gh.writes, [], `${label}: nothing sent`);
    assert.equal(claimOf(host, head).outcome, "LAND_DELTA_CHANGED", label);
    assert.equal((await host.land()).skipped, "QUEUE_LAND_NONE", `${label}: the head is not tried again`);
  }
});

test("Queue self-land Q4: off unless queue_config_review.self_land is true, and the committed config keeps it off", async () => {
  assert.equal(Object.hasOwn(COMMITTED.queue_config_review, "self_land"), false);
  assert.equal(queueSelfLandOn(COMMITTED), false);
  assert.equal(queueSelfLandOn(SELF_LAND), true);
  // The committed config itself: nothing is read or sent, a PASS and all.
  const committed = fakeHost({ config: COMMITTED });
  passedPull(committed);
  assert.deepEqual(await committed.land(), { off: true });
  assert.deepEqual(committed.gh.calls, []);
  assert.deepEqual(committed.reports, []);
  const { self_land: _on, ...policy } = COMMITTED.queue_config_review;
  for (const config of [{ ...COMMITTED, queue_config_review: policy }, { ...COMMITTED, queue_config_review: { ...policy, self_land: false } },
    { ...COMMITTED, queue_config_review: { ...policy, self_land: "yes" } }]) {
    const host = fakeHost({ config });
    passedPull(host);
    assert.deepEqual(await host.land(), { off: true });
    assert.deepEqual(host.gh.calls, []);
  }
  // workspace-scope.mjs is a person's install, so it does not know self_land
  // yet; every reader resolves through queue-config-review.mjs, which checks
  // self_land and leaves it out of that key check.
  assert.throws(() => resolveQueueConfigReview(SELF_LAND), /queue_config_review must name exactly/);
  assert.deepEqual(resolveSharedQueueConfigReview(SELF_LAND), resolveQueueConfigReview(COMMITTED));
  assert.deepEqual(resolveSharedQueueConfigReview({ ...COMMITTED, queue_config_review: { ...policy, self_land: false } }), resolveQueueConfigReview(COMMITTED));
  assert.throws(() => resolveSharedQueueConfigReview({ ...COMMITTED, queue_config_review: { ...policy, self_land: "yes" } }), /self_land must be true or false/);
  assert.throws(() => resolveSharedQueueConfigReview({ ...COMMITTED, queue_config_review: { ...policy, self_land: true, extra: 1 } }), /queue_config_review must name exactly/);
});

test("Queue self-land Q5: red checks end the passed head's attempts, reported once, and nothing is merged", async () => {
  const host = fakeHost();
  const head = passedPull(host, { green: false });
  host.gh.checks.set(head, "red");
  const landed = await host.land();
  assert.equal(landed.result?.outcome, "PR_OPENED_CI_RED", JSON.stringify(landed));
  assert.equal(merges(host.gh).length, 0);
  assert.equal(host.reports.length, 1);
  assert.match(host.reports[0], /the box will not try this head again/);
  assert.equal((await host.land()).skipped, "QUEUE_LAND_NONE");
  assert.equal(host.reports.length, 1);
});

test("Queue self-land Q6: main changing one of its own files stops before any update, and a conflict is never resolved", async () => {
  const host = fakeHost();
  passedPull(host);
  host.gh.main = host.gh.commit([host.gh.main], { ...host.gh.commits.get(host.gh.main).tree, [TEST_PATH]: blob("test m") });
  // Not installed yet, so its install goes first: nothing is claimed or sent.
  const landed = await host.land();
  assert.equal(landed.skipped, "QUEUE_LAND_WAITING", JSON.stringify(landed));
  assert.match(landed.reason, /main changes .*shu901-queue\.test\.mjs since the installed revision/);
  assert.deepEqual(host.gh.writes, []);
});

test("Queue self-land Q7: a wait that times out leaves a later attempt, at most three per passed head", async () => {
  const host = fakeHost();
  const head = passedPull(host, { green: false });
  for (let attempt = 1; attempt <= QUEUE_LAND_ATTEMPTS; attempt += 1) {
    const landed = await host.land();
    assert.equal(landed.result?.outcome, "CI_TIMEOUT", `attempt ${attempt}: ${JSON.stringify(landed)}`);
    assert.equal(claimOf(host, head, attempt).outcome, "CI_TIMEOUT");
  }
  assert.match(host.reports.at(-1), /Attempt 3 of 3; the box will not try this head again/);
  assert.equal((await host.land()).skipped, "QUEUE_LAND_NONE");
  assert.equal(merges(host.gh).length, 0);
});

test("Queue self-land Q8: an attempt another worker has in flight is passed over, and a pause stops before anything is claimed", async () => {
  const host = fakeHost();
  const head = passedPull(host);
  host.put(queueLandClaim(PATHS, PR, head, 1), JSON.stringify({ pr: PR, head, attempt: 1, pid: 4242 }));
  host.put("/proc/4242", "");
  assert.equal((await host.land()).skipped, "QUEUE_LAND_NONE");
  assert.deepEqual(host.gh.writes, []);
  const paused = fakeHost();
  const pausedHead = passedPull(paused);
  paused.put(PATHS.pause, "owner\n", { mode: 0o644 });
  assert.equal((await paused.land()).paused, true);
  assert.equal(paused.files.has(queueLandClaim(PATHS, PR, pausedHead, 1)), false);
  assert.deepEqual(paused.gh.writes, []);
});

test("Queue self-land Q9: main moving between the green read and the merge sends another round, never a stale merge", async () => {
  const host = fakeHost();
  passedPull(host);
  let moved = false;
  host.gh.onMerge = () => {
    if (moved) return;
    moved = true;
    host.gh.main = host.gh.commit([host.gh.main], { ...host.gh.commits.get(host.gh.main).tree, [OTHER_PATH]: blob("page n") });
  };
  const landed = await host.land();
  assert.equal(landed.result?.outcome, "MERGED", JSON.stringify(landed));
  assert.equal(merges(host.gh).length, 2, "the refused merge, then the merge at the carried head");
  assert.equal(updates(host.gh).length, 1);
  assert.equal(landed.result.rounds, 2);
});

test("Queue self-land Q10: the listing and file rules hold on their own", () => {
  const policy = resolveQueueConfigReview(COMMITTED);
  const pull = { number: 5, state: "open", draft: false, labels: [{ name: policy.label }], base: { ref: "main", repo: { full_name: REPO } },
    head: { ref: "b", sha: sha(5), repo: { full_name: REPO } } };
  assert.equal(landablePull(pull, REPO, policy), true);
  assert.equal(landablePull({ ...pull, draft: true }, REPO, policy), false);
  assert.equal(landablePull({ ...pull, head: { ...pull.head, repo: { full_name: "someone/fork" } } }, REPO, policy), false);
  assert.equal(landablePull({ ...pull, labels: [{ name: policy.label }, { name: policy.productLabel }] }, REPO, policy), false);
  const passed = { [CONFIG_PATH]: { sha: sha(1) } };
  assert.equal(reviewedFilesHeld([{ filename: CONFIG_PATH, sha: sha(1) }], passed), null);
  assert.match(reviewedFilesHeld([], passed), /not one readable page/);
  assert.match(reviewedFilesHeld([{ filename: CONFIG_PATH, sha: sha(1), previous_filename: ".github/coordinator/service/x.mjs" }], passed), /not a queue config path/);
  assert.match(reviewedFilesHeld([{ filename: CONTRACTS_PATH, sha: sha(1) }], passed), /not one of the files the review passed/);
  assert.match(reviewedFilesHeld([{ filename: CONFIG_PATH, sha: sha(1) }], { ...passed, [CONTRACTS_PATH]: { sha: sha(2) } }), /no longer changes/);
});

test("Queue self-land Q11: a server error ends an attempt as LAND_UNREADABLE and leaves the head a later attempt; a refusal ends them", async () => {
  // A 502 on the first compare: transient, so the next start lands it.
  const host = fakeHost();
  const head = passedPull(host);
  let failures = 1;
  // The landing's own compares, not the install gate's ancestry reads.
  const landingCompare = (h, where) => where.startsWith("/compare/") && !where.startsWith(`/compare/${h.revision}...`);
  host.gh.fail = (method, where) => (landingCompare(host, where) && failures-- > 0 ? 502 : null);
  const first = await host.land();
  assert.equal(first.result?.outcome, "LAND_UNREADABLE", JSON.stringify(first));
  assert.equal(claimOf(host, head, 1).outcome, "LAND_UNREADABLE");
  assert.match(host.reports[0], /Attempt 1 of 3; a later start tries again/);
  const second = await host.land();
  assert.equal(second.result?.outcome, "MERGED", JSON.stringify(second));
  assert.equal(second.result.attempt, 2);
  // A 503 answer to the merge itself may still be a merge: the submission
  // stays on record, the next start reconciles it as not landed, and the one
  // after lands it.
  const merge = fakeHost();
  passedPull(merge);
  let mergeFailures = 1;
  merge.gh.fail = (method, where) => (where.endsWith("/merge") && mergeFailures-- > 0 ? 503 : null);
  assert.equal((await merge.land()).skipped, "QUEUE_LAND_UNRESOLVED");
  assert.equal((await merge.land()).result?.outcome, "LAND_UNREADABLE");
  assert.equal((await merge.land()).result?.outcome, "MERGED");
  // A 404 is no blip: the attempt ends LAND_ERROR, and the head is not tried again.
  const gone = fakeHost();
  passedPull(gone);
  gone.gh.fail = (method, where) => (landingCompare(gone, where) ? 404 : null);
  assert.equal((await gone.land()).result?.outcome, "LAND_ERROR");
  assert.equal((await gone.land()).skipped, "QUEUE_LAND_NONE");
  assert.equal(merges(gone.gh).length, 0);
});

test("Queue self-land Q12: a pull request Card B would not install is never landed, and is reported once", async () => {
  for (const [label, tree, why] of [
    ["another config key", { ...QUEUE_TREE, [CONFIG_PATH]: blob(nextConfigText((config) => ({ ...config,
      queue_config_review: { ...config.queue_config_review, max_heads_per_pr: 5 } }))) }, /config\.json changes queue_config_review/],
    ["an edited contract", { ...QUEUE_TREE, [CONTRACTS_PATH]: blob(nextContractsText((data) => {
      const [id] = Object.keys(data.cards);
      data.cards[id] = { ...data.cards[id], brief: `${data.cards[id].brief} (edited)` };
      return data;
    })) }, /may only gain cards: it changes/],
    ["no new queue", { [TEST_PATH]: blob("test n") }, /it would install nothing/],
  ]) {
    const host = fakeHost();
    const head = passedPull(host, { tree });
    const landed = await host.land();
    assert.equal(landed.result?.outcome, "NOT_SELF_INSTALLABLE", `${label}: ${JSON.stringify(landed)}`);
    assert.match(landed.result.reason, why, label);
    assert.deepEqual(host.gh.writes, [], `${label}: nothing sent`);
    assert.equal(claimOf(host, head).outcome, "NOT_SELF_INSTALLABLE", label);
    assert.equal(host.reports.length, 1, label);
    assert.equal((await host.land()).skipped, "QUEUE_LAND_NONE", `${label}: not tried again`);
    assert.equal(host.reports.length, 1, `${label}: reported once`);
  }
  // A queue main has that is not installed yet goes first: nothing is
  // claimed, and a later start looks again.
  const host = fakeHost();
  const head = passedPull(host);
  host.put(path.join(PATHS.checkout, CONFIG_PATH), nextConfigText((config) => ({ ...config, dispatch_scope: { issue_ids: ["SHU-9900"] } })), { mode: 0o644 });
  const waiting = await host.land();
  assert.equal(waiting.skipped, "QUEUE_LAND_WAITING", JSON.stringify(waiting));
  assert.match(waiting.reason, /config\.json at main is not the installed one yet/);
  assert.equal(host.files.has(queueLandClaim(PATHS, PR, head, 1)), false);
  assert.deepEqual(host.gh.writes, []);
});

test("Queue self-land Q13: a pause that comes while the landing lock is waited for, or a pull request that changes under it, merges nothing", async () => {
  // Another worker holds the lock; while this landing waits for it, the
  // owner pauses and the other worker lets go.
  const host = fakeHost();
  const head = passedPull(host);
  host.put(PATHS.landLock, "4343");
  host.put("/proc/4343", "");
  host.onSleep = (ms) => {
    if (ms !== LIMITS.queueLand.lockPollMs) return;
    if (!host.files.has(PATHS.landLock) || host.files.get(PATHS.landLock).text !== "4343") return;
    host.files.delete(PATHS.landLock);
    host.put(PATHS.pause, "owner\n", { mode: 0o644 });
  };
  const landed = await host.land();
  assert.equal(landed.paused, true, JSON.stringify(landed));
  assert.match(landed.reason, /while the landing lock was waited for/);
  assert.equal(merges(host.gh).length, 0);
  assert.equal(host.files.has(PATHS.landLock), false, "the lock it took is released");
  assert.equal(host.files.has(queueLandClaim(PATHS, PR, head, 1)), false, "the attempt is given back");
  assert.equal(host.reports.length, 0);
  // Relabelled with coordinator code, or turned into a draft, once the lock
  // is taken: nothing is merged, and the head is not tried again.
  for (const [label, edit] of [
    ["code label", (pull) => pull.labels.push({ name: "coordinator:code" })],
    ["draft", (pull) => { pull.draft = true; }],
  ]) {
    const relabelled = fakeHost();
    passedPull(relabelled);
    relabelled.onWrite = (file) => { if (file === PATHS.landLock) edit(relabelled.gh.pulls.get(PR)); };
    const ended = await relabelled.land();
    assert.equal(ended.result?.outcome, "LAND_NOT_ELIGIBLE", `${label}: ${JSON.stringify(ended)}`);
    assert.equal(merges(relabelled.gh).length, 0, label);
    assert.equal((await relabelled.land()).skipped, "QUEUE_LAND_NONE", label);
  }
});

test("Queue self-land Q14: a merge whose answer and readback are lost is reconciled from GitHub on a later start, never resubmitted or reported blind", async () => {
  // It merged: the next start reads it merged at the submitted head.
  const host = fakeHost();
  const head = passedPull(host);
  host.gh.mergeLost = "after";
  host.gh.fail = (method, where) => (method === "GET" && where === `/pulls/${PR}` && host.gh.pulls.get(PR).merged ? 502 : null);
  const lost = await host.land();
  assert.equal(lost.skipped, "QUEUE_LAND_UNRESOLVED", JSON.stringify(lost));
  const claim = claimOf(host, head);
  assert.equal(claim.outcome, "MERGE_UNRESOLVED");
  assert.equal(claim.submitted_head, head);
  assert.equal(host.reports.length, 0, "nothing is reported while it is unresolved");
  // Still unreadable: still unresolved, nothing sent.
  const writes = host.gh.writes.length;
  assert.equal((await host.land()).skipped, "QUEUE_LAND_NONE");
  assert.equal(host.gh.writes.length, writes);
  host.gh.fail = null;
  const settled = await host.land();
  assert.equal(settled.result?.outcome, "MERGED", JSON.stringify(settled));
  assert.equal(settled.result.reconciled, true);
  assert.equal(settled.result.merge_commit, host.gh.main);
  assert.equal(claimOf(host, head).outcome, "MERGED");
  assert.equal(merges(host.gh).length, 1, "the merge was never sent again");
  assert.equal(host.reports.length, 1);
  assert.match(host.reports[0], /MERGED/);
  assert.equal((await host.land()).skipped, "QUEUE_LAND_NONE");
  // It never reached GitHub: reconciled as not landed (that attempt spent,
  // reported once), and the next attempt merges.
  const missed = fakeHost();
  const missedHead = passedPull(missed);
  missed.gh.mergeLost = "before";
  let down = true;
  missed.gh.fail = (method, where) => (down && method === "GET" && where === `/pulls/${PR}` && missed.gh.writes.some((write) => write.where.endsWith("/merge")) ? 502 : null);
  assert.equal((await missed.land()).skipped, "QUEUE_LAND_UNRESOLVED");
  down = false;
  missed.gh.mergeLost = null;
  const notLanded = await missed.land();
  assert.equal(notLanded.result?.outcome, "LAND_UNREADABLE", JSON.stringify(notLanded));
  assert.match(notLanded.result.reason, /did not land: #872 is still open and unmerged/);
  assert.equal(missed.reports.length, 1);
  const retried = await missed.land();
  assert.equal(retried.result?.outcome, "MERGED", JSON.stringify(retried));
  assert.equal(retried.result.attempt, 2);
  assert.equal(claimOf(missed, missedHead, 1).outcome, "LAND_UNREADABLE");
  // A run that died after submitting, before writing any outcome, is
  // reconciled the same way.
  const died = fakeHost();
  const diedHead = passedPull(died);
  died.put(queueLandClaim(PATHS, PR, diedHead, 1), JSON.stringify({ pr: PR, head: diedHead, attempt: 1, pid: 4545, submitted_head: diedHead }));
  const fromDeath = await died.land();
  assert.equal(fromDeath.result?.outcome, "LAND_UNREADABLE", JSON.stringify(fromDeath));
  assert.equal(merges(died.gh).length, 0);
});

test("Queue self-land Q15: a pause that comes during the last read before the merge still wins, and nothing is submitted", async () => {
  const host = fakeHost();
  const head = passedPull(host);
  // Under the lock the landing reads the pull request twice: with its files,
  // then once more for its eligibility. The pause comes during the second.
  let underLock = 0;
  host.gh.onRequest = (method, where) => {
    if (method === "GET" && where === `/pulls/${PR}` && host.files.has(PATHS.landLock) && ++underLock === 2) host.put(PATHS.pause, "owner\n", { mode: 0o644 });
  };
  const landed = await host.land();
  assert.equal(landed.paused, true, JSON.stringify(landed));
  assert.match(landed.reason, /right before the merge was submitted/);
  assert.equal(merges(host.gh).length, 0);
  assert.equal(host.files.has(queueLandClaim(PATHS, PR, head, 1)), false, "the attempt is given back, with no head submitted");
  assert.equal(host.files.has(PATHS.landLock), false);
});

test("Queue self-land Q16: an unreconciled submission holds every new one for its pull request, even at a freshly reviewed head", async () => {
  const host = fakeHost();
  const old = passedPull(host);
  host.put(queueLandClaim(PATHS, PR, old, 1), JSON.stringify({ pr: PR, head: old, attempt: 1, pid: 4646, submitted_head: old, outcome: "MERGE_UNRESOLVED" }));
  // A new head, reviewed and passed on its own claim, green.
  const tree = { ...QUEUE_TREE, [TEST_PATH]: blob("test n2") };
  const fresh = host.gh.commit([old], { ...host.gh.commits.get(old).tree, ...tree });
  host.gh.green(fresh);
  host.gh.pulls.get(PR).head.sha = fresh;
  host.put(reviewClaim(PATHS, PR, fresh), JSON.stringify({ pr: PR, head: fresh, base: host.gh.main, revision: sha(999), outcome: "REVIEW_PASS", verdict: "PASS",
    files: Object.fromEntries(Object.entries(tree).map(([file, id]) => [file, { sha: id, additions: 1, deletions: 0 }])) }));
  // The pull request cannot be read: the old submission stays unresolved,
  // and the new head is neither claimed nor submitted.
  host.gh.fail = (method, where) => (method === "GET" && where === `/pulls/${PR}` ? 502 : null);
  const held = await host.land();
  assert.equal(held.skipped, "QUEUE_LAND_WAITING", JSON.stringify(held));
  assert.match(held.reason, /earlier merge submission is not reconciled yet/);
  assert.equal(host.files.has(queueLandClaim(PATHS, PR, fresh, 1)), false);
  assert.deepEqual(host.gh.writes, []);
  assert.equal(claimOf(host, old).outcome, "MERGE_UNRESOLVED");
  // Readable again: the old one is reconciled first (open, never merged),
  // and reported as what GitHub showed; only the next start lands the new head.
  host.gh.fail = null;
  const settled = await host.land();
  assert.equal(settled.result?.outcome, "LAND_UNREADABLE", JSON.stringify(settled));
  assert.equal(settled.result.head, old);
  assert.match(host.reports[0], /the pull request was open when it was last read/);
  assert.deepEqual(host.gh.writes, []);
  assert.deepEqual([...host.files.keys()].filter((file) => file.includes(".tmp-")), [], "records are renamed into place");
  const landed = await host.land();
  assert.equal(landed.result?.outcome, "MERGED", JSON.stringify(landed));
  assert.equal(landed.result.head, fresh);
});

test("Queue self-land Q17: a reconciled submission is reported as GitHub shows it: closed unmerged, or merged at another head", async () => {
  for (const [label, edit, outcome, wording] of [
    ["closed", (pull) => Object.assign(pull, { state: "closed" }), "LAND_ERROR", /GitHub shows the pull request closed and unmerged\./],
    ["merged elsewhere", (pull) => Object.assign(pull, { state: "closed", merged: true, merge_commit_sha: sha(777), head: { ...pull.head, sha: sha(778) } }),
      "LAND_ERROR", new RegExp(`GitHub shows the pull request merged at ${sha(778)}, not by this landing`)],
  ]) {
    const host = fakeHost();
    const head = passedPull(host);
    host.put(queueLandClaim(PATHS, PR, head, 1), JSON.stringify({ pr: PR, head, attempt: 1, pid: 4747, submitted_head: head, outcome: "MERGE_UNRESOLVED" }));
    edit(host.gh.pulls.get(PR));
    const settled = await host.land();
    assert.equal(settled.result?.outcome, outcome, `${label}: ${JSON.stringify(settled)}`);
    assert.match(host.reports[0], wording, label);
    assert.doesNotMatch(host.reports[0], /stays open/, label);
    assert.equal((await host.land()).skipped, "QUEUE_LAND_NONE", label);
  }
});

test("Queue self-land Q18: a reviewed head or main that does not descend from the installed revision is never landed", async () => {
  // The installed revision is a commit main never took: the reviewed head and
  // main both diverge from it, so Card B would refuse the merge.
  const host = fakeHost();
  host.revision = host.gh.commit([host.gh.main], { ...host.gh.commits.get(host.gh.main).tree });
  const head = passedPull(host);
  const landed = await host.land();
  assert.equal(landed.result?.outcome, "NOT_SELF_INSTALLABLE", JSON.stringify(landed));
  assert.match(landed.result.reason, /does not descend from the installed revision/);
  assert.deepEqual(host.gh.writes, [], "nothing sent");
  assert.equal(claimOf(host, head).outcome, "NOT_SELF_INSTALLABLE");
  assert.ok(host.gh.calls.some((call) => call.startsWith(`GET /compare/${host.revision}...${head}`)), "the ancestry is read, not assumed");
  // Each predicate on its own. Main moves on from the installed revision,
  // while the reviewed head was cut from main before that revision:
  const headOnly = fakeHost();
  const before = headOnly.gh.main;
  const baseTree = headOnly.gh.commits.get(before).tree;
  headOnly.revision = headOnly.gh.commit([before], { ...baseTree });
  headOnly.gh.main = headOnly.gh.commit([headOnly.revision], { ...baseTree });
  const stray = headOnly.gh.commit([before], { ...baseTree, ...QUEUE_TREE });
  headOnly.gh.green(stray);
  headOnly.gh.addPull({ head: stray });
  headOnly.put(reviewClaim(PATHS, PR, stray), JSON.stringify({ pr: PR, head: stray, base: headOnly.gh.main, revision: sha(999), outcome: "REVIEW_PASS", verdict: "PASS",
    files: Object.fromEntries(Object.entries(QUEUE_TREE).map(([file, id]) => [file, { sha: id, additions: 1, deletions: 0 }])) }));
  const strayLanded = await headOnly.land();
  assert.equal(strayLanded.result?.outcome, "NOT_SELF_INSTALLABLE", `head only: ${JSON.stringify(strayLanded)}`);
  assert.match(strayLanded.result.reason, /does not descend from the installed revision/);
  assert.equal(headOnly.gh.compare(headOnly.revision, "main").status, "ahead", "head only: main descends");
  assert.deepEqual(headOnly.gh.writes, [], "head only: nothing sent");
  // A reviewed head cut from the installed revision, while main is behind
  // it (its files still the installed ones):
  const mainOnly = fakeHost();
  const mainTree = mainOnly.gh.commits.get(mainOnly.gh.main).tree;
  mainOnly.revision = mainOnly.gh.commit([mainOnly.gh.main], { ...mainTree });
  const mainHead = mainOnly.gh.commit([mainOnly.revision], { ...mainTree, ...QUEUE_TREE });
  mainOnly.gh.green(mainHead);
  mainOnly.gh.addPull({ head: mainHead });
  mainOnly.put(reviewClaim(PATHS, PR, mainHead), JSON.stringify({ pr: PR, head: mainHead, base: mainOnly.gh.main, revision: sha(999), outcome: "REVIEW_PASS", verdict: "PASS",
    files: Object.fromEntries(Object.entries(QUEUE_TREE).map(([file, id]) => [file, { sha: id, additions: 1, deletions: 0 }])) }));
  assert.equal(mainOnly.gh.compare(mainOnly.revision, "main").status, "behind", "main only: main does not descend");
  assert.equal(mainOnly.gh.compare(mainOnly.revision, mainHead).status, "ahead", "main only: the reviewed head descends");
  const mainLanded = await mainOnly.land();
  assert.equal(mainLanded.result?.outcome, "NOT_SELF_INSTALLABLE", `main only: ${JSON.stringify(mainLanded)}`);
  assert.match(mainLanded.result.reason, /does not descend from the installed revision/);
  assert.deepEqual(mainOnly.gh.writes, [], "main only: nothing sent");
  // A revision GitHub does not know is read again later: nothing is claimed.
  const unknown = fakeHost();
  unknown.revision = "b".repeat(40);
  const unknownHead = passedPull(unknown);
  const waiting = await unknown.land();
  assert.equal(waiting.skipped, "QUEUE_LAND_WAITING", JSON.stringify(waiting));
  assert.equal(unknown.files.has(queueLandClaim(PATHS, PR, unknownHead, 1)), false);
  assert.deepEqual(unknown.gh.writes, []);
});

test("Queue self-land Q19: coordinator code main gains during the landing, carried into the pull request, is caught under the lock and nothing is merged", async () => {
  const host = fakeHost();
  const head = passedPull(host);
  // Main gains a coordinator change no install has taken, after the first
  // gate read and before the landing lock: the carry brings it in.
  let reads = 0;
  host.gh.onRequest = (method, where) => {
    if (method === "GET" && where.includes("/check-runs") && ++reads === 1) {
      host.gh.main = host.gh.commit([host.gh.main], { ...host.gh.commits.get(host.gh.main).tree, [OTHER_CODE_PATH]: blob("code m") });
    }
  };
  const landed = await host.land();
  assert.equal(landed.result?.outcome, "LAND_UNREADABLE", JSON.stringify(landed));
  assert.match(landed.result.reason, new RegExp(`main changes ${OTHER_CODE_PATH.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} since the installed revision`));
  assert.equal(merges(host.gh).length, 0, "nothing merged");
  assert.equal(updates(host.gh).length, 1, "the carry happened, and the check under the lock still held");
  assert.equal(host.files.has(PATHS.landLock), false, "the landing lock is released");
  assert.ok(head);
  // Once that change is installed, the head the review passed no longer
  // descends from the installed revision: it needs a fresh review, and is
  // never landed on the old one.
  host.gh.onRequest = null;
  host.revision = host.gh.main;
  const later = await host.land();
  assert.equal(later.result?.outcome, "NOT_SELF_INSTALLABLE", JSON.stringify(later));
  assert.equal(merges(host.gh).length, 0, "still nothing merged");
});

test("Queue self-land Q20: a queue that keeps a card Card B finds landed is refused before any landing work", async () => {
  const host = fakeHost();
  const asked = [];
  host.cardLanded = async (io, paths, id) => { asked.push(id); return true; };
  const head = passedPull(host);
  const landed = await host.land();
  assert.equal(landed.result?.outcome, "NOT_SELF_INSTALLABLE", JSON.stringify(landed));
  assert.match(landed.result.reason, /already landed/);
  assert.ok(asked.length > 0, "the landed set is read the way Card B reads it");
  assert.deepEqual(host.gh.writes, []);
  assert.equal(claimOf(host, head).outcome, "NOT_SELF_INSTALLABLE");
});

test("Queue self-land Q21: under the lock, another worker's unreconciled submission holds the merge, and a check still running leaves a later attempt", async () => {
  // Another worker records a submission for the same pull request, at another
  // head, after this landing passed its gate.
  const host = fakeHost();
  const head = passedPull(host);
  let reads = 0;
  host.gh.onRequest = (method, where) => {
    if (method === "GET" && where.includes("/check-runs") && ++reads === 1) {
      host.put(`${PATHS.stateDir}/card-queue-land-pr${PR}-${sha(77)}-1.json`, JSON.stringify({ pr: PR, head: sha(77), attempt: 1, submitted_head: sha(77) }));
    }
  };
  const held = await host.land();
  assert.equal(held.result?.outcome, "LAND_UNREADABLE", JSON.stringify(held));
  assert.match(held.result.reason, /not reconciled yet/);
  assert.equal(merges(host.gh).length, 0, "nothing submitted");
  assert.equal(claimOf(host, head).submitted_head, undefined, "this attempt never recorded a submission");
  // A check that goes back to running at the last read under the lock ends
  // the attempt for a later start, not the head.
  const rerun = fakeHost();
  const rerunHead = passedPull(rerun);
  let checkReads = 0;
  rerun.gh.onRequest = (method, where) => {
    if (method === "GET" && where.includes(`/commits/${rerunHead}/check-runs`) && ++checkReads === LIMITS.queueLand.greenReads + 1) rerun.gh.checks.set(rerunHead, "pending");
  };
  const first = await rerun.land();
  assert.equal(first.result?.outcome, "LAND_UNREADABLE", JSON.stringify(first));
  assert.equal(merges(rerun.gh).length, 0);
  rerun.gh.onRequest = null;
  rerun.gh.green(rerunHead);
  const second = await rerun.land();
  assert.equal(second.result?.outcome, "MERGED", JSON.stringify(second));
});

test("Queue self-land Q22: a coordinator file renamed on main counts under both names, and main is read at an exact commit when given", async () => {
  const calls = [];
  const answer = (files) => async (method, url) => { calls.push(url); return { ok: true, status: 200, json: async () => ({ status: "ahead", files }) }; };
  const renamed = await mainCoordinatorInstalled(answer([{ filename: "docs/old-coordinator-notes.md", previous_filename: ".github/coordinator/service/notes.mjs", status: "renamed" }]),
    REPO, sha(5), sha(6));
  assert.match(renamed ?? "", /\.github\/coordinator\/service\/notes\.mjs/, "the old name under .github/coordinator counts");
  assert.ok(calls[0].endsWith(`/compare/${sha(5)}...${sha(6)}`), "read at the exact commit");
  assert.equal(await mainCoordinatorInstalled(answer([{ filename: "src/app/page.tsx", status: "modified" }]), REPO, sha(5)), null, "a product change is no coordinator change");
  assert.match(await mainCoordinatorInstalled(answer(Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}` }))), REPO, sha(5)) ?? "", /cannot all be read/);
});

test("Queue self-land Q23: GitHub's definite merge answer is a merge even when the read after it is stale", async () => {
  const host = fakeHost();
  const head = passedPull(host);
  // The read right after the merge answers the pull request as it was before.
  const realFetch = host.gh.fetch;
  let merged = false;
  let staleView = null;
  host.io.fetch = async (url, options = {}) => {
    const where = String(url);
    if ((options.method ?? "GET") === "GET" && where.endsWith(`/pulls/${PR}`) && !merged) staleView = await (await realFetch(url, options)).json();
    if ((options.method ?? "GET") === "GET" && where.endsWith(`/pulls/${PR}`) && merged && staleView) return { ok: true, status: 200, json: async () => staleView };
    const response = await realFetch(url, options);
    if (options.method === "PUT" && where.endsWith("/merge")) merged = true;
    return response;
  };
  const landed = await host.land();
  assert.equal(landed.result?.outcome, "MERGED", JSON.stringify(landed));
  assert.equal(landed.result.merge_commit, host.gh.main);
  assert.equal(merges(host.gh).length, 1);
  assert.equal(claimOf(host, head).outcome, "MERGED");
});

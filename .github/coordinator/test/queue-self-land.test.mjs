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
  queueSelfLandOn } from "../service/card-queue-land.mjs";
import { reviewClaim } from "../service/card-run.mjs";
import { resolveQueueConfigReview } from "../workspace-scope.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const COMMITTED = JSON.parse(fs.readFileSync(path.join(HERE, "..", "config.json"), "utf8"));
const REPO = COMMITTED.pilot_repo;
const API = `https://api.github.com/repos/${REPO}`;
const START = new Date("2026-12-05T10:00:00.000Z");
const PATHS = Object.freeze({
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
const PR = 872;
const BRANCH = "claude/queue-refill";
const sha = (n) => n.toString(16).padStart(40, "0");
const blob = (text) => `b${Buffer.from(text).toString("hex")}`.padEnd(40, "0").slice(0, 40);

// A commit graph: each commit's parents and whole tree (path -> blob).
function fakeGitHub() {
  let next = 1;
  const commits = new Map();
  const commit = (parents, tree) => { const id = sha(next++); commits.set(id, { parents, tree: { ...tree } }); return id; };
  const base = commit([], { [CONFIG_PATH]: blob("config r"), [CONTRACTS_PATH]: blob("contracts r"), [OTHER_PATH]: blob("page r") });
  const gh = { commits, commit, main: base, calls: [], writes: [], checks: new Map(), pulls: new Map(), mergeableOverride: null, onMerge: null, filesOverride: null };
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
    if (method !== "GET") gh.writes.push({ method, where, body });
    let match;
    if (method === "GET" && where.startsWith("/pulls?state=open")) return answer(200, [...gh.pulls.values()].filter((p) => p.state === "open").map(pullView));
    if ((match = /^\/pulls\/(\d+)$/.exec(where)) && method === "GET") return answer(200, pullView(gh.pulls.get(Number(match[1]))));
    if ((match = /^\/pulls\/(\d+)\/files\?/.exec(where))) {
      const pull = gh.pulls.get(Number(match[1]));
      return answer(200, gh.filesOverride ?? diff(mergeBase(gh.main, pull.head.sha), pull.head.sha));
    }
    if ((match = /^\/compare\/([^.]+)\.\.\.(.+)$/.exec(where))) return answer(200, gh.compare(match[1], match[2]));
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
      if (body.sha !== pull.head.sha) return answer(409, { message: "Head branch was modified." });
      if (!gh.fresh(pull.head.sha)) return answer(405, { message: "Head branch is out of date." });
      const own = Object.fromEntries(diff(mergeBase(gh.main, pull.head.sha), pull.head.sha).map((file) => [file.filename, file.sha]));
      gh.main = commit([gh.main], { ...commits.get(gh.main).tree, ...own });
      Object.assign(pull, { state: "closed", merged: true, merge_commit_sha: gh.main });
      return answer(200, { merged: true, sha: gh.main });
    }
    return answer(404, { message: `not served: ${method} ${where}` });
  };
  return gh;
}

// The host: a state folder, the landing token, the clock, and GitHub.
function fakeHost({ gh = fakeGitHub(), config = COMMITTED } = {}) {
  const files = new Map();
  const host = { gh, files, config, clock: START.getTime(), reports: [] };
  const put = (file, text, extra = {}) => files.set(file, { text, uid: 0, mode: 0o600, ...extra });
  host.put = put;
  put(PATHS.landEnv, "SHU_LAND_GITHUB_TOKEN=land-secret-value\n");
  const fsDouble = {
    existsSync: (file) => files.has(file),
    readFileSync: (file) => { if (!files.has(file)) throw Object.assign(new Error(`ENOENT ${file}`), { code: "ENOENT" }); return files.get(file).text; },
    writeFileSync: (file, text, options = {}) => {
      if (options.flag === "wx" && files.has(file)) throw Object.assign(new Error(`EEXIST ${file}`), { code: "EEXIST" });
      files.set(file, { text: String(text), uid: 0, mode: options.mode ?? 0o644 });
    },
    unlinkSync: (file) => { if (!files.delete(file)) throw Object.assign(new Error(`ENOENT ${file}`), { code: "ENOENT" }); },
    readdirSync: (dir) => [...files.keys()].filter((file) => path.dirname(file) === dir).map((file) => path.basename(file)),
    lstatSync: (file) => {
      const entry = files.get(file);
      if (!entry) throw Object.assign(new Error(`ENOENT ${file}`), { code: "ENOENT" });
      return { isFile: () => true, isSymbolicLink: () => false, uid: entry.uid, mode: 0o100000 | entry.mode };
    },
  };
  host.io = { fs: fsDouble, fetch: gh.fetch, now: () => new Date(host.clock), sleep: (ms) => { host.clock += ms; }, delay: async () => {} };
  host.land = () => selfLandQueue({ io: host.io, paths: PATHS, config: host.config, limits: LIMITS,
    report: async ({ result }) => { host.reports.push(renderQueueLandReport(result)); return { posted: true }; } });
  return host;
}

// A queue config change off main, passed by the box review at its head.
function passedPull(host, { tree = { [CONFIG_PATH]: blob("config n") }, labels, claimFiles = null, green = true } = {}) {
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
  assert.equal(host.gh.commits.get(host.gh.main).tree[CONFIG_PATH], blob("config n"), "main now holds the passed blob");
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
  assert.equal(tree[CONFIG_PATH], blob("config n"));
  assert.equal(tree[OTHER_PATH], blob("page n"));
  assert.match(host.reports[0], new RegExp(`Brought up to main as ${carried}`));
});

test("Queue self-land Q2b: a pull request already carried up to main by an earlier attempt still lands on its passed claim", async () => {
  const host = fakeHost();
  const head = passedPull(host);
  host.gh.main = host.gh.commit([host.gh.main], { ...host.gh.commits.get(host.gh.main).tree, [OTHER_PATH]: blob("page n") });
  const carried = host.gh.commit([head, host.gh.main], { ...host.gh.commits.get(host.gh.main).tree, [CONFIG_PATH]: blob("config n") });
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
  passedPull(code, { tree: { [CONFIG_PATH]: blob("config n"), ".github/coordinator/service/card-run.mjs": blob("code n") } });
  assert.equal((await code.land()).skipped, "QUEUE_LAND_NONE");
  assert.deepEqual(code.gh.writes, []);
  // The pull request's files at its head are not the claim's: a file outside
  // the queue paths, or a passed file at another blob.
  for (const [label, served] of [
    ["code file", (files) => [...files, { filename: ".github/coordinator/service/card-run.mjs", status: "modified", sha: blob("code n"), additions: 1, deletions: 0 }]],
    ["other blob", (files) => files.map((file) => ({ ...file, sha: blob("config x") }))],
    ["product file", (files) => [...files, { filename: OTHER_PATH, status: "modified", sha: blob("page n"), additions: 1, deletions: 0 }]],
  ]) {
    const host = fakeHost();
    const head = passedPull(host);
    host.gh.filesOverride = served([{ filename: CONFIG_PATH, status: "modified", sha: blob("config n"), additions: 1, deletions: 0 }]);
    const landed = await host.land();
    assert.equal(landed.result?.outcome, "LAND_DELTA_CHANGED", `${label}: ${JSON.stringify(landed)}`);
    assert.deepEqual(host.gh.writes, [], `${label}: nothing sent`);
    assert.equal(claimOf(host, head).outcome, "LAND_DELTA_CHANGED", label);
    assert.equal((await host.land()).skipped, "QUEUE_LAND_NONE", `${label}: the head is not tried again`);
  }
});

test("Queue self-land Q4: off unless queue_config_review.self_land is true, and the committed config turns it on", async () => {
  assert.equal(COMMITTED.queue_config_review.self_land, true);
  assert.equal(queueSelfLandOn(COMMITTED), true);
  const { self_land: _on, ...policy } = COMMITTED.queue_config_review;
  for (const config of [{ ...COMMITTED, queue_config_review: policy }, { ...COMMITTED, queue_config_review: { ...policy, self_land: false } }]) {
    const host = fakeHost({ config });
    passedPull(host);
    assert.deepEqual(await host.land(), { off: true });
    assert.deepEqual(host.gh.calls, []);
  }
  assert.ok(resolveQueueConfigReview({ ...COMMITTED, queue_config_review: { ...policy, self_land: false } }));
  assert.throws(() => resolveQueueConfigReview({ ...COMMITTED, queue_config_review: { ...policy, self_land: "yes" } }), /self_land must be true or false/);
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
  host.gh.main = host.gh.commit([host.gh.main], { ...host.gh.commits.get(host.gh.main).tree, [CONFIG_PATH]: blob("config m") });
  const landed = await host.land();
  assert.equal(landed.result?.outcome, "LAND_DELTA_CHANGED", JSON.stringify(landed));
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

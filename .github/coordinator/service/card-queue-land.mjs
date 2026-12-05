// The box lands its own reviewed queue config pull requests.
//
// Card A (card-run.mjs, SHU-321) reviews a pull request labelled with
// queue_config_review.label and records a REVIEW_PASS claim naming the blob
// of every file it changed; Card B (card-install.mjs) installs main once one
// such claim covers every coordinator file main changed. Between the two a
// person had to merge. With queue_config_review.self_land true in the
// committed config, a QUEUE_DONE or QUEUE_STOPPED start does that merge
// itself, the way a card run lands its own passed card (card-land.mjs):
//
//   1. it takes the lowest open pull request that carries the queue config
//      label and neither the code nor the product label, whose passed claim
//      names queue config paths only (card-install.mjs installablePath), and
//      whose head is the passed head or a merge of main into it that keeps the
//      passed head's own files (card-land.mjs updatedHeadHolds);
//   2. the pull request's own files must be exactly the claim's paths at the
//      claim's blobs, at every head it lands and again right before the merge,
//      so the install's one-review rule still holds for what lands;
//   3. it brings the pull request up to main with GitHub's update-branch when
//      main moved (card-land.mjs updateFromMain, the card landing's carry:
//      never a conflict resolved, never a file main also changed), waits,
//      bounded, for green required checks and a mergeable pull request, and
//      carries main again at most LAND_LIMITS.baseRounds times;
//   4. under the host-wide landing lock, with main's tip still in the head, it
//      squash-merges with `sha` set to that exact head.
//
// Never a force, never a pull request with coordinator code. Each passed head
// has at most QUEUE_LAND_ATTEMPTS attempts, each claimed exclusively in the
// state folder before anything is sent, so two workers never land the same
// pull request; an outcome that a later start cannot change (red checks, a
// conflict, a moved head, an error) ends that head's attempts. Every attempt
// that ends is reported once on SHU-71. The next start installs what merged.
// Nothing here throws.
import path from "node:path";
import { github, boundedFetch, readLandToken, readCommitChecks, updatedHeadHolds, updateFromMain, mainAt, takeLandLock,
  LAND_LIMITS, LAND_LOCK } from "./card-land.mjs";
import { externalPolicy } from "./external-checks.mjs";
import { reviewPasses, installablePath } from "./card-install.mjs";
import { postRunReport, readCoordinatorCredentials, plainReason, reportMarker } from "./card-prepare.mjs";
import { resolveQueueConfigReview } from "../workspace-scope.mjs";

export const QUEUE_LAND_ATTEMPTS = 3;
// Outcomes after which a later start could not do better at the same passed
// head: the head needs a new review (or a person) first.
export const QUEUE_LAND_FINAL = Object.freeze(new Set(["MERGED", "PR_OPENED_CI_RED", "LAND_CONFLICT", "LAND_DELTA_CHANGED",
  "LAND_HEAD_MISMATCH", "LAND_ERROR"]));
export const QUEUE_LAND_TEXT = Object.freeze({
  MERGED: "merged on main; the next start installs it",
  PR_OPENED_CI_RED: "its checks are red, so it stays open for a new head",
  CI_TIMEOUT: "its checks were not green or it was not mergeable within the landing's wait",
  LAND_CONFLICT: "main does not merge cleanly into it; the box never resolves a conflict",
  LAND_DELTA_CHANGED: "main changed one of its own files, so it needs a review with main's change",
  LAND_HEAD_MISMATCH: "its head is not the head the review passed",
  LAND_BASE_MOVING: "main kept moving under it in every round",
  LAND_LOCK_HELD: "another worker held the landing lock",
  LAND_ERROR: "the landing stopped on an error",
});
const SHA_RE = /^[0-9a-f]{40}$/;
const GITHUB_PAGE = 100;

export const queueSelfLandOn = (config) => config?.queue_config_review?.self_land === true;
export const queueLandClaim = (paths, pr, head, attempt) => path.join(paths.stateDir, `card-queue-land-pr${pr}-${head}-${attempt}.json`);
export const queueLandId = (pr, head, attempt) => `queue-land-pr${pr}-${head}-${attempt}`;

function stop(code, detail) {
  throw Object.assign(new Error(detail), { landOutcome: code });
}

const hasLabel = (pull, label) => typeof label === "string" && Array.isArray(pull?.labels) && pull.labels.some((entry) => entry?.name === label);

// A listed pull request the box may land: open, ready, from a branch of the
// pilot repository into main, carrying the queue config label alone of the
// review's labels.
export function landablePull(pull, repo, policy) {
  return Number.isInteger(pull?.number) && pull.number > 0 && pull.state === "open" && pull.draft === false
    && pull.base?.ref === "main" && pull.base?.repo?.full_name === repo && pull.head?.repo?.full_name === repo
    && typeof pull.head?.ref === "string" && SHA_RE.test(pull.head?.sha ?? "")
    && hasLabel(pull, policy.label) && !hasLabel(pull, policy.codeLabel) && !hasLabel(pull, policy.productLabel);
}

// A passed claim the box may land on: every path it names is queue config.
export const queueOnlyPass = (pass) => Object.keys(pass?.files ?? {}).length > 0 && Object.keys(pass.files).every(installablePath);

// The pull request's own files (one page of pulls/{n}/files) against the
// passed claim's: the same paths, each at the claim's blob, every name (a
// rename's old one too) queue config. Returns null, or why not.
export function reviewedFilesHeld(files, passed) {
  if (!Array.isArray(files) || files.length === 0 || files.length >= GITHUB_PAGE) return "its changed files are not one readable page";
  const wanted = Object.keys(passed ?? {});
  const seen = new Set();
  for (const file of files) {
    const names = [file?.filename, ...(file?.previous_filename === undefined ? [] : [file.previous_filename])];
    const outside = names.find((name) => !installablePath(name));
    if (outside !== undefined) return `${String(outside)} is not a queue config path`;
    if (!Object.hasOwn(passed, file.filename) || seen.has(file.filename)) return `${file.filename} is not one of the files the review passed`;
    if (file.sha !== passed[file.filename]?.sha) return `${file.filename} is at ${file.sha ?? "no blob"}, not the blob ${passed[file.filename]?.sha} the review passed`;
    seen.add(file.filename);
  }
  if (seen.size !== wanted.length) return `${wanted.find((name) => !seen.has(name))} no longer changes`;
  return null;
}

async function readJson(gh, url, what) {
  const response = await gh("GET", url);
  const json = await response.json();
  if (!response.ok || json === null) stop("LAND_ERROR", `${what} cannot be read (HTTP ${response.status})`);
  return json;
}

async function filesHeld(gh, repo, pr, head, passed) {
  const pull = await readJson(gh, `https://api.github.com/repos/${repo}/pulls/${pr}`, `pull request #${pr}`);
  if (pull.head?.sha !== head) stop("LAND_HEAD_MISMATCH", `pull request #${pr} moved to ${pull.head?.sha ?? "an unknown head"} while ${head} was being checked`);
  const why = reviewedFilesHeld(await readJson(gh, `https://api.github.com/repos/${repo}/pulls/${pr}/files?per_page=${GITHUB_PAGE}`, `the files of #${pr}`), passed);
  if (why) stop("LAND_DELTA_CHANGED", `pull request #${pr} at ${head} no longer holds exactly what the review passed: ${why}`);
}

// The wait for green at one exact head: required checks green and the pull
// request mergeable, on limits.greenReads reads in a row. BEHIND when the
// checks are green but main moved past it.
async function waitGreen(io, gh, { repo, pr, head, external, deadline, limits }) {
  let streak = 0;
  let last = "no read yet";
  for (;;) {
    let pull = null;
    let checks;
    try {
      pull = await readJson(gh, `https://api.github.com/repos/${repo}/pulls/${pr}`, `pull request #${pr}`);
      checks = await readCommitChecks(gh, repo, head, external);
    } catch (error) {
      checks = { green: false, note: `a read failed: ${error.message}` };
    }
    if (pull && (pull.state !== "open" || pull.merged === true)) stop("LAND_ERROR", `pull request #${pr} is no longer open`);
    if (pull && pull.head?.sha !== head) stop("LAND_HEAD_MISMATCH", `pull request #${pr} moved to ${pull.head?.sha ?? "an unknown head"} while the landing waited at ${head}`);
    if (checks.red?.length) return { outcome: "PR_OPENED_CI_RED", reason: `red at ${head}: ${checks.red.join(", ")}` };
    if (checks.green && pull?.mergeable_state === "behind") return { outcome: "BEHIND" };
    // "unstable" is a check outside what holds the landing; the rest is green.
    const ready = checks.green === true && pull?.mergeable === true && ["clean", "unstable"].includes(pull.mergeable_state);
    streak = ready ? streak + 1 : 0;
    if (streak >= limits.greenReads) return { outcome: "GREEN" };
    if (!ready) last = checks.green ? `the pull request reads mergeable_state ${pull?.mergeable_state ?? "unknown"}` : checks.note;
    if (io.now().getTime() >= deadline) return { outcome: "CI_TIMEOUT", reason: `not green and mergeable within the landing's wait: ${last}` };
    io.sleep(Math.min(limits.pollMs, Math.max(0, deadline - io.now().getTime())));
  }
}

// One landing of one passed head. Returns { outcome, ... }; never throws.
export async function landQueuePull({ io, gh, repo, pull, pass, external, limits, landLock, paused }) {
  const pr = pull.number;
  let landHead = pull.head.sha;
  let release = null;
  const done = (outcome, extra = {}) => ({ outcome, pr, head: pass.head, ...(landHead !== pass.head ? { updated_head: landHead } : {}), ...extra });
  try {
    if (landHead !== pass.head) {
      const why = await updatedHeadHolds(gh, { repo, passed: pass.head, head: landHead });
      if (why) stop("LAND_HEAD_MISMATCH", `pull request #${pr} is at ${landHead}, not the passed ${pass.head} or a merge of main into it: ${why}`);
    }
    await filesHeld(gh, repo, pr, landHead, pass.files);
    const deadline = io.now().getTime() + limits.waitMs;
    let round = 1;
    let carry = true;
    for (;;) {
      if (carry) {
        if (paused()) return done("LAND_PAUSED", { reason: "the pause file exists; nothing more was sent" });
        landHead = await updateFromMain(io, gh, { repo, number: pr, branch: pull.head.ref, passed: pass.head, current: landHead, limits, deadline });
        await filesHeld(gh, repo, pr, landHead, pass.files);
        carry = false;
      }
      const checks = await waitGreen(io, gh, { repo, pr, head: landHead, external, deadline, limits });
      const nextRound = (why) => {
        if (round >= limits.baseRounds) return done("LAND_BASE_MOVING", { reason: `main moved under pull request #${pr} in each of ${round} rounds: ${why}` });
        if (io.now().getTime() >= deadline) return done("CI_TIMEOUT", { reason: `the landing's wait ended as main moved again: ${why}` });
        round += 1;
        carry = true;
        return null;
      };
      if (checks.outcome === "BEHIND") {
        const ended = nextRound("its checks were green but it was behind main");
        if (ended) return ended;
        continue;
      }
      if (checks.outcome !== "GREEN") return done(checks.outcome, { reason: checks.reason });
      if (paused()) return done("LAND_PAUSED", { reason: "the pause file exists; nothing was merged" });
      release = takeLandLock(io, landLock, io.now().getTime() + limits.lockWaitMs, limits);
      if (!(await mainAt(gh, repo, landHead)).fresh) {
        release();
        release = null;
        const ended = nextRound("main moved after its checks were green");
        if (ended) return ended;
        continue;
      }
      // The last look, under the lock: the same head, the same files, green.
      await filesHeld(gh, repo, pr, landHead, pass.files);
      const last = await readCommitChecks(gh, repo, landHead, external);
      if (last.green !== true) stop(last.red?.length ? "PR_OPENED_CI_RED" : "LAND_ERROR", `right before the merge the checks of ${landHead} are not green: ${last.red?.join(", ") ?? last.note}`);
      let sent = null;
      try {
        const response = await gh("PUT", `https://api.github.com/repos/${repo}/pulls/${pr}/merge`, { sha: landHead, merge_method: "squash" });
        sent = { status: response.status, body: await response.json() };
      } catch { /* the answer was lost: the pull request is read below */ }
      const after = await readJson(gh, `https://api.github.com/repos/${repo}/pulls/${pr}`, `pull request #${pr} after its merge`);
      if (after.merged === true && after.head?.sha === landHead && SHA_RE.test(after.merge_commit_sha ?? "")) {
        return done("MERGED", { merge_commit: after.merge_commit_sha, rounds: round });
      }
      // Main moved between the last look and the merge call: another round.
      if (!(await mainAt(gh, repo, landHead)).fresh) {
        release();
        release = null;
        const ended = nextRound("main moved during the merge call");
        if (ended) return ended;
        continue;
      }
      stop("LAND_ERROR", `the squash merge of pull request #${pr} at ${landHead} did not land (HTTP ${sent?.status ?? "no answer"}${sent?.body?.message ? `: ${sent.body.message}` : ""})`);
    }
  } catch (error) {
    return done(error.landOutcome ?? "LAND_ERROR", { reason: String(error.message ?? error) });
  } finally {
    release?.();
  }
}

// The attempts so far at one passed head: { inFlight, final, used }. An
// attempt whose claim names no outcome is in flight while its pid runs, and a
// used attempt once it does not.
function attempts(io, paths, pr, head) {
  const seen = { inFlight: false, final: false, used: 0 };
  for (let n = 1; n <= QUEUE_LAND_ATTEMPTS; n += 1) {
    let claim;
    try { claim = JSON.parse(io.fs.readFileSync(queueLandClaim(paths, pr, head, n), "utf8")); } catch (error) {
      if (error?.code === "ENOENT") continue;
      seen.final = true;
      continue;
    }
    seen.used += 1;
    if (QUEUE_LAND_FINAL.has(claim?.outcome)) seen.final = true;
    if (claim?.outcome === undefined && /^[1-9]\d*$/.test(String(claim?.pid ?? "")) && io.fs.existsSync(`/proc/${claim.pid}`)) seen.inFlight = true;
  }
  return seen;
}

export function renderQueueLandReport(result) {
  const lines = [
    reportMarker(result.activation_id),
    `Queue config pull request #${result.pr}, passed by the box review at ${result.head}: ${result.outcome}, ${QUEUE_LAND_TEXT[result.outcome] ?? "an outcome this runner does not know"}.`,
    "Landed by the card-run timer once the installed queue was done or stopped (queue_config_review.self_land).",
  ];
  if (result.updated_head) lines.push(`Brought up to main as ${result.updated_head}, its own files still the blobs the review passed.`);
  if (result.merge_commit) lines.push(`Merge commit: ${result.merge_commit}.`);
  if (result.reason) lines.push(`Reason: ${plainReason(result.reason)}`);
  lines.push(result.outcome === "MERGED" ? "Nothing else was changed."
    : `Attempt ${result.attempt} of ${QUEUE_LAND_ATTEMPTS}; ${QUEUE_LAND_FINAL.has(result.outcome) || result.attempt >= QUEUE_LAND_ATTEMPTS ? "the box will not try this head again" : "a later start tries again"}. The pull request stays open and unmerged.`);
  return lines.join("\n");
}

async function defaultReport({ io, paths, limits, result }) {
  let credentials = null;
  try { credentials = readCoordinatorCredentials(io, paths.coordinatorEnv); } catch { /* the report says it had none */ }
  return postRunReport({ io, credentials, result, timeoutMs: limits.reportTimeoutMs ?? LAND_LIMITS.requestTimeoutMs, render: renderQueueLandReport });
}

// One self-landing per start, at most. Returns { off } when it is not on,
// { skipped, reason } when nothing was landed, { paused } when the pause file
// appeared, or { result } for an attempt that ended and was reported.
export async function selfLandQueue({ io, paths, config, limits = {}, report = defaultReport }) {
  if (!queueSelfLandOn(config)) return { off: true };
  let policy;
  try { policy = resolveQueueConfigReview(config); } catch (error) { return { skipped: "QUEUE_LAND_CONFIG", reason: error.message }; }
  if (!policy) return { off: true };
  const repo = config?.pilot_repo;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo ?? "")) return { skipped: "QUEUE_LAND_CONFIG", reason: "pilot_repo must name one GitHub repository" };
  const land = { ...LAND_LIMITS, ...(limits.landWaitMs ? { waitMs: limits.landWaitMs } : {}), ...(limits.landPollMs ? { pollMs: limits.landPollMs } : {}),
    ...(limits.landRequestTimeoutMs ? { requestTimeoutMs: limits.landRequestTimeoutMs } : {}), ...(limits.queueLand ?? {}) };
  const paused = () => io.fs.existsSync(paths.pause);
  let passes;
  try { passes = reviewPasses(io, paths).filter(queueOnlyPass); } catch (error) { return { skipped: "QUEUE_LAND_UNREADABLE", reason: error.message }; }
  if (!passes.length) return { skipped: "QUEUE_LAND_NONE", reason: "no queue config pull request has a review PASS" };
  let custody;
  try { custody = readLandToken(io, paths.landEnv); } catch { custody = { token: null, refused: "the landing token file cannot be read" }; }
  if (!custody.token) return { skipped: "QUEUE_LAND_NO_TOKEN", reason: custody.refused ?? custody.reason ?? "no landing token" };
  const gh = github(boundedFetch(io, land.requestTimeoutMs, { attempts: land.networkAttempts, waitMs: land.networkRetryWaitMs }), custody.token);
  let open;
  try {
    open = await readJson(gh, `https://api.github.com/repos/${repo}/pulls?state=open&base=main&per_page=${GITHUB_PAGE}`, "the open pull requests");
    if (!Array.isArray(open) || open.length >= GITHUB_PAGE) stop("LAND_ERROR", "the open pull requests are not one readable page");
  } catch (error) {
    return { skipped: "QUEUE_LAND_UNREADABLE", reason: error.message };
  }
  const external = externalPolicy(config);
  for (const pull of open.filter((entry) => landablePull(entry, repo, policy)).sort((a, b) => a.number - b.number)) {
    // The passed head it is at, or one it was carried from; newest claim
    // order does not matter, since only one can hold.
    const mine = passes.filter((pass) => pass.pr === pull.number);
    let pass = mine.find((entry) => entry.head === pull.head.sha) ?? null;
    if (!pass) {
      for (const entry of mine) {
        if (!(await updatedHeadHolds(gh, { repo, passed: entry.head, head: pull.head.sha }))) { pass = entry; break; }
      }
    }
    if (!pass) continue;
    const seen = attempts(io, paths, pull.number, pass.head);
    if (seen.inFlight || seen.final || seen.used >= QUEUE_LAND_ATTEMPTS) continue;
    if (paused()) return { paused: true, reason: `${paths.pause} exists` };
    const attempt = seen.used + 1;
    const claim = queueLandClaim(paths, pull.number, pass.head, attempt);
    const claimed = { pr: pull.number, head: pass.head, attempt, pid: process.pid, claimed_at: io.now().toISOString() };
    try {
      io.fs.writeFileSync(claim, `${JSON.stringify(claimed)}\n`, { mode: 0o600, flag: "wx" });
    } catch (error) {
      if (error?.code === "EEXIST") continue;
      return { skipped: "QUEUE_LAND_UNREADABLE", reason: `${claim} cannot be written: ${error?.code ?? error?.message}` };
    }
    const ended = await landQueuePull({ io, gh, repo, pull, pass, external, limits: land, landLock: paths.landLock ?? LAND_LOCK, paused });
    if (ended.outcome === "LAND_PAUSED") {
      // Nothing was merged: the attempt is given back for after the pause.
      try { io.fs.unlinkSync(claim); } catch { /* it then counts as used */ }
      return { paused: true, reason: ended.reason };
    }
    const result = { ok: ended.outcome === "MERGED", kind: "queue-land", trigger: "timer", activation_id: queueLandId(pull.number, pass.head, attempt),
      attempt, ...ended };
    try {
      io.fs.writeFileSync(claim, `${JSON.stringify({ ...claimed, outcome: ended.outcome, ...(ended.merge_commit ? { merge_commit: ended.merge_commit } : {}),
        ended_at: io.now().toISOString() })}\n`, { mode: 0o600 });
    } catch (error) {
      result.claim_error = error?.code ?? "CLAIM_WRITE_FAILED";
    }
    let posted;
    try { posted = await report({ io, paths, limits, result }); } catch (error) { posted = { posted: false, reason: plainReason(error.message) }; }
    return { result: { ...result, claim, report: posted } };
  }
  return { skipped: "QUEUE_LAND_NONE", reason: "no reviewed queue config pull request is ready to land" };
}

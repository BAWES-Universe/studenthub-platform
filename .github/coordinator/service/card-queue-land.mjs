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
//      and Card B's own gate (selfInstallGate) must admit that change over the
//      installed config and contracts, so nothing lands that would then wait
//      on a person to install;
//   3. it brings the pull request up to main with GitHub's update-branch when
//      main moved (card-land.mjs updateFromMain, the card landing's carry:
//      never a conflict resolved, never a file main also changed), waits,
//      bounded, for green required checks and a mergeable pull request, and
//      carries main again at most LAND_LIMITS.baseRounds times;
//   4. under the host-wide landing lock, with main's tip still in the head,
//      no pause, and the pull request still open, ready and labelled as it was
//      taken, it records the head it submits and squash-merges with `sha` set
//      to that exact head. A merge whose answer and readback are both lost is
//      MERGE_UNRESOLVED: never reported or resubmitted as it stands, and
//      reconciled read-only from GitHub by the next start before anything else.
//
// Never a force, never a pull request with coordinator code. Each passed head
// has at most QUEUE_LAND_ATTEMPTS attempts, each claimed exclusively in the
// state folder before anything is sent, so two workers never land the same
// pull request; an outcome that a later start cannot change (red checks, a
// conflict, a moved head, an error) ends that head's attempts; GitHub's server
// errors, rate limits and lost answers (LAND_UNREADABLE) do not. Every attempt
// that ends is reported once on SHU-71. The next start installs what merged.
// Nothing here throws.
import path from "node:path";
import { createHash } from "node:crypto";
import { github, boundedFetch, readLandToken, readCommitChecks, updatedHeadHolds, updateFromMain, mainAt, takeLandLock,
  LAND_LIMITS, LAND_LOCK } from "./card-land.mjs";
import { externalPolicy } from "./external-checks.mjs";
import { reviewPasses, installablePath, selfInstallGate, CONFIG_PATH, CONTRACTS_PATH } from "./card-install.mjs";
import { postRunReport, readCoordinatorCredentials, plainReason, reportMarker } from "./card-prepare.mjs";
import { resolveQueueConfigReview } from "../workspace-scope.mjs";

export const QUEUE_LAND_ATTEMPTS = 3;
// Outcomes after which a later start could not do better at the same passed
// head: the head needs a new review (or a person) first.
export const QUEUE_LAND_FINAL = Object.freeze(new Set(["MERGED", "PR_OPENED_CI_RED", "LAND_CONFLICT", "LAND_DELTA_CHANGED",
  "LAND_HEAD_MISMATCH", "LAND_ERROR", "NOT_SELF_INSTALLABLE", "LAND_NOT_ELIGIBLE"]));
// A merge call whose answer and readback were both lost: it may have landed.
// Its claim keeps the head it submitted, it is never reported or retried as
// it stands, and a later start reconciles it from GitHub first.
export const MERGE_UNRESOLVED = "MERGE_UNRESOLVED";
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
  LAND_UNREADABLE: "GitHub did not answer (a server error, a rate limit or a lost connection), so a later start tries again",
  NOT_SELF_INSTALLABLE: "the box's self-install would not install it, so it stays for a person",
  MERGE_UNRESOLVED: "its merge call's answer and readback were both lost; a later start reconciles it from GitHub",
  LAND_NOT_ELIGIBLE: "right before the merge it was no longer a ready queue config pull request (closed, draft, relabelled or retargeted)",
});
const SHA_RE = /^[0-9a-f]{40}$/;
const GITHUB_PAGE = 100;

export const queueSelfLandOn = (config) => config?.queue_config_review?.self_land === true;
export const queueLandClaim = (paths, pr, head, attempt) => path.join(paths.stateDir, `card-queue-land-pr${pr}-${head}-${attempt}.json`);
export const queueLandId = (pr, head, attempt) => `queue-land-pr${pr}-${head}-${attempt}`;

function stop(code, detail, extra = {}) {
  throw Object.assign(new Error(detail), { landOutcome: code, landExtra: extra });
}

// What GitHub showed of a pull request that is no longer open, for the report.
const observedState = (pull) => (pull?.merged === true ? { pr_state: "merged", merged_head: pull.head?.sha ?? null } : pull?.state === "closed" ? { pr_state: "closed" } : {});

// A claim record is replaced whole or not at all: written beside, then renamed.
function writeRecord(io, file, record) {
  const temp = `${file}.tmp-${process.pid}`;
  io.fs.writeFileSync(temp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  io.fs.renameSync(temp, file);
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

// A server error or a rate limit says nothing about the pull request: a later
// start may read it. Any other refusal is final for the attempt.
export const transientStatus = (status) => status === 429 || (Number.isInteger(status) && status >= 500);

async function readJson(gh, url, what) {
  const response = await gh("GET", url);
  const json = await response.json();
  if (!response.ok || json === null) stop(transientStatus(response.status) ? "LAND_UNREADABLE" : "LAND_ERROR", `${what} cannot be read (HTTP ${response.status})`);
  return json;
}

// git's own blob id of a text, so a blob read from GitHub is checked to be the
// one the review passed, and the installed checkout's files are compared with
// main's by id.
export const gitBlobSha = (text) => createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest("hex");
const STATUS_CODE = Object.freeze({ added: "A", modified: "M", removed: "D", renamed: "R", copied: "C", changed: "T" });

// Whether main is exactly what the box installed, as far as the coordinator
// goes: main descends from the installed revision and changes nothing under
// .github/coordinator since it. Coordinator work main has that is not
// installed yet goes first, so a queue change never lands on top of it.
// Returns null when it holds, else why (read again later).
export async function mainCoordinatorInstalled(gh, repo, revision, at = "main") {
  const compared = await readJson(gh, `https://api.github.com/repos/${repo}/compare/${revision}...${at}`, `main${at === "main" ? "" : ` at ${at}`} against the installed revision`);
  if (compared?.status !== "ahead" && compared?.status !== "identical") return `main does not descend from the installed revision ${revision} (${compared?.status ?? "unknown"})`;
  const files = Array.isArray(compared.files) ? compared.files : null;
  // GitHub lists at most 300 files in a compare: more cannot be checked.
  if (files === null || files.length >= 300) return "the files main changed since the installed revision cannot all be read";
  // A rename counts under both of its names.
  const coordinator = files.flatMap((file) => [file?.filename, file?.previous_filename])
    .filter((name) => String(name ?? "").startsWith(".github/coordinator/"));
  if (coordinator.length) return `main changes ${coordinator.join(", ")} since the installed revision; that install goes first`;
  return null;
}

// Whether Card B would install this pull request's change once it is main:
// selfInstallGate itself, fed the installed config and contracts (the
// checkout's), the pull request's own texts at its passed blobs, its own files
// as the changes, and its own claim as the one review. Checks are the
// landing's to judge, so they read green here. Returns { ok }, { transient,
// reason } (read again later; nothing claimed), or { refused }.
export async function installGate({ io, gh, repo, paths, revision, pass, files, cardLanded = async () => false }) {
  try {
    if (!SHA_RE.test(revision ?? "")) return { transient: true, reason: "the installed revision is unknown" };
    const installed = {};
    for (const file of [CONFIG_PATH, CONTRACTS_PATH]) installed[file] = String(io.fs.readFileSync(path.join(paths.checkout, file), "utf8"));
    // Main must hold the installed queue: a queue main has that is not
    // installed yet goes first (its install runs before this landing).
    const listing = await readJson(gh, `https://api.github.com/repos/${repo}/contents/.github/coordinator?ref=main`, "the coordinator folder at main");
    for (const file of [CONFIG_PATH, CONTRACTS_PATH]) {
      const entry = Array.isArray(listing) ? listing.find((item) => item?.path === file) : null;
      if (entry?.sha !== gitBlobSha(installed[file])) return { transient: true, reason: `${file} at main is not the installed one yet` };
    }
    const texts = {};
    for (const file of [CONFIG_PATH, CONTRACTS_PATH]) {
      const sha = pass.files[file]?.sha;
      if (!sha) { texts[file] = installed[file]; continue; }
      const read = await readJson(gh, `https://api.github.com/repos/${repo}/git/blobs/${sha}`, `${file} at ${sha}`);
      const text = read?.encoding === "base64" ? Buffer.from(String(read.content ?? ""), "base64").toString("utf8") : null;
      if (text === null || gitBlobSha(text) !== sha) return { refused: `${file} cannot be read at the blob ${sha} the review passed` };
      texts[file] = text;
    }
    // Card B installs only a main that descends from the installed revision,
    // so the reviewed head and main itself must both descend from it; that is
    // read from GitHub, never assumed.
    const descends = [];
    const compared = await readJson(gh, `https://api.github.com/repos/${repo}/compare/${revision}...${pass.head}`, `the ancestry of the reviewed head ${pass.head}`);
    descends.push(compared?.status === "ahead" || compared?.status === "identical");
    const mainWhy = await mainCoordinatorInstalled(gh, repo, revision);
    if (mainWhy && !/does not descend/.test(mainWhy)) return { transient: true, reason: mainWhy };
    descends.push(!mainWhy);
    // The cards Card B would find landed, read the way it reads them.
    const nextScope = (() => { try { return JSON.parse(texts[CONFIG_PATH])?.dispatch_scope?.issue_ids; } catch { return null; } })();
    const landed = [];
    for (const id of Array.isArray(nextScope) ? nextScope : []) if (await cardLanded(io, paths, id)) landed.push(id);
    const gate = selfInstallGate({
      revision, main: pass.head, descends: descends.every(Boolean),
      changes: files.map((file) => ({ status: STATUS_CODE[file.status] ?? String(file.status), path: file.filename })),
      blobs: Object.fromEntries(files.map((file) => [file.filename, file.sha])),
      configs: { installed: installed[CONFIG_PATH], main: texts[CONFIG_PATH] },
      contractTexts: { installed: installed[CONTRACTS_PATH], main: texts[CONTRACTS_PATH] },
      passes: [pass], landed, checks: { green: true },
    });
    if (gate.ok) return { ok: true };
    if (gate.transient) return { transient: true, reason: gate.reason };
    return { refused: gate.quiet ? `it would install nothing: ${gate.reason}` : gate.reason };
  } catch (error) {
    return { transient: true, reason: `the self-install check cannot be read: ${error.message}` };
  }
}

async function filesHeld(gh, repo, pr, head, passed) {
  const pull = await readJson(gh, `https://api.github.com/repos/${repo}/pulls/${pr}`, `pull request #${pr}`);
  if (pull.head?.sha !== head) stop("LAND_HEAD_MISMATCH", `pull request #${pr} moved to ${pull.head?.sha ?? "an unknown head"} while ${head} was being checked`);
  const files = await readJson(gh, `https://api.github.com/repos/${repo}/pulls/${pr}/files?per_page=${GITHUB_PAGE}`, `the files of #${pr}`);
  const why = reviewedFilesHeld(files, passed);
  if (why) stop("LAND_DELTA_CHANGED", `pull request #${pr} at ${head} no longer holds exactly what the review passed: ${why}`);
  return files;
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
    if (pull && (pull.state !== "open" || pull.merged === true)) stop("LAND_ERROR", `pull request #${pr} is no longer open`, observedState(pull));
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
export async function landQueuePull({ io, gh: send, repo, pull, pass, policy, external, limits, landLock, paused, revision = null, heldElsewhere = () => null, submitting = () => {} }) {
  const pr = pull.number;
  // Whether GitHub's last answer was a server error, a rate limit or no
  // answer at all: an error it ends in is then LAND_UNREADABLE, which leaves
  // the head's next attempt to a later start, not LAND_ERROR, which ends them.
  const lastCall = { transient: false };
  const gh = async (...args) => {
    try {
      const response = await send(...args);
      lastCall.transient = transientStatus(response?.status);
      return response;
    } catch (error) {
      lastCall.transient = true;
      throw error;
    }
  };
  let landHead = pull.head.sha;
  let release = null;
  const done = (outcome, extra = {}) => ({ outcome, pr, head: pass.head, ...(landHead !== pass.head ? { updated_head: landHead } : {}), ...extra });
  try {
    if (landHead !== pass.head) {
      const why = await updatedHeadHolds(gh, { repo, passed: pass.head, head: landHead });
      if (why) stop(lastCall.transient ? "LAND_UNREADABLE" : "LAND_HEAD_MISMATCH", `pull request #${pr} is at ${landHead}, not the passed ${pass.head} or a merge of main into it: ${why}`);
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
      // A pause that came while the lock was waited for wins.
      if (paused()) return done("LAND_PAUSED", { reason: "the pause file appeared while the landing lock was waited for; nothing was merged" });
      const at = await mainAt(gh, repo, landHead);
      if (!at.fresh) {
        release();
        release = null;
        const ended = nextRound("main moved after its checks were green");
        if (ended) return ended;
        continue;
      }
      // The last look, under the lock: main at the exact commit the head
      // carries still holds only installed coordinator code (a carry may have
      // brought in more), the same head, the same files, green. Main moving
      // past that commit after this is refused by GitHub itself: main is
      // strict, so a head behind it cannot merge, and that sends another
      // round, which looks again.
      if (revision !== null) {
        const why = await mainCoordinatorInstalled(gh, repo, revision, at.main);
        if (why) stop("LAND_UNREADABLE", `right before the merge of #${pr}: ${why}`);
      }
      await filesHeld(gh, repo, pr, landHead, pass.files);
      const last = await readCommitChecks(gh, repo, landHead, external);
      // Only a red check ends the head; one still running leaves it a later attempt.
      if (last.green !== true) stop(last.red?.length ? "PR_OPENED_CI_RED" : "LAND_UNREADABLE", `right before the merge the checks of ${landHead} are not green: ${last.red?.join(", ") ?? last.note}`);
      // Right before the write: no pause, and still the very pull request
      // this landing took: open, ready, same repository and base, the queue
      // label alone, at the head it checked.
      if (paused()) return done("LAND_PAUSED", { reason: "the pause file appeared right before the merge; nothing was merged" });
      const now = await readJson(gh, `https://api.github.com/repos/${repo}/pulls/${pr}`, `pull request #${pr}`);
      if (now.head?.sha !== landHead) stop("LAND_HEAD_MISMATCH", `pull request #${pr} moved to ${now.head?.sha ?? "an unknown head"} right before the merge of ${landHead}`);
      if (!landablePull(now, repo, policy) || now.head?.ref !== pull.head.ref) stop("LAND_NOT_ELIGIBLE", `pull request #${pr} is no longer an open, ready queue config pull request into main from ${pull.head.ref}`, observedState(now));
      // Another worker's submission for this pull request, at any head, that
      // is not reconciled yet holds this one, read again under the lock.
      const heldBy = heldElsewhere();
      if (heldBy) stop("LAND_UNREADABLE", `right before the merge of #${pr}: ${heldBy}`);
      // That read was awaited: a pause that came during it still wins.
      if (paused()) return done("LAND_PAUSED", { reason: "the pause file appeared right before the merge was submitted; nothing was merged" });
      // The head about to be submitted is on record first, so a merge whose
      // answer is lost is reconciled, never resubmitted blind.
      submitting(landHead);
      let sent = null;
      try {
        const response = await gh("PUT", `https://api.github.com/repos/${repo}/pulls/${pr}/merge`, { sha: landHead, merge_method: "squash" });
        sent = { status: response.status, body: await response.json() };
      } catch { /* the answer was lost: the pull request is read below */ }
      // GitHub's own yes is a merge, whatever a read after it shows.
      if (sent?.status === 200 && sent.body?.merged === true && SHA_RE.test(sent.body?.sha ?? "")) return done("MERGED", { merge_commit: sent.body.sha, rounds: round });
      let after = null;
      try {
        after = await readJson(gh, `https://api.github.com/repos/${repo}/pulls/${pr}`, `pull request #${pr} after its merge`);
      } catch (error) {
        // A definite no, unread back, is no merge; anything else may be one.
        if (sent && sent.status >= 400 && !transientStatus(sent.status)) stop("LAND_UNREADABLE", `the squash merge of #${pr} at ${landHead} was refused (HTTP ${sent.status}) and the pull request could not be read back: ${error.message}`);
        return done(MERGE_UNRESOLVED, { submitted_head: landHead, reason: `the merge call for #${pr} at ${landHead} ${sent ? `answered HTTP ${sent.status}` : "got no answer"} and the pull request could not be read back (${error.message}); a later start reconciles it from GitHub before anything else` });
      }
      if (after.merged === true && after.head?.sha === landHead && SHA_RE.test(after.merge_commit_sha ?? "")) {
        return done("MERGED", { merge_commit: after.merge_commit_sha, rounds: round });
      }
      // No answer, an answer that is no definite no, or a read that may be
      // older than the merge: the submission stays on record and a later
      // start reconciles it from GitHub, never reported as a failure.
      if (!sent || sent.status < 400 || transientStatus(sent.status)) {
        return done(MERGE_UNRESOLVED, { submitted_head: landHead, reason: `the merge call for #${pr} at ${landHead} ${sent ? `answered HTTP ${sent.status}` : "got no answer"} and the pull request read back unmerged; a later start reconciles it from GitHub before anything else` });
      }
      // Main moved between the last look and the merge call: another round.
      if (!(await mainAt(gh, repo, landHead)).fresh) {
        release();
        release = null;
        const ended = nextRound("main moved during the merge call");
        if (ended) return ended;
        continue;
      }
      stop(!sent || transientStatus(sent.status) ? "LAND_UNREADABLE" : "LAND_ERROR", `the squash merge of pull request #${pr} at ${landHead} did not land (HTTP ${sent?.status ?? "no answer"}${sent?.body?.message ? `: ${sent.body.message}` : ""})`);
    }
  } catch (error) {
    const outcome = error.landOutcome ?? "LAND_ERROR";
    return done(outcome === "LAND_ERROR" && lastCall.transient ? "LAND_UNREADABLE" : outcome, { ...(error.landExtra ?? {}), reason: String(error.message ?? error) });
  } finally {
    release?.();
  }
}

// The attempts so far at one passed head: { inFlight, final, used }. An
// attempt whose claim names no outcome is in flight while its pid runs, and a
// used attempt once it does not.
function attempts(io, paths, pr, head) {
  const seen = { inFlight: false, final: false, used: 0, unresolved: false };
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
    else if (unresolvedClaim(claim)) seen.unresolved = true;
  }
  return seen;
}

// A claim whose merge may have landed unseen: one recorded MERGE_UNRESOLVED,
// or one that submitted a head and never wrote an outcome (its run died).
const unresolvedClaim = (claim) => SHA_RE.test(claim?.submitted_head ?? "") && (claim.outcome === MERGE_UNRESOLVED || claim.outcome === undefined);
const CLAIM_RE = /^card-queue-land-pr([1-9]\d*)-([0-9a-f]{40})-([1-9])\.json$/;

// Reads only: what GitHub says of each unresolved merge, before any retry or
// report. Merged at the submitted head is MERGED; open and unmerged is a
// merge that never landed (that attempt is spent, a later one may follow);
// closed unmerged, or merged at another head, ends the head's attempts. An
// unreadable pull request leaves the claim unresolved. Returns the results
// to report, each with its claim rewritten.
// Every claim with a submitted head still unresolved (no network), by number.
function unresolvedClaims(io, paths) {
  const found = [];
  for (const file of io.fs.readdirSync(paths.stateDir)) {
    const match = CLAIM_RE.exec(file);
    if (!match) continue;
    let claim;
    try { claim = JSON.parse(io.fs.readFileSync(path.join(paths.stateDir, file), "utf8")); } catch { continue; }
    if (unresolvedClaim(claim)) found.push({ file, match, claim });
  }
  return found;
}

async function reconcileUnresolved({ io, gh, repo, paths, found = unresolvedClaims(io, paths) }) {
  const results = [];
  // Pull requests with a submitted head still unresolved: no new submission
  // for them, at any head, until every earlier one is reconciled.
  const held = new Set();
  for (const { file, match, claim } of found) {
    const full = path.join(paths.stateDir, file);
    const pr = Number(match[1]);
    held.add(pr);
    if (claim.outcome === undefined && /^[1-9]\d*$/.test(String(claim.pid ?? "")) && io.fs.existsSync(`/proc/${claim.pid}`)) continue;
    let pull;
    try { pull = await readJson(gh, `https://api.github.com/repos/${repo}/pulls/${pr}`, `pull request #${pr}`); } catch { continue; }
    const submitted = claim.submitted_head;
    const ended = pull.merged === true && pull.head?.sha === submitted && SHA_RE.test(pull.merge_commit_sha ?? "")
      ? { outcome: "MERGED", merge_commit: pull.merge_commit_sha }
      : pull.state === "open" && pull.merged === false
        ? { outcome: "LAND_UNREADABLE", reason: `the merge submitted at ${submitted} did not land: #${pr} is still open and unmerged` }
        : { outcome: "LAND_ERROR", ...observedState(pull), reason: `the merge submitted at ${submitted} is not what GitHub shows: #${pr} is ${pull.merged === true ? `merged at ${pull.head?.sha ?? "an unknown head"}` : "closed unmerged"}` };
    const head = match[2];
    const attempt = Number(match[3]);
    const record = { ...claim, ...ended, reconciled_at: io.now().toISOString() };
    try { writeRecord(io, full, record); } catch { continue; }
    results.push({ ok: ended.outcome === "MERGED", kind: "queue-land", trigger: "timer", activation_id: queueLandId(pr, head, attempt), attempt,
      pr, head, ...(submitted !== head ? { updated_head: submitted } : {}), ...ended, reconciled: true, claim: full });
  }
  // Held still: those whose claims were not all settled above.
  for (const pr of [...held]) {
    if (!found.some((entry) => Number(entry.match[1]) === pr && unresolvedClaim(readClaim(io, path.join(paths.stateDir, entry.file))))) held.delete(pr);
  }
  return { results, held };
}

function readClaim(io, file) {
  try { return JSON.parse(io.fs.readFileSync(file, "utf8")); } catch { return null; }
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
    : `Attempt ${result.attempt} of ${QUEUE_LAND_ATTEMPTS}; ${QUEUE_LAND_FINAL.has(result.outcome) || result.attempt >= QUEUE_LAND_ATTEMPTS ? "the box will not try this head again" : "a later start tries again"}. ${
      result.pr_state === "closed" ? "GitHub shows the pull request closed and unmerged."
        : result.pr_state === "merged" ? `GitHub shows the pull request merged${result.merged_head ? ` at ${result.merged_head}` : ""}, not by this landing; the box did nothing further.`
          : "The box merged nothing; the pull request was open when it was last read."}`);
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
export async function selfLandQueue({ io, paths, config, revision, limits = {}, report = defaultReport, cardLanded = async () => false }) {
  if (!queueSelfLandOn(config)) return { off: true };
  let policy;
  // self_land is read here, not by workspace-scope.mjs: that file is a
  // person's install (card-install.mjs OWNER_ONLY_PATHS), so its key check
  // learns self_land only when a person installs it, at activation.
  const { self_land: _selfLand, ...reviewPolicy } = config.queue_config_review;
  try { policy = resolveQueueConfigReview({ ...config, queue_config_review: reviewPolicy }); } catch (error) { return { skipped: "QUEUE_LAND_CONFIG", reason: error.message }; }
  if (!policy) return { off: true };
  const repo = config?.pilot_repo;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo ?? "")) return { skipped: "QUEUE_LAND_CONFIG", reason: "pilot_repo must name one GitHub repository" };
  const land = { ...LAND_LIMITS, ...(limits.landWaitMs ? { waitMs: limits.landWaitMs } : {}), ...(limits.landPollMs ? { pollMs: limits.landPollMs } : {}),
    ...(limits.landRequestTimeoutMs ? { requestTimeoutMs: limits.landRequestTimeoutMs } : {}), ...(limits.queueLand ?? {}) };
  const paused = () => io.fs.existsSync(paths.pause);
  let passes;
  let found;
  try { passes = reviewPasses(io, paths).filter(queueOnlyPass); found = unresolvedClaims(io, paths); }
  catch (error) { return { skipped: "QUEUE_LAND_UNREADABLE", reason: error.message }; }
  if (!passes.length && !found.length) return { skipped: "QUEUE_LAND_NONE", reason: "no queue config pull request has a review PASS" };
  let custody;
  try { custody = readLandToken(io, paths.landEnv); } catch { custody = { token: null, refused: "the landing token file cannot be read" }; }
  if (!custody.token) return { skipped: "QUEUE_LAND_NO_TOKEN", reason: custody.refused ?? custody.reason ?? "no landing token" };
  const gh = github(boundedFetch(io, land.requestTimeoutMs, { attempts: land.networkAttempts, waitMs: land.networkRetryWaitMs }), custody.token);
  // An earlier merge whose outcome was lost is settled first, before any
  // PASS claim is looked at; its pull request takes no new submission, at any
  // head, while one of its earlier ones stays unresolved.
  const { results: reconciled, held } = await reconcileUnresolved({ io, gh, repo, paths, found });
  if (reconciled.length) {
    const reported = [];
    for (const result of reconciled) {
      let posted;
      try { posted = await report({ io, paths, limits, result }); } catch (error) { posted = { posted: false, reason: plainReason(error.message) }; }
      reported.push({ ...result, report: posted });
    }
    return { result: reported[0], ...(reported.length > 1 ? { more: reported.slice(1) } : {}) };
  }
  let open;
  try {
    open = await readJson(gh, `https://api.github.com/repos/${repo}/pulls?state=open&base=main&per_page=${GITHUB_PAGE}`, "the open pull requests");
    if (!Array.isArray(open) || open.length >= GITHUB_PAGE) stop("LAND_ERROR", "the open pull requests are not one readable page");
  } catch (error) {
    return { skipped: "QUEUE_LAND_UNREADABLE", reason: error.message };
  }
  const external = externalPolicy(config);
  let waiting = null;
  for (const pull of open.filter((entry) => landablePull(entry, repo, policy)).sort((a, b) => a.number - b.number)) {
    if (held.has(pull.number)) { waiting = `#${pull.number}: an earlier merge submission is not reconciled yet`; continue; }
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
    if (seen.inFlight || seen.unresolved || seen.final || seen.used >= QUEUE_LAND_ATTEMPTS) continue;
    // Never land what Card B would then refuse to install: a refusal ends
    // this head's attempts (reported once); a read that failed claims nothing.
    let gate;
    try {
      const files = await readJson(gh, `https://api.github.com/repos/${repo}/pulls/${pull.number}/files?per_page=${GITHUB_PAGE}`, `the files of #${pull.number}`);
      const why = reviewedFilesHeld(files, pass.files);
      // A file list that is not what the review passed ends the head here,
      // never passed through ungated to the landing.
      gate = why ? { delta: why } : await installGate({ io, gh, repo, paths, revision, pass, files, cardLanded });
    } catch (error) {
      gate = { transient: true, reason: error.message };
    }
    if (gate.transient) { waiting = `#${pull.number}: ${gate.reason}`; continue; }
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
    const ended = gate.delta ? { outcome: "LAND_DELTA_CHANGED", pr: pull.number, head: pass.head, reason: `pull request #${pull.number} no longer holds exactly what the review passed: ${gate.delta}` }
      : gate.refused ? { outcome: "NOT_SELF_INSTALLABLE", pr: pull.number, head: pass.head, reason: gate.refused }
      : await landQueuePull({ io, gh, repo, pull, pass, policy, external, limits: land, landLock: paths.landLock ?? LAND_LOCK, paused, revision,
        heldElsewhere: () => (unresolvedClaims(io, paths).some((entry) => Number(entry.match[1]) === pull.number && entry.file !== path.basename(claim))
          ? "an earlier merge submission for it is not reconciled yet" : null),
        submitting: (head) => writeRecord(io, claim, { ...claimed, submitted_head: head, submitted_at: io.now().toISOString() }) });
    if (ended.outcome === "LAND_PAUSED") {
      // Nothing was merged: the attempt is given back for after the pause.
      try { io.fs.unlinkSync(claim); } catch { /* it then counts as used */ }
      return { paused: true, reason: ended.reason };
    }
    if (ended.outcome === MERGE_UNRESOLVED) {
      // Not reported, not retried: the next start reconciles it first.
      try {
        writeRecord(io, claim, { ...claimed, submitted_head: ended.submitted_head, outcome: MERGE_UNRESOLVED, reason: ended.reason,
          ended_at: io.now().toISOString() });
      } catch { /* the submitted head is on record already */ }
      return { skipped: "QUEUE_LAND_UNRESOLVED", reason: ended.reason, claim };
    }
    const result = { ok: ended.outcome === "MERGED", kind: "queue-land", trigger: "timer", activation_id: queueLandId(pull.number, pass.head, attempt),
      attempt, ...ended };
    try {
      writeRecord(io, claim, { ...claimed, outcome: ended.outcome, ...(ended.merge_commit ? { merge_commit: ended.merge_commit } : {}),
        ended_at: io.now().toISOString() });
    } catch (error) {
      result.claim_error = error?.code ?? "CLAIM_WRITE_FAILED";
    }
    let posted;
    try { posted = await report({ io, paths, limits, result }); } catch (error) { posted = { posted: false, reason: plainReason(error.message) }; }
    return { result: { ...result, claim, report: posted } };
  }
  if (waiting) return { skipped: "QUEUE_LAND_WAITING", reason: waiting };
  return { skipped: "QUEUE_LAND_NONE", reason: "no reviewed queue config pull request is ready to land" };
}

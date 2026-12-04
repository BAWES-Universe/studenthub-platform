// Landing recovery: a card whose run passed its independent review and opened
// its pull request, then stopped at landing on a wait that ran out
// (CI_TIMEOUT) or a landing error (LAND_ERROR), lands that same pull request
// on a later start, once, under the box's own landing.
//
// WHY THIS EXISTS
//
// A passed run that stops at landing stops its card for good: the queue never
// runs it again ("a stopped card stays stopped"), Linear's GitHub integration
// assigned the card when the pull request opened, so card-prepare refuses it
// (CARD_RUN_CARD_OWNED), and a code install that keeps the queue dry-runs
// every queued card and is refused with it. The passed work could then only
// land by hand. 2026-11-27: SHU-748, SHU-749 and SHU-755 stopped this way
// (CI_TIMEOUT behind main, LAND_ERROR) and every code install was restored.
//
// WHAT IT DOES
//
// Nothing about the stopped run changes: its claim, its receipts, its merge
// attempts, the card's owner and its pull request stay as they are. A start
// that finds such a claim, with no recovery record for its reviewed head,
// first proves, reading only:
//
//   * the pull request is the claim's own: in the pilot repository, from
//     coordinator/<card> into main, open; its head is the reviewed head, or a
//     plain merge of main into it that keeps the reviewed head's own blobs
//     (card-land.mjs updatedHeadHolds, the exact-blobs rule): a head anyone
//     moved any other way needs a new review, and is never reset;
//   * the newest receipt on the card's branch is still the claim's own PASS
//     at the reviewed head, with trusted provenance (card-repair.mjs
//     priorPass): a newer verdict, a BLOCK or another episode, stops it;
//   * the card's owner is no one or a configured owner, by Linear user id, it
//     has no delegate, it is Todo or In Progress, and exactly one open pull
//     request claims it, this one, at this head (repair-eligibility.mjs, the
//     rule a landing repair runs under): anyone else's claim stops it;
//   * the pause file is absent.
//
// Only then is the recovery record written, exclusively, named by the
// reviewed head: one bounded attempt per passed head, whatever revision is
// installed and however often a start wakes. The landing then runs as a
// landing with more than one worker does: it brings the pull request up to
// main with the exact-blobs rule, waits for the required checks at that head,
// takes the host-wide landing lock for the merge step (so it is serialised
// with every other final landing), and merges through the SHU-259 consumer at
// that exact head. A merge attempt already recorded for the PASS at the head
// being landed is never resumed: a recovery only ever writes a new attempt
// for a new head. A merge whose completion could not be read back is proven
// from GitHub later (card-landed.mjs), never assumed.
//
// It never arms, builds or reviews anything, and it never moves the card.
import path from "node:path";
import { sendLinear, pullRequestClaimsIssue } from "../reconcile.mjs";
import { ACTIVATION_ID_RE } from "../single-run-activation.mjs";
import { repairEligible, readOpenPulls } from "../repair-eligibility.mjs";
import { claimRound, getJson, priorPass, readRound, repairPullIdentity } from "./card-repair.mjs";
import { updatedHeadHolds } from "./card-land.mjs";

export const RECOVER_LANDS = Object.freeze(new Set(["CI_TIMEOUT", "LAND_ERROR"]));
export const RECOVER_REQUEST_TIMEOUT_MS = 30 * 1000;
const SHA_RE = /^[0-9a-f]{40}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

// One record per card and reviewed head, ever.
export const recoverRecordPath = (paths, id, reviewedHead) => path.join(paths.stateDir, `card-recover-${reviewedHead}-${id}.json`);
export const recoverActivationId = (id, reviewedHead) => `${String(id).toLowerCase()}-recover-${reviewedHead.slice(0, 12)}`;

// A claim a recovery may start from: this card's own timer run, at any
// revision (an appended install carries it over), which passed its review and
// stopped at landing on a wait that ran out or a landing error, with the pull
// request, the reviewed head and the episode it recorded.
export function recoverCandidate(claim, { id, repo }) {
  return claim?.card === id && claim.outcome === "PASS" && RECOVER_LANDS.has(claim.land)
    && REPO_RE.test(repo ?? "") && claim.repo === repo && Number.isSafeInteger(claim.pr) && claim.pr > 0
    && SHA_RE.test(claim.reviewed_head ?? "") && ACTIVATION_ID_RE.test(claim.activation_id ?? "");
}

// Every claim this card's timer runs wrote at an installed revision other than
// this one that a recovery may start from, newest first. A run stopped under
// an earlier install keeps its claim under that revision's name, and the
// start at the current revision finds no claim of its own (or only a refused
// one), so the stop is looked for at every revision, as card-landed.mjs reads
// claims. Only a claim that names this card and the revision in its own file
// name counts; anything unreadable proves nothing.
export function carriedRecoverClaims(io, paths, id, { repo, revision }) {
  const name = new RegExp(`^card-run-auto-([0-9a-f]{40})-${String(id).replace(/[^A-Z0-9-]/g, "")}\\.json$`);
  let files;
  try { files = io.fs.readdirSync(paths.stateDir); } catch { return []; }
  const claims = [];
  for (const file of files) {
    const match = name.exec(file);
    if (!match || match[1] === revision) continue;
    try {
      const claim = JSON.parse(io.fs.readFileSync(path.join(paths.stateDir, file), "utf8"));
      if (claim?.revision === match[1] && recoverCandidate(claim, { id, repo })) claims.push(claim);
    } catch { /* an unreadable claim proves nothing */ }
  }
  return claims.sort((a, b) => String(b.claimed_at ?? "").localeCompare(String(a.claimed_at ?? "")) || a.revision.localeCompare(b.revision));
}

export function recoverSkip(code, detail) {
  throw Object.assign(new Error(`${code}: ${detail}`), { code, recoverSkip: true });
}

// The proofs that can never pass again for this reviewed head: the pull
// request or its head is not the claim's, a newer verdict or another owner
// holds the card. Each is recorded once as the head's finished record, so the
// card stays stopped, the start says why, and with more than one worker the
// cards queued after it still run. A read that failed, the pause or a race
// records nothing, and a later start tries again.
export const RECOVER_REFUSALS = Object.freeze(new Set(["RECOVER_NOT_ELIGIBLE", "RECOVER_HEAD_UNPROVEN"]));
function recordRefusal(io, file, fields) {
  try {
    io.fs.writeFileSync(file, `${JSON.stringify({ ...fields, state: "finished", land: null })}\n`, { flag: "wx", mode: 0o600 });
    return true;
  } catch { return false; /* a record is already there, or none could be written: a later start reads it, or proves again */ }
}

// What a recoverable claim means for this start. No record: recover it. A
// record another worker is still working: running elsewhere. Any other
// record, finished, refused or never finished: no second attempt, the card
// stays stopped, and the stop says why.
export function recoverStep(io, paths, id, claim, { live = () => false } = {}) {
  const file = recoverRecordPath(paths, id, claim.reviewed_head);
  if (!io.fs.existsSync(file)) return { next: { id, recover: claim } };
  const round = readRound(io, file);
  if (round?.state !== "finished" && live(round)) return { live: true };
  if (round?.state !== "finished") {
    return { note: `; its one landing recovery never finished (${round ? `state ${round.state}` : "an unreadable record"}) and is never run again: ${file}` };
  }
  if (round.refused) return { note: `; its one landing recovery was refused (${round.refused}: ${round.reason ?? "no reason"}): ${file}` };
  return { note: `; its one landing recovery finished (${round.land ?? "no landing"}): ${file}` };
}

// The same step for the newest claim carried from an earlier installed
// revision: one recoverable stop per card is looked at, the newest, so an
// older passed head that a newer run superseded is never proven again.
export function carriedRecoverStep(io, paths, id, { repo, revision, live = () => false }) {
  const [claim] = carriedRecoverClaims(io, paths, id, { repo, revision });
  return claim ? recoverStep(io, paths, id, claim, { live }) : {};
}

export const RECOVER_ISSUE_QUERY = `
  query CardRecoverIssue($id: String!) {
    issue(id: $id) { id identifier state { name type } assignee { id } delegate { id } }
  }`;

// The proof above, then the exclusive record. Every stop before the record is
// a named skip; one that can never pass for this head (RECOVER_REFUSALS) is
// recorded as the head's finished record, any other writes nothing. Returns
// the round and the head to land.
export async function claimRecovery(args) {
  try {
    return await proveAndClaim(args);
  } catch (error) {
    const { io, paths, id, claim, claimant = {}, explicit = null } = args;
    if (error.recoverSkip && RECOVER_REFUSALS.has(error.code) && SHA_RE.test(claim?.reviewed_head ?? "") && claim?.card === id) {
      recordRefusal(io, recordFor(paths, id, claim.reviewed_head, explicit), { card: id, revision: claim.revision ?? null, reviewed_head: claim.reviewed_head,
        recover_of: claim.activation_id ?? null, pr: claim.pr ?? null, stopped_land: claim.land ?? null, refused: error.code,
        reason: error.message.replace(/^[A-Z_]+: /, ""), refused_at: io.now().toISOString(), ...explicitFields(explicit), ...claimant });
    }
    throw error;
  }
}

// The record a recovery claims: the head's one built-in record, or, for an
// explicit entry, the entry's own (never the spent built-in one).
const recordFor = (paths, id, reviewedHead, explicit) => explicit
  ? explicitRecoverPath(paths, id, reviewedHead, explicit.recovery_id) : recoverRecordPath(paths, id, reviewedHead);
const explicitFields = (explicit) => explicit ? { recovery_id: explicit.recovery_id, approval_ref: explicit.approval_ref } : {};

async function proveAndClaim({ io, paths, config, id, claim, credentials, fetchImpl, gh, holder = null, timeoutMs = RECOVER_REQUEST_TIMEOUT_MS, claimant = {}, explicit = null }) {
  const repo = config.pilot_repo ?? null;
  if (!recoverCandidate(claim, { id, repo })) {
    recoverSkip("RECOVER_NOT_ELIGIBLE", `${id}'s claim is not a passed run of ${repo ?? "the pilot repository"} stopped at landing on ${[...RECOVER_LANDS].join(" or ")}`);
  }
  const file = recordFor(paths, id, claim.reviewed_head, explicit);
  if (io.fs.existsSync(file)) recoverSkip("RECOVER_CLAIMED", `a landing recovery is already recorded: ${file}`);
  // An explicit entry is proven again here, under the run lock: the entry is
  // still in the committed config, it still names this claim, and the head's
  // built-in recovery is still spent and not merged.
  let spent = null;
  if (explicit) {
    const why = explicitEntryProblem(io, paths, config, explicit, claim);
    // Nothing about the entry or its claim is recorded as a refusal: the
    // record is the recovery id's one attempt, and a stale entry is fixed in
    // the config, so it writes nothing and every start says why.
    if (why) recoverSkip(why.code === "RECOVER_UNREADABLE" ? "RECOVER_UNREADABLE" : "RECOVER_ENTRY_STALE", `${why.code}: ${why.reason}`);
    spent = readRound(io, recoverRecordPath(paths, id, claim.reviewed_head));
  }
  const branch = `coordinator/${id}`;
  // The pull request, read now, by the claim's number.
  let read;
  try { read = await getJson(io, `https://api.github.com/repos/${repo}/pulls/${claim.pr}`, credentials.GITHUB_TOKEN, timeoutMs); } catch (error) {
    recoverSkip("RECOVER_UNREADABLE", `pull request #${claim.pr} cannot be read (${error.message})`);
  }
  if (read.status === 404) recoverSkip("RECOVER_NOT_ELIGIBLE", `pull request #${claim.pr} is not in ${repo}`);
  if (!read.ok || !read.body) recoverSkip("RECOVER_UNREADABLE", `pull request #${claim.pr} cannot be read (HTTP ${read.status})`);
  // An explicit attempt after one that submitted a head: GitHub must say, now,
  // that the pull request is open and not merged (a pull request merges once,
  // and then is closed). Otherwise nothing is submitted and nothing is
  // recorded: a merge is reconciled as the card's landing (card-landed.mjs),
  // and anything less certain waits for a later start or the owner.
  if (explicit) {
    const submitted = submittedAttempts(io, paths, id, claim.reviewed_head, explicit.recovery_id);
    const pull = read.body;
    if (submitted.length && !(pull.state === "open" && pull.merged === false && pull.merged_at == null && pull.number === claim.pr)) {
      recoverSkip("RECOVER_ENTRY_STALE", `RECOVER_UNRECONCILED: an earlier attempt submitted a head for merge (${submitted.join(", ")}), and #${claim.pr} is not proven open and unmerged now (${pull.merged === true ? "merged" : pull.state ?? "unknown state"}); never resubmitted`);
    }
  }
  const wrong = repairPullIdentity(read.body, { repo, number: claim.pr, branch });
  if (wrong) recoverSkip("RECOVER_NOT_ELIGIBLE", wrong);
  const head = read.body.head?.sha;
  if (!SHA_RE.test(head ?? "")) recoverSkip("RECOVER_UNREADABLE", `#${claim.pr} has no readable head`);
  // A head other than the reviewed one counts only as a plain merge of main
  // into it that keeps the reviewed blobs; anything else needs a new review.
  // A read that failed while proving it (an error, a timeout, any answer that
  // is not a success, a body that cannot be read) proves nothing either way: unreadable, tried again later.
  if (head !== claim.reviewed_head) {
    const failedReads = [];
    const watched = async (method, url, ...rest) => {
      let response;
      try { response = await gh(method, url, ...rest); } catch (error) { failedReads.push(error?.message ?? "error"); throw error; }
      if (!response?.ok) failedReads.push(`HTTP ${response?.status ?? "unknown"}`);
      // A body that cannot be read (a dropped connection, a cut-off answer)
      // is a failed read too, whatever the status said: its read rejects, or,
      // through boundedFetch, which keeps such a body as null, it reads as
      // nothing. Every answer read here is a JSON object when it is whole.
      if (typeof response?.json !== "function") return response;
      const json = response.json.bind(response);
      return Object.assign(Object.create(response), { json: async () => {
        let body;
        try { body = await json(); } catch (error) { failedReads.push(`HTTP ${response.status} with a body that cannot be read (${error?.message ?? "error"})`); throw error; }
        if (response.ok && (body === null || typeof body !== "object")) failedReads.push(`HTTP ${response.status} with a body that cannot be read`);
        return body;
      } });
    };
    const why = await updatedHeadHolds(watched, { repo, passed: claim.reviewed_head, head });
    if (why && failedReads.length) recoverSkip("RECOVER_UNREADABLE", `#${claim.pr} at ${head} could not be read to prove it holds the change reviewed at ${claim.reviewed_head} (${failedReads[0]})`);
    if (why) recoverSkip("RECOVER_HEAD_UNPROVEN", `#${claim.pr} is at ${head}, which is not proven to hold exactly the change reviewed at ${claim.reviewed_head} (${why}); it needs a new review and is never reset`);
  }
  // The PASS is still the newest word on the card's branch.
  let pass;
  try {
    pass = await priorPass({ fetchImpl, linearToken: credentials.LINEAR_API_TOKEN, actorIds: config.linear_receipt_actor_ids, card: id, repo, claim, config });
  } catch (error) {
    if (!error.repairSkip) throw error;
    recoverSkip(error.code === "REPAIR_UNREADABLE" ? "RECOVER_UNREADABLE" : "RECOVER_NOT_ELIGIBLE", error.message.replace(/^[A-Z_]+: /, ""));
  }
  // Who owns the card now, and which open pull requests claim it.
  let issue;
  try {
    const data = await sendLinear(RECOVER_ISSUE_QUERY, { id }, credentials.LINEAR_API_TOKEN, fetchImpl);
    issue = data?.issue ?? data?.data?.issue ?? null;
  } catch (error) {
    recoverSkip("RECOVER_UNREADABLE", `${id} cannot be read from Linear (${error.message})`);
  }
  if (!issue || issue.identifier !== id) recoverSkip("RECOVER_UNREADABLE", `${id} cannot be read from Linear`);
  const pulls = await readOpenPulls({ repo, token: credentials.GITHUB_TOKEN, fetchImpl });
  // A listing that could not be read whole proves nothing: unreadable, tried again later.
  if (pulls.complete !== true) recoverSkip("RECOVER_UNREADABLE", `the open pull requests claiming ${id} could not be read completely${pulls.reason ? ` (${pulls.reason})` : ""}`);
  // The same pull request listed at another head than it was just read at
  // moved between the two reads: nothing is proven either way, and a later
  // start proves the head it is at then. A competing pull request in a
  // complete listing stays a refusal below.
  const listed = (pulls.items ?? []).find((pull) => pull?.number === claim.pr);
  if (listed && listed.head?.sha !== head) recoverSkip("RECOVER_UNREADABLE", `#${claim.pr} moved while it was read (${head}, then ${listed.head?.sha ?? "no head"})`);
  const claimedBy = { complete: pulls.complete === true, items: (pulls.items ?? []).filter((pull) => pullRequestClaimsIssue(pull, id)), reason: pulls.reason ?? null };
  const owners = Array.isArray(config.linear_callback_actor_ids) ? config.linear_callback_actor_ids : [];
  const eligible = repairEligible({ issue: { id: issue.identifier, state: issue.state?.name ?? null, assignee: issue.assignee ?? null, delegate: issue.delegate ?? null },
    repair: { repair_pr: claim.pr }, owners, pulls: claimedBy, repo, head });
  if (!eligible.ok) recoverSkip("RECOVER_NOT_ELIGIBLE", `${id}: ${eligible.reason}`);
  // The owner may have paused while GitHub and Linear were read; the pause wins.
  if (io.fs.existsSync(paths.pause)) recoverSkip("PAUSED", `${paths.pause} exists`);
  if (explicit) {
    // The id's binding, exclusively, before its first attempt; an existing
    // one must be this very tuple.
    const bindingFile = explicitBindingPath(paths, explicit.recovery_id);
    try {
      io.fs.writeFileSync(bindingFile, `${JSON.stringify({ ...bindingOf(explicit), bound_at: io.now().toISOString() })}\n`, { flag: "wx", mode: 0o600 });
    } catch (error) {
      if (error.code !== "EEXIST") recoverSkip("RECOVER_UNREADABLE", `${explicit.recovery_id}'s binding cannot be written (${error.code ?? error.message})`);
      if (!sameBinding(readRound(io, bindingFile), explicit)) recoverSkip("RECOVER_ENTRY_STALE", `${explicit.recovery_id} is bound to another tuple: ${bindingFile}`);
    }
  }
  let round;
  try {
    round = claimRound(io, file, { card: id, revision: claim.revision ?? null,
      activation_id: explicit ? explicitActivationId(id, claim.reviewed_head, explicit.recovery_id) : recoverActivationId(id, claim.reviewed_head),
      recover_of: claim.activation_id, repo, pr: claim.pr, reviewed_head: claim.reviewed_head, head, pass_attempt_id: pass.attempt_id,
      stopped_land: claim.land, claimed_at: io.now().toISOString(), ...explicitFields(explicit),
      ...(explicit ? { spent_record: path.basename(recoverRecordPath(paths, id, claim.reviewed_head)), spent_land: spent?.land ?? null } : {}), ...claimant });
  } catch (error) {
    if (error.code === "REPAIR_CLAIMED") recoverSkip("RECOVER_CLAIMED", `a landing recovery is already recorded: ${file}`);
    throw error;
  }
  if (explicit) {
    // The episode's exclusive boundary: two workers may each claim a
    // different id for this card and head at once. Every attempt not yet
    // finished is ordered by (claimed at, recovery id); only the first goes
    // on, and any other gives its record back before any landing work. An
    // attempt that cannot be read wins over this one.
    const mine = round.record;
    const records = explicitRecordFiles(io, paths) ?? [];
    const ahead = records.filter((each) => each.card === id && each.reviewed_head === claim.reviewed_head && each.recovery_id !== explicit.recovery_id)
      .map((each) => ({ each, other: readRound(io, each.file) }))
      .find(({ other }) => !other || (other.state !== "finished" && (String(other.claimed_at ?? "") < String(mine.claimed_at)
        || (String(other.claimed_at ?? "") === String(mine.claimed_at) && String(other.recovery_id ?? "") < explicit.recovery_id))));
    if (ahead) {
      try { io.fs.unlinkSync(file); } catch { /* kept: never run again, and the stop says so */ }
      recoverSkip("RECOVER_CLAIMED", `another explicit attempt for ${id} at ${claim.reviewed_head} is ahead of ${explicit.recovery_id}: ${ahead.each.file}`);
    }
  }
  if (holder) holder.round = round;
  return { round, head };
}

// EXPLICIT LANDING RECOVERY (config `landing_recoveries`)
//
// The built-in recovery above runs once per reviewed head, ever. When that one
// attempt is spent and the head still waits (2026-12-03: #851's recovery
// ended red on a cancelled twin check that later passed on rerun), nothing
// lands it but a person. An explicit entry, approved and committed in the
// config, gives that one stopped claim one more attempt, under every proof the
// built-in recovery makes and a few more:
//
//   * the entry names an approved recovery id, the card, the pull request,
//     the reviewed head and the stopped claim's own episode, and where it was
//     approved; {card, pull request, head} alone selects nothing;
//   * exactly one claim of the card, at any installed revision, is that
//     episode, it is a passed run of the pilot repository stopped at landing,
//     with that pull request and head, and no later run of the card exists
//     (a later run is a superseding verdict);
//   * the head's built-in recovery record exists, finished and not merged:
//     the entry is for a spent recovery only, so the two never run together,
//     and one that never finished (an unknown outcome) must be reconciled
//     first; the spent record is only read, never reset;
//   * then every proof of the built-in recovery: the pull request is the
//     claim's own and open, its head is the reviewed head or a plain merge of
//     main into it keeping the reviewed blobs, the PASS is still the newest
//     trusted verdict, the owner and the open pull requests allow it, and the
//     pause file is absent;
//   * the landing is the built-in recovery's: up to main by the exact-blobs
//     rule, the required checks at that head, the host-wide landing lock, and
//     the serialized consumer's merge at that exact head.
//
// Its own record, card-recover-<head>-<card>-<recovery id>.json, is written
// exclusively before any landing work: at most one attempt per recovery id,
// however often a start wakes, and an attempt that never finished is never
// run again. A new attempt needs a new approved id, and an earlier attempt
// for the same card and head whose outcome is unknown stops every new id
// until it is reconciled; the exact head submitted for merge is written into
// the record before the merge call, so card-landed.mjs reconciles a merge
// GitHub made from that head. A recovery id is bound to its tuple, once and
// for good (card-recover-binding-<id>.json), so a later config revision can
// never repoint it.
//
// The entry is an owner's decision, not a self-service switch: approval_ref
// is an audit reference only (its shape is checked, not who approved), and
// the installer refuses any config change to landing_recoveries, so an entry
// reaches the host only through a separate owner-approved manual install.
export const RECOVERY_ID_RE = /^LR-[1-9][0-9]{0,5}$/;
const CARD_ID_RE = /^[A-Z][A-Z0-9]*-[1-9][0-9]*$/;
const APPROVAL_RE = /^https:\/\/github\.com\/[A-Za-z0-9_.\/#-]{1,180}$/;
export const LANDING_RECOVERY_KEYS = Object.freeze(["approval_ref", "card", "pr", "recover_of", "recovery_id", "reviewed_head"]);
export const LANDING_RECOVERIES_MAX = 8;
export const explicitRecoverPath = (paths, id, reviewedHead, recoveryId) => path.join(paths.stateDir, `card-recover-${reviewedHead}-${id}-${recoveryId}.json`);
export const explicitActivationId = (id, reviewedHead, recoveryId) => `${String(id).toLowerCase()}-recover-${reviewedHead.slice(0, 12)}-${String(recoveryId).toLowerCase()}`;

// A recovery id's binding: written exclusively before its first attempt and
// never rewritten, so an id once bound to a tuple can never be repointed by a
// later config revision, whatever the config says then.
export const explicitBindingPath = (paths, recoveryId) => path.join(paths.stateDir, `card-recover-binding-${recoveryId}.json`);
const bindingOf = (entry) => Object.fromEntries(LANDING_RECOVERY_KEYS.map((key) => [key, entry[key]]));
const sameBinding = (bound, entry) => !!bound && LANDING_RECOVERY_KEYS.every((key) => bound[key] === entry[key]);
const EXPLICIT_FILE_RE = /^card-recover-([0-9a-f]{40})-([A-Z][A-Z0-9]*-[1-9][0-9]*)-(LR-[1-9][0-9]{0,5})\.json$/;

// Every explicit attempt recorded for any card and head, or null when the
// state directory cannot be read.
function explicitRecordFiles(io, paths) {
  let files;
  try { files = io.fs.readdirSync(paths.stateDir); } catch { return null; }
  const found = [];
  for (const file of files) {
    const match = EXPLICIT_FILE_RE.exec(file);
    if (match) found.push({ file: path.join(paths.stateDir, file), reviewed_head: match[1], card: match[2], recovery_id: match[3] });
  }
  return found;
}

// What the id's binding and its history say about this entry, or null.
function bindingProblem(io, paths, entry) {
  const file = explicitBindingPath(paths, entry.recovery_id);
  if (io.fs.existsSync(file)) {
    const bound = readRound(io, file);
    if (!bound) return { code: "RECOVER_UNREADABLE", reason: `${entry.recovery_id}'s binding cannot be read: ${file}` };
    if (!sameBinding(bound, entry)) return { code: "RECOVER_NOT_ELIGIBLE", reason: `${entry.recovery_id} is already bound to ${bound.card} #${bound.pr} at ${bound.reviewed_head} (episode ${bound.recover_of}); an approved id is never repointed (${file})` };
  }
  const records = explicitRecordFiles(io, paths);
  if (records === null) return { code: "RECOVER_UNREADABLE", reason: "the recovery records cannot be read" };
  const elsewhere = records.find((each) => each.recovery_id === entry.recovery_id && (each.card !== entry.card || each.reviewed_head !== entry.reviewed_head));
  if (elsewhere) return { code: "RECOVER_NOT_ELIGIBLE", reason: `${entry.recovery_id} already has an attempt for ${elsewhere.card} at ${elsewhere.reviewed_head}; an approved id is never repointed (${elsewhere.file})` };
  return null;
}

// The episode's other explicit attempts: any whose outcome is unknown (never
// finished, or unreadable) stops every new id for this card and head until it
// is reconciled; one that merged stops it for good. History is only read.
function earlierAttemptProblem(io, paths, entry) {
  const records = explicitRecordFiles(io, paths);
  if (records === null) return { code: "RECOVER_UNREADABLE", reason: "the recovery records cannot be read" };
  for (const each of records) {
    if (each.card !== entry.card || each.reviewed_head !== entry.reviewed_head || each.recovery_id === entry.recovery_id) continue;
    const round = readRound(io, each.file);
    if (round?.state !== "finished") {
      return { code: "RECOVER_UNRECONCILED", reason: `the earlier explicit attempt ${each.recovery_id} for ${entry.card} at ${entry.reviewed_head} never finished (${round ? `state ${round.state}` : "an unreadable record"}); its outcome is reconciled first (from GitHub at its submitted head, or by the owner), never retried: ${each.file}` };
    }
    if (round.land === "MERGED") return { code: "RECOVER_NOT_ELIGIBLE", reason: `the earlier explicit attempt ${each.recovery_id} merged: ${each.file}` };
  }
  return null;
}

// Every earlier attempt for this card and head, the spent built-in one
// included, that submitted a head for merge and does not say MERGED. A
// terminal local record is not proof: a landing can end in an error after
// GitHub accepted the merge. Each needs GitHub's affirmative word that the
// pull request did not merge before another attempt may submit.
function submittedAttempts(io, paths, id, reviewedHead, recoveryId) {
  const files = [recoverRecordPath(paths, id, reviewedHead),
    ...(explicitRecordFiles(io, paths) ?? []).filter((each) => each.card === id && each.reviewed_head === reviewedHead && each.recovery_id !== recoveryId).map((each) => each.file)];
  return files.filter((file) => {
    if (!io.fs.existsSync(file)) return false;
    const round = readRound(io, file);
    return !!round && round.land !== "MERGED" && SHA_RE.test(round.submitted_head ?? "");
  });
}

// The exact head about to be merged, written into the round before the merge
// call, state unchanged: an attempt that dies after submitting can be
// reconciled from GitHub at that head (card-landed.mjs), never retried blind.
export function noteSubmittedHead(io, round, head) {
  if (!round || !SHA_RE.test(head ?? "")) throw new Error("no round or head to record");
  const heads = Array.isArray(round.record.submitted_heads) ? round.record.submitted_heads : [];
  const record = { ...round.record, submitted_head: head, submitted_heads: heads.includes(head) ? heads : [...heads, head], submitted_at: io.now().toISOString() };
  const temporary = `${round.file}.tmp`;
  io.fs.writeFileSync(temporary, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  io.fs.renameSync(temporary, round.file);
  round.record = record;
  return record;
}

// The committed entries, whole or not at all: one bad entry refuses the list.
export function landingRecoveries(config) {
  const list = config?.landing_recoveries;
  if (list === undefined) return { ok: true, entries: [] };
  if (!Array.isArray(list) || list.length > LANDING_RECOVERIES_MAX) return { ok: false, entries: [], reason: `landing_recoveries must be a list of at most ${LANDING_RECOVERIES_MAX} entries` };
  const ids = new Set();
  const heads = new Set();
  const entries = [];
  for (const [index, entry] of list.entries()) {
    const bad = (what) => ({ ok: false, entries: [], reason: `landing_recoveries[${index}]: ${what}` });
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return bad("not an object");
    if (Object.keys(entry).sort().join(",") !== LANDING_RECOVERY_KEYS.join(",")) return bad(`needs exactly the keys ${LANDING_RECOVERY_KEYS.join(", ")}`);
    if (typeof entry.recovery_id !== "string" || !RECOVERY_ID_RE.test(entry.recovery_id)) return bad("recovery_id is not LR-<n>");
    if (typeof entry.card !== "string" || !CARD_ID_RE.test(entry.card)) return bad("card is not a card id");
    if (!Number.isSafeInteger(entry.pr) || entry.pr <= 0) return bad("pr is not a pull request number");
    if (typeof entry.reviewed_head !== "string" || !SHA_RE.test(entry.reviewed_head)) return bad("reviewed_head is not a full commit sha");
    if (typeof entry.recover_of !== "string" || !ACTIVATION_ID_RE.test(entry.recover_of)) return bad("recover_of is not an episode id");
    if (typeof entry.approval_ref !== "string" || !APPROVAL_RE.test(entry.approval_ref)) return bad("approval_ref is not a GitHub link to the approval");
    if (ids.has(entry.recovery_id)) return bad(`recovery_id ${entry.recovery_id} is listed twice`);
    const head = `${entry.card}@${entry.reviewed_head}`;
    if (heads.has(head)) return bad(`${head} is listed twice`);
    ids.add(entry.recovery_id);
    heads.add(head);
    entries.push(Object.freeze({ ...entry }));
  }
  return { ok: true, entries };
}

// Every claim this card's timer runs wrote, at any installed revision, that
// names this card and the revision in its own file name.
function allCardClaims(io, paths, id) {
  const name = new RegExp(`^card-run-auto-([0-9a-f]{40})-${String(id).replace(/[^A-Z0-9-]/g, "")}\\.json$`);
  let files;
  try { files = io.fs.readdirSync(paths.stateDir); } catch { return null; }
  const claims = [];
  for (const file of files) {
    const match = name.exec(file);
    if (!match) continue;
    let claim;
    try { claim = JSON.parse(io.fs.readFileSync(path.join(paths.stateDir, file), "utf8")); } catch { return null; /* an unreadable claim may be the newer run */ }
    if (claim?.card === id && claim.revision === match[1]) claims.push(claim);
  }
  return claims;
}

// What stops an entry from selecting its claim, or null when nothing does.
// `claim`, when given, must be the selected claim itself.
export function explicitEntryProblem(io, paths, config, entry, claim = null, found = null) {
  const repo = config.pilot_repo ?? null;
  const committed = landingRecoveries(config);
  if (!committed.ok) return { code: "RECOVER_NOT_ELIGIBLE", reason: committed.reason };
  if (!committed.entries.some((listed) => LANDING_RECOVERY_KEYS.every((key) => listed[key] === entry[key]))) {
    return { code: "RECOVER_NOT_ELIGIBLE", reason: `${entry.recovery_id} is not in the committed landing_recoveries` };
  }
  const bound = bindingProblem(io, paths, entry);
  if (bound) return bound;
  const earlier = earlierAttemptProblem(io, paths, entry);
  if (earlier) return earlier;
  const spentFile = recoverRecordPath(paths, entry.card, entry.reviewed_head);
  if (!io.fs.existsSync(spentFile)) return { code: "RECOVER_NOT_SPENT", reason: `${entry.card}'s built-in landing recovery for ${entry.reviewed_head} has not run (${spentFile}); an explicit recovery is only for a spent one` };
  const spent = readRound(io, spentFile);
  if (spent?.state !== "finished") return { code: "RECOVER_UNRECONCILED", reason: `${entry.card}'s built-in landing recovery for ${entry.reviewed_head} never finished (${spent ? `state ${spent.state}` : "an unreadable record"}); its outcome is reconciled first: ${spentFile}` };
  if (spent.recover_of !== entry.recover_of) return { code: "RECOVER_NOT_ELIGIBLE", reason: `the spent recovery ${spentFile} recovered ${spent.recover_of ?? "no episode"}, not ${entry.recover_of}` };
  if (spent.land === "MERGED") return { code: "RECOVER_NOT_ELIGIBLE", reason: `the spent recovery ${spentFile} merged` };
  const claims = allCardClaims(io, paths, entry.card);
  if (claims === null) return { code: "RECOVER_UNREADABLE", reason: `${entry.card}'s claims cannot all be read` };
  const named = claims.filter((each) => each.activation_id === entry.recover_of);
  if (named.length !== 1) return { code: "RECOVER_NOT_ELIGIBLE", reason: `${named.length} claims of ${entry.card} are episode ${entry.recover_of}; exactly one is needed` };
  const [selected] = named;
  if (claim && JSON.stringify(claim) !== JSON.stringify(selected)) return { code: "RECOVER_NOT_ELIGIBLE", reason: `${entry.card}'s claim changed after it was selected` };
  if (!recoverCandidate(selected, { id: entry.card, repo }) || selected.pr !== entry.pr || selected.reviewed_head !== entry.reviewed_head) {
    return { code: "RECOVER_NOT_ELIGIBLE", reason: `episode ${entry.recover_of} is not a passed run of ${repo ?? "the pilot repository"} stopped at landing with #${entry.pr} at ${entry.reviewed_head}` };
  }
  const newer = claims.filter((each) => each !== selected && String(each.claimed_at ?? "") >= String(selected.claimed_at ?? ""));
  if (newer.length) return { code: "RECOVER_NOT_ELIGIBLE", reason: `${entry.card} ran again after episode ${entry.recover_of} (${newer.map((each) => each.activation_id ?? "unknown").join(", ")}): a later verdict supersedes it` };
  if (found) found.selected = selected;
  return null;
}

// What an entry means for this start: its record finished or never finished,
// a note (never run again); another worker's attempt still going, live; its
// claim selectable, recover it; anything else, a note naming why not.
export function explicitRecoverStep(io, paths, config, entry, { live = () => false } = {}) {
  const file = explicitRecoverPath(paths, entry.card, entry.reviewed_head, entry.recovery_id);
  if (io.fs.existsSync(file)) {
    const round = readRound(io, file);
    if (round?.state !== "finished" && live(round)) return { live: true };
    if (round?.state !== "finished") return { note: `${entry.recovery_id} never finished (${round ? `state ${round.state}` : "an unreadable record"}) and is never run again: ${file}` };
    if (round.refused) return { note: `${entry.recovery_id} was refused (${round.refused}: ${round.reason ?? "no reason"}): ${file}` };
    return { note: `${entry.recovery_id} finished (${round.land ?? "no landing"}): ${file}` };
  }
  // The claim that passed the check is the one selected (a second read of the
  // history could fail or differ); proveAndClaim proves it again under the run lock.
  const found = {};
  const why = explicitEntryProblem(io, paths, config, entry, null, found);
  if (why) return { note: `${entry.recovery_id} not started (${why.code}: ${why.reason})` };
  return { next: { id: entry.card, recover: found.selected, explicit: entry } };
}

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { checkQuiesceDeadline, checkQuiesceResumeNearDeadline, quiesceGroup } from "./helpers/run-database-ledger.mjs";

// M-7 account link churn through the operator CLI (postgres-import-link-churn): staff relink or unlink a legacy
// candidate after a complete import or inside one run, and each person-bound mode runs again. Each mutation rewrites one
// built module in place, the named journey must fail by its own assertion with the pinned message (the assertion this
// mutant targets, not any other), and the module is restored before the next. These target what the pinned behaviour
// depends on: the promotions' link recheck under FOR SHARE (contacts and documents), the pay history store's recheck of
// each line's link as it writes, their pending walks excluding only
// the principal's own promotions, the history modes' digests naming the person (so a relink is a conflict), the link
// read seeing an unlink, candidatework's write-time link recheck (placements, sessions, decisions),
// and receipts that carry no person. The signal, timeout and cleanup handling is the document delta harness's
// (import-doc-delta-mutations.mjs), with this suite's names.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the link churn mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
// The harness drops databases, so it runs only against a disposable test target: the loopback binding attested in
// TEST_DISPOSABLE_DATABASE_URL, or the hosted Platform CI scratch service (the fixture reset's own rule).
{
  const { assertDisposableFixturePool } = await import(built("packages/db/test/helpers/pay-aware-fixture-reset.js"));
  try { assertDisposableFixturePool({ options: { connectionString: process.env.DATABASE_URL } }); } catch (error) {
    throw new Error(`the link churn mutations drop databases, so they need a disposable test target: ${error.message}`);
  }
}
/**
 * Positive ownership: a run drops only the databases its own ledger records. Before each CREATE the suite appends
 * `INTENT <name>` to the run's ledger file, and right after the CREATE commits it appends `CREATED <name>`
 * (LINK_CHURN_LEDGER, set only by this harness). A sweep drops exactly the recorded, well-formed names of its run, quoted as
 * identifiers. A name with no record (even one under the run's prefix), a malformed line, and an intent whose CREATE may
 * have committed without its record are left untouched and reported. The ledger directory is made by the outermost
 * harness and handed to its copies (LINKCHURN_MUT_LEDGER_DIR), so an owner reads a killed copy's ledgers too.
 */
const LEDGER_DIR = process.env.LINKCHURN_MUT_LEDGER_DIR ?? mkdtempSync(join(tmpdir(), "lchn-ledger-"));
if (process.env.LINKCHURN_MUT_LEDGER_DIR === undefined) {
  process.env.LINKCHURN_MUT_LEDGER_DIR = LEDGER_DIR;
  process.on("exit", () => rmSync(LEDGER_DIR, { recursive: true, force: true }));
}
const ledgerOf = (runName) => join(LEDGER_DIR, `${runName}.ledger`);
const cli = built("tools/legacy-import/src/m4-cli.js");
const candidates = built("tools/legacy-import/src/m5-candidate.js");
const payPlan = built("tools/legacy-import/src/m5-pay.js");
const applications = built("tools/legacy-import/src/recruit-applications.js");
// The CLI loads the contact promotion through @studenthub/db/import (packages/db/dist); the suite builds the document
// promotion from its own import of the private-documents module. Both are checked byte for byte too.
const contacts = new URL("../dist/import/person-contact-promotion.js", import.meta.url);
// The CLI loads the pay history store the same way.
const payStore = new URL("../dist/import/legacy-pay-history.js", import.meta.url);
const store = built("packages/private-documents/src/legacy-promotion.js");
// The CLI loads the recruit store through @studenthub/db/recruit (packages/db/dist).
const recruitStore = new URL("../dist/recruit/import-store.js", import.meta.url);
const suiteUrl = built("packages/db/test/postgres-import-link-churn.test.js");
// The CLI loads the work import store through @studenthub/db/work (packages/db/dist).
const workStore = new URL("../dist/postgres-work-import.js", import.meta.url);
const candidateRun = built("tools/legacy-import/src/m5-candidate.js");
const LC = '                tally.refused.push({ legacyRef: row.legacyRef, code: "linkChanged" });\n                return;\n            }\n';
const suite = fileURLToPath(suiteUrl);
const J = (mode, kase) => `LINK_CHURN_${mode}_${kase}`;
const FIRST = "where the person-bound rows sit after the first run", AFTER = "where the person-bound rows sit after the rerun";
const REFS = "the refs the rerun's private report names", EXITS = "the exits of the first run, the rerun and the run after it";
const NOROW = "recruit HOLDLOST: no row of C's is committed to P (or P2) after the link moved";
const REFUSED = "recruit HOLDLOST: each of C's rows written after the move is refused linkChanged in its write";
const CHECK_TAIL = '                    refused.push({ legacyUuid: row.legacyUuid, code: "linkChanged" });\n                    continue;\n                }\n                const { rows: held } = await client.query("SELECT legacy_digest FROM ';
// [name, expected assertion message, journey, file, [[from, to], ...]]
const mutations = [
  // The promotions recheck the link inside their own transaction, so a link moved after the pending read promotes nothing to the old principal.
  ["the contact promotion reads the first recorded link, not the current one", FIRST, J("PROMOTE", "MIDRUN"), contacts,
    [['"SELECT legacy_candidate_id FROM legacy_account_links WHERE principal_id = $1 FOR SHARE"',
      `"SELECT legacy_candidate_id FROM legacy_account_link_events WHERE principal_id = $1 AND kind = 'linked' ORDER BY occurred_at LIMIT 1"`]]],
  ["the document promotion does not recheck the link", FIRST, J("DOCPROMOTE", "MIDRUN"), store,
    [["                if (link.rowCount !== 1)\n                    return 'notLinked';\n                if (link.rows[0].legacy_candidate_id !== staged.legacyId)\n                    return 'linkChanged';\n", ""]]],
  // The pay history store rechecks each line's link in its write transaction, so a link moved after the CLI's read writes nothing to the old principal.
  ["the pay history store does not recheck the links", FIRST, J("PAYHISTORY", "MIDRUN"), payStore,
    [["if (!await this.#linksHold(client, t, lineCandidates)) {", "if (false) {"]]],
  ["the pay history recheck accepts any current link of the candidate", FIRST, J("PAYHISTORY", "MIDRUN"), payStore,
    [["now.get(candidate) === person", "now.has(candidate)"]]],
  ["an exact pay history replay is unchanged without the recheck", "every exact replay is refused linkChanged, none counted unchanged", J("PAYHISTORY", "REPLAY"), payStore,
    [["else if (await this.#linksHold(client, t, lineCandidates))", "else if (true)"]]],
  // The pending walks exclude a principal's own promotions only, so the newly linked person is taken up (contacts) or
  // held as promotedElsewhere (documents).
  ["contact pending excludes a candidate promoted to anyone", AFTER, J("PROMOTE", "RELINK"), contacts,
    [["WHERE p.principal_id = l.principal_id)", "WHERE p.legacy_candidate_id = l.legacy_candidate_id)"]]],
  // promote reports an earlier contact promotion whose candidate is linked to another person or to nobody now (M-7
  // dispositions v2, A1), and either blocks the run.
  ["a relinked candidate's promoted contacts are not reported", "the rerun's counts", J("PROMOTE", "RELINK"), cli,
    [["            else if (p.linkedTo !== p.principalId)\n                moved.push(p.legacyId);\n", ""]]],
  ["an unlinked candidate's promoted contacts are not reported", "the rerun's counts", J("PROMOTE", "UNLINK"), cli,
    [["            if (p.linkedTo === null)\n                unlinked.push(p.legacyId);\n            else if", "            if (false) { }\n            else if"]]],
  ["contacts reported since promotion do not block", EXITS, J("PROMOTE", "UNLINK"), cli,
    [['const status = since.moved + since.unlinked === 0 ? "ok" : "incomplete";', 'const status = "ok";']]],
  ["the promoted contacts are read only where their candidate is still linked", "the rerun's counts", J("PROMOTE", "UNLINK"), cli,
    [["FROM legacy_contact_promotions p LEFT JOIN legacy_account_links l", "FROM legacy_contact_promotions p JOIN legacy_account_links l"]]],
  // docpromote reports a promoted copy whose candidate is linked to nobody now (M-7 dispositions v2, A2), and it blocks.
  ["an unlinked candidate's promoted copy is not reported", "the rerun's counts", J("DOCPROMOTE", "UNLINK"), cli,
    [["                unlinked.push({ legacyId: p.legacyId, kind: p.kind });\n", ""]]],
  ["an unlinked candidate's promoted copy is reported but does not block", EXITS, J("DOCPROMOTE", "UNLINK"), cli,
    [["changed.length + gone.length + moved.length + unlinked.length === 0", "changed.length + gone.length + moved.length === 0"]]],
  ["the promoted documents are read only where their candidate is still linked", "the rerun's counts", J("DOCPROMOTE", "UNLINK"), cli,
    [["FROM legacy_document_promotions p LEFT JOIN legacy_account_links l ON l.legacy_candidate_id = p.legacy_candidate_id",
      "FROM legacy_document_promotions p JOIN legacy_account_links l ON l.legacy_candidate_id = p.legacy_candidate_id"]]],
  ["document pending excludes a candidate's kind promoted to anyone", "the rerun's counts", J("DOCPROMOTE", "RELINK"), cli,
    [["WHERE p.principal_id = l.principal_id AND p.kind = d.kind)", "WHERE p.legacy_candidate_id = d.legacy_candidate_id AND p.kind = d.kind)"]]],
  // recruit reads its people map FOR SHARE and holds that transaction until the run ends, so a relink waits for the run;
  // a run whose hold was lost ends failed.
  ["the recruit people map is read without a row lock", "recruit MIDRUN: the relink waited for the run that read the link", J("RECRUIT", "MIDRUN"), cli,
    [["`${APPLICATION_PERSON_MAP_SQL} FOR SHARE`", "`${APPLICATION_PERSON_MAP_SQL}`"]]],
  ["the recruit people map's transaction ends right after the read", "recruit MIDRUN: the relink waited for the run that read the link", J("RECRUIT", "MIDRUN"), cli,
    [["linkHoldXact = (await client.query(LINK_HOLD_XACT_SQL)).rows[0]?.xact ?? null;", "linkHoldXact = (await client.query(LINK_HOLD_XACT_SQL)).rows[0]?.xact ?? null;\n            await client.query(\"COMMIT\");"]]],
  // Each recruit write rechecks its person's link FOR SHARE in the transaction that commits it, before a held row
  // counts as unchanged, so a lost hold leaves no stale row.
  ...[["invitations", "recruit_invitations", NOROW, "READ"], ["applications", "recruit_request_applications", NOROW, "READ"],
    ["interviews", "recruit_interviews", REFUSED, "INTERVIEWS"]].map(([slice, table, message, at]) =>
    [`the recruit ${slice} write does not recheck the link`, message, J("RECRUIT", `HOLDLOST_${at}`), recruitStore,
      [[`if (!await this.#linkHolds(client, row.principalId, links)) {\n${CHECK_TAIL}${table} WHERE`, `if (false && !await this.#linkHolds(client, row.principalId, links)) {\n${CHECK_TAIL}${table} WHERE`]]]),
  ["the recruit suggestions write does not recheck the link", NOROW, J("RECRUIT", "HOLDLOST_READ"), recruitStore,
    [['if (row.subject.kind === "person" && !await this.#linkHolds(', 'if (false && row.subject.kind === "person" && !await this.#linkHolds(']]],
  ["a recruit story does not recheck its card's person link", REFUSED, J("RECRUIT", "HOLDLOST_STORIES"), recruitStore,
    [[".rows[0]?.person_principal_id ?? null,", ".rows[0]?.person_principal_id && null,"]]],
  ["the recruit job interest write does not recheck the link", NOROW, J("RECRUIT", "HOLDLOST_READ"), recruitStore,
    [['{ of: (_client, r) => r.principalId, code: "linkChanged" }', '{ of: () => null, code: "linkChanged" }']]],
  ["a recruit replay counts as unchanged before its link is rechecked", REFUSED, J("RECRUIT", "HOLDLOST_REPLAY"), recruitStore,
    [[`if (!await this.#linkHolds(client, row.principalId, links)) {\n${CHECK_TAIL}recruit_request_applications WHERE legacy_application_uuid = $1", [row.legacyUuid]);`,
      `const { rows: held } = await client.query("SELECT legacy_digest FROM recruit_request_applications WHERE legacy_application_uuid = $1", [row.legacyUuid]);\n                if (!held[0] && !await this.#linkHolds(client, row.principalId, links)) {\n                    refused.push({ legacyUuid: row.legacyUuid, code: "linkChanged" });\n                    continue;\n                }`]]],
  ["the recruit link check matches on the candidate alone", NOROW, J("RECRUIT", "HOLDLOST_READ"), recruitStore,
    [["WHERE principal_id = $1 AND legacy_candidate_id = $2 FOR SHARE", "WHERE legacy_candidate_id = $2 AND $1::text IS NOT NULL FOR SHARE"]]],
  ["the recruit CLI gives the store no people map", NOROW, J("RECRUIT", "HOLDLOST_READ"), cli,
    [["new PostgresRecruitImportStore({ pool: writer, links })", "new PostgresRecruitImportStore({ pool: writer, links: null })"]]],
  ["a recruit run ignores a lost link hold", "recruit HOLDLOST: the run ends failed with linksLost", J("RECRUIT", "HOLDLOST_READ"), cli,
    [["if (!await maps.peopleHeld())", "if (false)"]]],
  // The writer is checked again after the final people probe, at the receipt boundary.
  ["a recruit run ignores a writer lost during the final people probe", "recruit WRITERLOST_PROBE: the run ends failed with writerLost, not an ok receipt",
    J("RECRUIT", "WRITERLOST_PROBE"), cli,
    [["fails the run, never an ok receipt. Fencing and the receipt file are still not one atomic step.\n    if (!await target.stillHeld())",
      "fails the run, never an ok receipt. Fencing and the receipt file are still not one atomic step.\n    if (false)"]]],
  // Not mutated: peopleHeld's own query. A lost session sets linkHoldLost through its error listener first, and that
  // listener cannot go (pg throws an unheard error), so a hold-lost run never reaches the query: a layered guard.
  // The history modes' digests name the person, so a stored row on the old principal is a conflict, not unchanged.
  ["a recruit application's digest leaves out its person", REFS, J("RECRUIT", "RELINK"), applications,
    [["planned.push({ ...body, digest: digestOf(body) });", "planned.push({ ...body, digest: digestOf({ ...body, principalId: null }) });"]]],
  ["a pay history line's digest leaves out its person", REFS, J("PAYHISTORY", "RELINK"), payPlan,
    [["digest: digestOf({ ...l.line, settled })", "digest: digestOf({ ...l.line, personId: null, settled })"]]],
  // The link read sees an unlink.
  ["an unlinked candidate still resolves to its last principal", REFS, J("PAYHISTORY", "UNLINK"), candidates,
    [["FROM legacy_account_links\n  WHERE legacy_candidate_id = ANY($1::text[]) ORDER BY legacy_candidate_id",
      "FROM (SELECT legacy_candidate_id, principal_id FROM legacy_account_links UNION SELECT legacy_candidate_id, principal_id FROM legacy_account_link_events WHERE kind = 'unlinked') x\n  WHERE legacy_candidate_id = ANY($1::text[]) ORDER BY legacy_candidate_id"]]],
  // candidatework rechecks each row's person link FOR SHARE in the transaction that commits it (placements, sessions,
  // decisions), before a held row counts as unchanged, and a linkChanged refusal never completes the run.
  ["the candidatework placement write does not recheck the link", FIRST, J("CANDIDATEWORK", "MIDRUN"), workStore,
    [[`if (!await this.#linkHolds(client, row.personId)) {\n${LC}            const digest = workImportDigest({ ...row, endDate: null });`,
      `if (false && !await this.#linkHolds(client, row.personId)) {\n${LC}            const digest = workImportDigest({ ...row, endDate: null });`]]],
  ["the candidatework session write does not recheck the link", "candidatework BEFORE_SESSIONS: nothing of C's is committed after the move", J("CANDIDATEWORK", "BEFORE_SESSIONS"), workStore,
    [["if (owner[0] && !await this.#linkHolds(", "if (false && owner[0] && !await this.#linkHolds("]]],
  ["the candidatework decision write does not recheck the link", "candidatework BEFORE_DECISIONS: nothing of C's is committed after the move", J("CANDIDATEWORK", "BEFORE_DECISIONS"), workStore,
    [["// Before the day check and the held check: a decision is its person's history.\n            if (!await this.#linkHolds(",
      "// Before the day check and the held check: a decision is its person's history.\n            if (false && !await this.#linkHolds("]]],
  ["the candidatework link check matches on the candidate alone", FIRST, J("CANDIDATEWORK", "MIDRUN"), workStore,
    [["WHERE principal_id = $1 AND legacy_candidate_id = $2 FOR SHARE", "WHERE legacy_candidate_id = $2 AND $1::text IS NOT NULL FOR SHARE"]]],
  ["the candidatework CLI gives the work store no people map", FIRST, J("CANDIDATEWORK", "MIDRUN"), cli,
    [["new PostgresWorkImportStore(writer, links === undefined ? {} : { links })", "new PostgresWorkImportStore(writer, { links: null })"]]],
  ["a candidatework run with a linkChanged refusal completes", EXITS, J("CANDIDATEWORK", "MIDRUN"), candidateRun,
    [["\n            && !results[t].refused.some((x) => x.code === \"linkChanged\")) };", ") };"]]],
  // Not mutated here any more: `complete = outcome.complete && totalsAgree` in the CLI. It held CANDIDATEWORK_MIDRUN while
  // the first run wrote C's history to P; the store's write-time recheck now refuses those rows, so no journey of this
  // suite reaches a totals disagreement. It stays as a layered guard behind the recheck.
  // Receipts carry counts only.
  ["the candidatework receipt names the linked principals", "no receipt carries a person, a legacy id or a legacy ref", J("CANDIDATEWORK", "RELINK"), cli,
    [["dayDrift: days.drift, legacyTotals: totals });\n    bind(bound, counts);", 'dayDrift: days.drift, legacyTotals: totals });\n    bind({ ...bound, staging: [...links.values()].join(",") }, counts);']]],
];
/**
 * An interrupted run (SIGINT or SIGTERM) must not leave a built module mutated or a database behind (the pattern of
 * comms-webhooks-acceptance-mutations.mjs).
 * - The handler runs only between turns of the event loop. A mutant is armed and written in one turn: its restore is
 *   registered before the bytes change and the write is synchronous, so the handler sees either the original module or
 *   the mutant with its restore armed, never a write still in flight.
 * - The handler first sets `stopping` and puts the mutated module back (synchronously). Every step of the harness checks
 *   `stopping` before it starts anything new (a mutant, a child), so nothing starts after the signal.
 * - It then waits for the work already under way (every run and mutant is tracked): each stops at its next check and
 *   sweeps its run's databases in its finally. A cleanup that fails is recorded, never swallowed.
 * - Acknowledging the signal is not the same as a clean stop. Before it reports clean, the handler verifies the cleanup:
 *   no cleanup failed, the armed module holds its original bytes again, and the server has no database left under any
 *   of this process's run names. Then it exits 130 (SIGINT) or 143 (SIGTERM). Otherwise it prints what failed and exits 1.
 * - A suite child still running is ended the way its timeout ends it: brought to a point where every database its run
 *   made is recorded (quiesceGroup), then killed.
 * A copy of this harness that the outer controls start is owned whole (see `ownedHarness`): its process group, the built
 * modules' original bytes and its exact run names. So a copy the outer timeout kills, mid-suite and unable to clean up after
 * itself, still leaves no process, no mutated module and no database behind.
 * LINKCHURN_MUT_REPORT_RUNS (set only by `ownedHarness`) makes the copy write `RUN <run name>` to its stdout (a pipe, so the
 * write is synchronous on Linux) before that run's suite child can make any database; its owner sweeps exactly those names.
 * LINKCHURN_MUT_INTERRUPT (set only by the interruption controls below, for a child copy of this harness) makes the run
 * send itself SIGTERM at one point: `write` (just before the mutant is written) or `child` (just before a suite child
 * starts); `none` runs the first mutant with no signal (the timeout control), `full` the same against the whole suite, ten times over. LINKCHURN_MUT_FAIL_WATCH (the watch-failure control only) makes the record-window watch fail at once. LINKCHURN_MUT_FAIL_SWEEP (the cleanup-failure control only) makes a run's sweep fail, so the control can show
 * that such a stop is reported as failed. `selfcheck` runs only the quiesce self-checks and signals while one holds its
 * sleeper. LINKCHURN_MUT_FIXTURE_HOLD (the held-fixture control only, with `fixture1`) makes the copy hold after its first
 * fixture CREATE commits, with no teardown, until its owner kills it.
 */
const INTERRUPT = process.env.LINKCHURN_MUT_INTERRUPT;
/** LINKCHURN_MUT_STOP_CHECK_DELAY_MS (the stop-race control only, with `takeown`) delays the stop handler's database check. */
const STOP_CHECK_DELAY_MS = Number(process.env.LINKCHURN_MUT_STOP_CHECK_DELAY_MS ?? 0);
const REPORT_RUNS = process.env.LINKCHURN_MUT_REPORT_RUNS === "1";
// The ownership checks read /proc (group members, their state and the owner token), so the harness runs on Linux only.
if (process.platform !== "linux") throw new Error(`this harness reads /proc to own its processes, so it runs on Linux only, not on ${process.platform}`);
/**
 * Run registration (the copy's side): after `RUN <name>` the copy waits until its owner acknowledges the name on the
 * copy's stdin (`ACK <name>`), so no CREATE of that run can start before the owner's quiesce and sweep know the run.
 * Bounded (30 s); stdin holds the process open only while an acknowledgement is awaited.
 */
const acks = new Set(), ackWaiters = new Map();
if (REPORT_RUNS) {
  let buffered = "";
  process.stdin.setEncoding("utf8").on("data", (d) => {
    buffered += d;
    for (const m of buffered.matchAll(/^ACK (r[0-9a-f]{10})$/gm)) { acks.add(m[1]); ackWaiters.get(m[1])?.(); }
  });
  process.stdin.on("error", () => undefined);
  process.stdin.unref?.();
}
async function registered(runName) {
  if (acks.has(runName)) return;
  process.stdin.ref?.();
  let timer;
  try {
    await new Promise((resolve, reject) => {
      ackWaiters.set(runName, resolve);
      // LINKCHURN_MUT_ACK_MS (the registration control only) shortens the bound.
      const boundMs = Number(process.env.LINKCHURN_MUT_ACK_MS ?? 30_000);
      timer = setTimeout(() => reject(new Error(`the owner did not acknowledge run ${runName} within ${boundMs / 1000} s, so the run never started`)), boundMs);
    });
  } finally { clearTimeout(timer); ackWaiters.delete(runName); if (!ackWaiters.size) process.stdin.unref?.(); }
}
/**
 * Every database check and sweep of the harness is bounded (pg has no connection or query timeout by default), so a
 * stalled server makes a cleanup or a verification report failure instead of waiting for ever.
 */
const boundedClient = (base = process.env.DATABASE_URL) => {
  // A timeout in DATABASE_URL's query string would override these caps (pg reads it over the config), so it is removed.
  const url = new URL(base);
  for (const key of ["query_timeout", "statement_timeout", "connect_timeout", "connectionTimeoutMillis"]) url.searchParams.delete(key);
  const client = new pg.Client({ connectionString: url.toString(), connectionTimeoutMillis: 10_000, query_timeout: 30_000 });
  client.on("error", () => undefined);
  return client;
};
/** Ends a client within 5 s; past that its socket is destroyed and a named teardown error is thrown. */
async function closeBounded(client, label) {
  let timer;
  const ended = await Promise.race([
    client.end().then(() => true, () => true),
    new Promise((resolve) => { timer = setTimeout(() => resolve(false), 5_000); }),
  ]);
  clearTimeout(timer);
  if (!ended) {
    client.connection?.stream?.destroy();
    throw new Error(`teardown of ${label}: client.end() did not finish within 5 s; its socket was destroyed`);
  }
}
/**
 * Runs `work` on a bounded client and always closes it within its bound. A close failure after a failed `work` is added
 * to that error (as a CleanupError naming both), never put in its place.
 */
async function withClient(label, work, base) {
  const client = boundedClient(base);
  let result, failure;
  try { await client.connect(); result = await work(client); } catch (error) { failure = error; }
  let closeFailure;
  try { await closeBounded(client, label); } catch (error) { closeFailure = error; }
  if (failure && closeFailure) throw new CleanupError([`${failure.message}`, closeFailure.message], { failure });
  if (failure) throw failure;
  if (closeFailure) throw closeFailure;
  return result;
}
/**
 * Waits until no backend tagged with one of `apps` is left on the server (a CREATE a closed or timed-out client sent
 * still finishes there by itself), within one absolute bound (`boundMs`) over the whole wait, each query included: a
 * query gets only the time left, and none is sent once it is spent. Throws, naming the tags and the exact `names` that
 * are therefore left untouched, when the drain cannot be verified.
 */
async function drainTagged(client, apps, names, boundMs = 30_000) {
  const waitUntil = Date.now() + boundMs;
  const open = async () => {
    const left = waitUntil - Date.now();
    if (left <= 0) return undefined;
    return (await client.query({ text: "SELECT pid FROM pg_stat_activity WHERE application_name = ANY($1::text[])", values: [apps], query_timeout: left })).rows;
  };
  let rows;
  try {
    while ((rows = await open()) !== undefined && rows.length) await new Promise((r) => setTimeout(r, Math.max(0, Math.min(50, waitUntil - Date.now()))));
  } catch (error) {
    // A query cut off by the bound itself (it got only the time left) means the bound is spent, not that the wait failed.
    if (Date.now() < waitUntil) throw new Error(`the wait for the fixture connection (${apps.join(", ")}) failed (${error.message}), so these fixtures are left untouched: ${names.join(", ")}`);
    rows = undefined;
  }
  if (rows === undefined) throw new Error(`a fixture connection (${apps.join(", ")}) is still open after ${boundMs / 1000} s, so these fixtures are left untouched: ${names.join(", ")}`);
}
const pending = { quiesceControl: undefined, children: new Map(), stopping: false, restore: undefined, armed: undefined, active: new Set(), failures: [], runNames: new Set(), groups: new Set(), releases: new Set(), fixtures: new Set(), sleepers: new Set() };
class Stopped extends Error {}
/** One or more cleanup steps that failed, each named. */
class CleanupError extends Error { constructor(failures, detail = {}) { super(`cleanup failed: ${failures.join("; ")}`); this.failures = failures; Object.assign(this, detail); } }
const checkpoint = () => { if (pending.stopping) throw new Stopped("the harness is stopping (interrupted)"); };
const interruptAt = (point) => { if (INTERRUPT === point) process.kill(process.pid, "SIGTERM"); };
/** The `ack` point: signal this process and wait (bounded) until its stop handler runs, so the stop lands before the owner's acknowledgement. */
async function stopHere() {
  process.kill(process.pid, "SIGTERM");
  for (let i = 0; i < 200 && !pending.stopping; i++) await new Promise((r) => setTimeout(r, 10));
  if (!pending.stopping) throw new Error("the stop handler did not run within 2 s of its signal");
}
const recorded = new WeakSet();
/** Tracks work so the handler can wait for it; any failure but the stop itself is recorded for the handler's verdict. */
const track = (promise) => {
  pending.active.add(promise);
  promise.then(() => pending.active.delete(promise), (error) => {
    // An error passes up through every tracked caller (a run inside a mutant); it is recorded once.
    if (!(error instanceof Stopped) && !recorded.has(error)) recorded.add(error), pending.failures.push(...(error instanceof CleanupError ? error.failures : [`${error?.message ?? error}`]));
    pending.active.delete(promise);
  });
  return promise;
};
async function stop(signal) {
  if (pending.stopping) return;
  pending.stopping = true;
  process.stdout.write(`SIGNAL ${signal} acknowledged: stopping\n`);
  const armed = pending.armed;
  try { pending.restore?.(); } catch (error) { pending.failures.push(`restore of ${armed?.file.pathname}: ${error.message}`); }
  // An owned harness copy is ended with its whole process group by its owner's stop hook (a release), which first brings it
  // to a point where every database its runs made is recorded; its owner then restores and sweeps (tracked work).
  for (const release of pending.releases) release();
  // This harness's own suite children are ended the same way, quiesced first.
  for (const kill of pending.children.values()) void kill();
  while (pending.active.size) await Promise.allSettled([...pending.active]);
  // The quiesce self-checks' sleepers are groups of their own, outside every owner's kill: end them here, and require them gone.
  pending.failures.push(...await endSleepers());
  // Verify, not assume: the module holds its original bytes, and nothing of this process's runs is left on the server.
  try {
    if (armed && readFileSync(armed.file, "utf8") !== armed.original) pending.failures.push(`${armed.file.pathname} is still mutated`);
    // Every built module, including those a harness copy changed and its owner put back.
    harnessFiles.forEach((f, i) => { if (!readFileSync(f).equals(startBytes[i])) pending.failures.push(`${fileURLToPath(f)} differs from its bytes at start`); });
    // The stop-race control holds the check here, so a control's removal of its own entries can land mid-stop.
    if (STOP_CHECK_DELAY_MS) await new Promise((r) => setTimeout(r, STOP_CHECK_DELAY_MS));
    const left = (await harnessDatabases()).filter((name) => [...pending.runNames].some((run) => name.startsWith(`lchn_${run}_`)) || pending.fixtures.has(name));
    if (left.length) pending.failures.push(`databases left: ${left.join(", ")}`);
  } catch (error) { pending.failures.push(`cleanup check: ${error.message}`); }
  if (pending.failures.length) {
    process.stdout.write(`CLEANUP FAILED after ${signal}: ${pending.failures.join("; ")}\n`);
    process.exit(1);
  }
  process.stdout.write(`CLEANUP verified after ${signal}: built modules restored, run databases dropped\n`);
  process.exit(signal === "SIGINT" ? 130 : 143);
}
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { void stop(signal); });

/**
 * One child run of the suite under a fresh run name. The suite names every database it makes `lchn_<run name>_...`,
 * records each in the run's ledger, and drops each in its after hook, which a child killed by the timeout never runs; so
 * what the ledger records as created is dropped here, by its exact name. Nothing else is ever touched.
 */
function run(pattern, options) { return track(runOnce(pattern, options)); }
/**
 * One suite child, in this process's own group (so an owner that kills this harness's group kills it too), with the
 * result shape of spawnSync. Its one deliberate kill (the timeout, or a stop of this harness) first brings it to a point
 * where every database its run made is recorded (quiesceGroup, signalling the child alone), then SIGKILLs it.
 * The child is retired at `exit`, not at `close`: Node reaps it there, and `close` can come much later while a process
 * that inherited its stdio holds the pipes open. From `exit` on its pid may be reused, so the timer is cleared, a stop no
 * longer reaches it, an in-flight quiesce reads no pid and ends at once (`until`), and no final SIGKILL is sent. `close`
 * only collects the output; one that does not come within CLOSE_AFTER_EXIT_MS of the exit is named (`unclosed`) and
 * fails the run. A failed spawn has no `exit`, so its `close` still settles the run. `onExit` is for the controls only.
 */
const CLOSE_AFTER_EXIT_MS = 30_000;
function suiteChild(runName, args, env, timeoutMs, killInWindow, onExit) {
  return new Promise((resolve) => {
    const held = [];
    // LINKCHURN_MUT_SPAWN_FAIL (the failed-spawn control only) names a program that does not exist, so the spawn fails: `error`
    // and `close`, and no `exit`.
    const child = spawn(process.env.LINKCHURN_MUT_SPAWN_FAIL ? "/nonexistent/harness-control-node" : process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", spawnError, timedOut = false, killing, exited = false, exitStatus, exitSignal, exitAt, settled = false, closeBound, quiesceFailure, onExited;
    // Settled at the child's exit: from then on its pid may belong to another process, so nothing is sent to it.
    const gone = new Promise((r) => { onExited = r; });
    const live = () => !exited && child.pid !== undefined;
    const kill = () => killing ??= (async () => {
      if (!live()) return;
      const control = pending.quiesceControl;
      try {
        await quiesceGroup(() => (live() ? [child.pid] : []), async () => { const client = boundedClient(); await client.connect(); return client; }, {
          processes: true,
          until: gone,
          deadlineMs: control?.deadlineMs ?? QUIESCE_MS,
          probeDelayMs: control?.probeDelayMs,
          onSignal: control ? (signal) => control.signals.push({ signal, at: Date.now() }) : undefined,
          prefixes: () => [`lchn_${runName}_`],
          ledgers: () => [readLedger(runName)],
        });
      } catch (error) { quiesceFailure = `quiesce of the suite child of run ${runName} before its kill: ${error.message}`; }
      finally {
        if (control) control.killedAt ??= Date.now();
        // A child that exited meanwhile was already reaped: its pid is not ours to signal any more.
        if (live()) { control?.kills?.push({ signal: "SIGKILL", at: Date.now() }); try { process.kill(child.pid, "SIGKILL"); } catch { /* already gone */ } }
      }
    })();
    if (child.pid !== undefined) pending.children.set(child.pid, kill);
    child.stdout.setEncoding("utf8").on("data", (d) => { stdout += d; });
    child.stderr.setEncoding("utf8").on("data", (d) => { stderr += d; });
    const timer = setTimeout(() => { timedOut = true; void kill(); }, timeoutMs);
    // The record-window control: kill once a database exists for an intent with no CREATED record yet. The watch is
    // awaited before the run settles, and a failure of it is part of the result, so runOnce fails the run with it whether
    // or not anything stops the harness (pending.failures is read only by a stop).
    let watchFailure;
    // Set when the child is terminal without an `exit`: at an `error` with no pid (it never started) and at its `close`. A
    // failed spawn closes with no `exit`, so the watch must end there too, or the run that awaits it never settles.
    // Nothing is signalled for it: a child that never ran has no process.
    let terminal = false;
    const watching = !killInWindow ? undefined : (async () => {
      while (!killing && !exited && !terminal) {
        if (process.env.LINKCHURN_MUT_FAIL_WATCH) throw new Error("control: the record-window watch fails");
        // LINKCHURN_MUT_WATCH_LATE (the late-watch control only): the watch's query settles only after the child has ended, having seen
        // a database, as a query in flight at the child's exit would.
        if (process.env.LINKCHURN_MUT_WATCH_LATE) {
          while (!exited && !terminal) await new Promise((r) => setTimeout(r, 5));
          held.push("linkchurn_mut_late_synthetic");
        }
        const intents = readLedger(runName).uncommitted;
        if (intents.length) held.push(...await withClient("the record-window watch", async (client) => (await client.query("SELECT datname FROM pg_database WHERE datname = ANY($1::text[])", [intents])).rows.map((r) => r.datname)));
        // The query may settle after the child's exit or close, or after a kill began: then no timeout is recorded and
        // nothing is killed (what it saw stays in held).
        if (killing || exited || terminal) break;
        if (held.length) { timedOut = true; void kill(); break; }
        await new Promise((r) => setTimeout(r, 10));
      }
    })().catch((error) => { watchFailure = `the record-window watch of run ${runName}: ${error.message}`; });
    child.on("error", (error) => { spawnError = error; if (child.pid === undefined) terminal = true; });
    // A kill under way settles first (it ends at the exit), so a quiesce failure is part of the result, never lost.
    const finish = (unclosed) => {
      if (settled) return;
      settled = true;
      clearTimeout(closeBound);
      void Promise.all([killing, watching]).then(() => resolve({ status: exitStatus ?? null, signal: exitSignal ?? null, stdout, stderr, held, exitAt, closedAt: Date.now(), quiesceFailure, unclosed, watchFailure,
        error: spawnError ?? (timedOut ? Object.assign(new Error(`spawn ${process.execPath} ETIMEDOUT`), { code: "ETIMEDOUT" }) : undefined) }));
    };
    child.on("exit", (status, signal) => {
      exited = true;
      exitStatus = status; exitSignal = signal; exitAt = Date.now();
      onExited();
      clearTimeout(timer);
      pending.children.delete(child.pid);
      onExit?.(exitAt);
      closeBound = setTimeout(() => finish(true), CLOSE_AFTER_EXIT_MS);
    });
    child.on("close", (status, signal) => {
      terminal = true;
      if (!exited) { exitStatus = status; exitSignal = signal; clearTimeout(timer); pending.children.delete(child.pid); onExited(); }
      finish(false);
    });
  });
}
async function runOnce(pattern, { killInWindow = false, timeoutMs = 300_000, expectQuiesceFailure = false } = {}) {
  checkpoint();
  const runName = `r${randomBytes(5).toString("hex")}`;
  pending.runNames.add(runName);
  let result;
  try {
    if (REPORT_RUNS) {
      process.stdout.write(`RUN ${runName}\n`);
      if (INTERRUPT === "ack") await stopHere();
      await registered(runName);
      // A stop that came while the acknowledgement was awaited ends the run here: no suite child starts after it.
      checkpoint();
    }
    interruptAt("child");
    if (INTERRUPT) process.stdout.write(`CHILD ${runName} starts\n`);
    // The suite file runs as the child itself (not under `--test`, which would run it in a grandchild that outlives a
    // killed runner and could still make a database after the drop below). Its tests run one at a time, in order.
    result = await suiteChild(runName, ["--test-reporter=tap", ...(pattern ? [`--test-name-pattern=^${pattern}:`] : []), suite],
      { ...process.env, LINK_CHURN_RUN: runName, LINK_CHURN_LEDGER: ledgerOf(runName) }, timeoutMs, killInWindow);
    checkpoint();
  } finally {
    // The sweep always runs; its failure is named and raised (and recorded by track), never swallowed. A failed quiesce
    // before the suite child's kill fails the run too, after the sweep: the kill may have landed in a record window.
    const failures = result?.quiesceFailure ? [result.quiesceFailure] : [];
    if (result?.unclosed) failures.push(`the suite child of run ${runName} exited, but its output did not close within ${CLOSE_AFTER_EXIT_MS / 1000} s (a process holds its pipes)`);
    if (result?.watchFailure) failures.push(result.watchFailure);
    try {
      await dropRunDatabases(runName);
      // The control's failure comes after the sweep's own awaits, as a real failure would, so a pending signal has had its turn.
      if (process.env.LINKCHURN_MUT_FAIL_SWEEP) throw new Error("control: the sweep fails");
    } catch (error) { failures.push(`sweep of run ${runName}: ${error.message}`); }
    if (failures.length) {
      const error = new CleanupError(failures, { runName, result });
      // Only the suite-child quiesce control's own expected failure is left for the control to check; anything else
      // (a sweep failure) still goes to the stop handler's record, so a stop can never call that cleanup verified.
      if (expectQuiesceFailure && result?.quiesceFailure) { recorded.add(error); pending.failures.push(...failures.slice(1)); }
      throw error;
    }
  }
  return result;
}
/**
 * A run's ledger, read and checked: `created` names were intended and recorded as created; `uncommitted` names were
 * intended with no record of their CREATE committing; `rejected` lines are malformed or name a database outside this
 * run's own naming (`lchn_<run>_<label>_<pid>_<12 hex>`, at most 63 characters), and are never acted on.
 */
function readLedger(runName) {
  const own = new RegExp(`^lchn_${runName}_[a-z0-9]{1,12}_[0-9]{1,10}_[0-9a-f]{12}$`);
  const file = ledgerOf(runName);
  const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((line) => line !== "") : [];
  const intended = new Set(), created = new Set(), rejected = [];
  for (const line of lines) {
    const m = /^(INTENT|CREATED) ([^ ]+)$/.exec(line);
    if (!m || m[2].length > 63 || !own.test(m[2]) || (m[1] === "CREATED" && !intended.has(m[2]))) { rejected.push(line); continue; }
    (m[1] === "INTENT" ? intended : created).add(m[2]);
  }
  return { created: [...created], uncommitted: [...intended].filter((n) => !created.has(n)), rejected };
}
/**
 * Drops exactly the databases one run's ledger records as created, and nothing else. Anything ambiguous is left
 * untouched and named in the error: a rejected ledger line, and an uncommitted intent whose database exists anyway.
 */
/**
 * The sweep's words for an uncommitted intent whose database exists anyway, and the test the failed-quiesce control
 * uses to recognise them: one definition, so the control can't drift from what the sweep says (it did: the sweep's
 * words ended at "untouched" while the control required more after it, so a kill in a record window failed the run).
 */
const UNCOMMITTED_LEFT = "has no record that its CREATE committed, so it is left untouched";
const uncommittedHandoff = (name) => `${name} ${UNCOMMITTED_LEFT} (operator: keep the run's ledger, and once no run can still be creating it, drop it by this exact name)`;
const handedOffName = (part, runName) => new RegExp(`^(lchn_${runName}_[a-z0-9_]+) ${UNCOMMITTED_LEFT} \\(operator: `).exec(part)?.[1];
async function dropRunDatabases(runName) {
  if (!/^r[0-9a-f]{10}$/.test(runName)) throw new Error(`not a harness run name: ${runName}`);
  const { created, uncommitted, rejected } = readLedger(runName);
  const ambiguous = [], stray = [];
  await withClient(`the sweep of run ${runName}`, async (client) => {
    // A SIGKILL can land while the child's CREATE DATABASE is running on the server; that statement would still commit
    // after the check below. So first end every backend still running the exact CREATE of an uncommitted intent, and
    // wait until none is left (the child is gone, so no new one can start).
    for (const name of uncommitted) {
      const statement = `CREATE DATABASE ${client.escapeIdentifier(name)}`;
      let left = 1;
      for (let i = 0; i < 200 && left > 0; i++) {
        const { rowCount } = await client.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query = $1 AND pid <> pg_backend_pid()", [statement]);
        left = rowCount;
        if (left > 0) await new Promise((resolve) => setTimeout(resolve, 25));
      }
      if (left > 0) throw new Error(`the CREATE DATABASE of ${name} did not end`);
    }
    for (const name of created) await client.query(`DROP DATABASE IF EXISTS ${client.escapeIdentifier(name)} WITH (FORCE)`);
    if (uncommitted.length) ambiguous.push(...(await client.query("SELECT datname FROM pg_database WHERE datname = ANY($1) ORDER BY 1", [uncommitted])).rows.map((r) => r.datname));
    // Inventory of the run's exact prefix, for reporting only: a database there that the ledger does not account for is
    // named in the error and left untouched (a prefix match never drops anything).
    const known = new Set([...created, ...uncommitted]);
    stray.push(...(await client.query("SELECT datname FROM pg_database WHERE starts_with(datname, $1) ORDER BY 1", [`lchn_${runName}_`])).rows
      .map((r) => r.datname).filter((n) => !known.has(n)));
  });
  const problems = [...rejected.map((line) => `ledger line ${JSON.stringify(line)} rejected, nothing done for it`),
    ...ambiguous.map(uncommittedHandoff),
    ...stray.map((name) => `${name} is under the run's prefix with no ledger record, so it is left untouched`)];
  if (problems.length) throw new Error(problems.join("; "));
  return created;
}

/**
 * The #934 classifier, with the expected message pinned. A mutant counts as killed only when the child ran and exited
 * normally with status 1, exactly one test failed, that failure is the named test's own assertion (its TAP record says
 * `failureType: 'testCodeFailure'`, `code: 'ERR_ASSERTION'`, `name: 'AssertionError'`), and its error line is the
 * assertion this mutant targets. A setup or hook failure, a timeout, a signal, a spawn error, another test's failure or
 * another assertion is not a kill.
 */
function verdict(result, pattern, expected) {
  if (result.error) return `spawn error: ${result.error.message}`;
  if (result.signal !== null) return `killed by signal ${result.signal}`;
  if (result.status !== 1) return `exit status ${result.status}, not 1`;
  const lines = result.stdout.split("\n");
  const failed = lines.filter((line) => /^not ok \d+ - /.test(line));
  if (failed.length !== 1) return `${failed.length} failed tests, not exactly one`;
  if (!new RegExp(`^not ok \\d+ - ${pattern}:`).test(failed[0])) return `the failure is not ${pattern}: ${failed[0]}`;
  if (!/^# fail 1$/m.test(result.stdout)) return "the run does not report exactly one failure";
  const start = lines.indexOf(failed[0]);
  const end = lines.indexOf("  ...", start);
  if (end < 0) return "no diagnostic block for the failure";
  const block = lines.slice(start + 1, end).join("\n");
  if (!/^  failureType: 'testCodeFailure'$/m.test(block)) return `failure type is not testCodeFailure:\n${block}`;
  if (!/^  code: 'ERR_ASSERTION'$/m.test(block) || !/^  name: 'AssertionError'$/m.test(block)) return `the failure is not an assertion:\n${block}`;
  // The error value is one quoted line, or a YAML block scalar (`error: |-`) whose lines are indented further.
  const at = lines.findIndex((line, index) => index > start && index < end && line.startsWith("  error: "));
  if (at < 0) return "no error line for the failure";
  const head = lines[at].slice("  error: ".length);
  let error = head;
  if (/^[|>]-?$/.test(head)) {
    const body = [];
    for (let index = at + 1; index < end && lines[index].startsWith("    "); index++) body.push(lines[index].trim());
    error = body.join(" ");
  }
  if (!error.includes(expected)) return `the failing assertion is not "${expected}": ${error}`;
  return "killed";
}
function mutate(file, edits, work) { return track(mutateOnce(file, edits, work)); }
async function mutateOnce(file, edits, work) {
  checkpoint();
  const original = readFileSync(file, "utf8");
  let changed = original;
  for (const [from, to] of edits) {
    assert.equal(changed.split(from).length - 1, 1, `mutation binds exactly once: ${from}`);
    changed = changed.replace(from, () => to);
  }
  // Armed and written in one turn (see the handler): the restore first, then the synchronous write.
  pending.armed = { file, original };
  pending.restore = () => writeFileSync(file, original);
  try {
    interruptAt("write");
    writeFileSync(file, changed);
    // Give a signal that came during the write its turn before any work starts; the check then refuses to start it.
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    checkpoint();
    return await work();
  } finally { writeFileSync(file, original); pending.restore = undefined; pending.armed = undefined; }
}
const sha = (url) => createHash("sha256").update(readFileSync(url)).digest("hex");
/** Databases on the server under any harness run name. */
async function harnessDatabases() {
  return withClient("the database inventory", async (client) =>
    (await client.query("SELECT datname FROM pg_database WHERE datname LIKE 'lchn\\_%' ORDER BY 1")).rows.map((r) => r.datname));
}
const harnessFiles = [cli, candidates, payPlan, applications, contacts, payStore, store, recruitStore, workStore, candidateRun, suiteUrl];
/** The built modules as this process found them, for the stop handler's check of every module (not only its own mutant). */
const startBytes = harnessFiles.map((f) => readFileSync(f));
/**
 * Whether a process group still has a live member. Signal 0 succeeds for a group whose only members are zombies, which
 * would read as alive for ever, or (after a reap race) as gone while a member still runs; so on Linux the group is read
 * from /proc: a member is live unless its state is Z. Anything that cannot be read for certain counts as live (fail
 * closed), and so does any platform without /proc. `stats` is injectable for the parser control.
 */
function groupState(pgid, stats = procStats) {
  if (process.platform !== "linux") {
    try { process.kill(-pgid, 0); return "live"; } catch (error) { return error.code === "ESRCH" ? "gone" : "unknown"; }
  }
  let entries;
  try { entries = stats(); } catch { return "unknown"; }
  let live = false;
  for (const stat of entries) {
    if (stat === undefined) continue; // the process ended between the listing and the read
    // `pid (comm) state ppid pgrp ...`: comm can hold spaces and parentheses, so fields are counted after the last ')'.
    const close = stat.lastIndexOf(")");
    const fields = close < 0 ? [] : stat.slice(close + 2).split(" ");
    // A dead task the kernel is releasing (state X) reads ppid 0 and pgrp -1: it has ended, like an entry already gone.
    if (fields[0] === "X") continue;
    if (fields.length < 3 || !/^[A-Za-z]$/.test(fields[0]) || !/^\d+$/.test(fields[2])) return "unknown";
    if (Number(fields[2]) === pgid && fields[0] !== "Z") live = true;
  }
  return live ? "live" : "gone";
}
/** What /proc shows of process group `pgid`'s members (pid, state, whether it carries an owner token), for failure messages. */
function groupMembersSeen(pgid) {
  try {
    const seen = procStats().filter((stat) => {
      if (stat === undefined) return false;
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return Number(fields[2]) === pgid;
    }).map((stat) => {
      const pid = Number(stat.slice(0, stat.indexOf(" ")));
      const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
      let token = "unreadable";
      try { token = /\0?[A-Z_]+_MUT_OWNER=/.test(readFileSync(`/proc/${pid}/environ`, "latin1")) ? "token" : "no token"; } catch { /* left unreadable */ }
      return `${pid} ${state} ${token}`;
    });
    return seen.length ? seen.join("; ") : "no member";
  } catch (error) { return `unreadable: ${error.message}`; }
}
/** Every process's /proc/<pid>/stat line; undefined for a process that ended before it was read; any other error throws. */
function procStats() {
  return readdirSync("/proc").filter((n) => /^\d+$/.test(n)).map((n) => {
    try { return readFileSync(`/proc/${n}/stat`, "utf8"); } catch (error) { if (error.code === "ENOENT" || error.code === "ESRCH") return undefined; throw error; }
  });
}
const groupAlive = (pid) => groupState(pid) !== "gone";
/**
 * Whether the live members of process group `pgid` are a copy's own, by the owner token it gave the copy in its
 * environment (LINKCHURN_MUT_OWNER, inherited by everything the copy starts): `ours` when every live member carries it,
 * `gone` when none is left, `foreign` when one does not, `unknown` when anything cannot be read for certain. Once a
 * leader has been reaped its group id can be reused, so a closed copy's group is signalled only when it reads `ours`.
 */
function groupIdentity(pgid, token, stats = procStats, environ = (pid) => readFileSync(`/proc/${pid}/environ`, "latin1")) {
  if (process.platform !== "linux") return "unknown";
  let entries;
  try { entries = stats(); } catch { return "unknown"; }
  let members = 0;
  for (const stat of entries) {
    if (stat === undefined) continue;
    const close = stat.lastIndexOf(")");
    const fields = close < 0 ? [] : stat.slice(close + 2).split(" ");
    // A dead task the kernel is releasing (state X) reads ppid 0 and pgrp -1: it has ended, like an entry already gone.
    if (fields[0] === "X") continue;
    if (fields.length < 3 || !/^[A-Za-z]$/.test(fields[0]) || !/^\d+$/.test(fields[2])) return "unknown";
    if (Number(fields[2]) !== pgid || fields[0] === "Z") continue;
    let env;
    try { env = environ(Number(stat.slice(0, stat.indexOf(" ")))); } catch (error) { if (error.code === "ENOENT" || error.code === "ESRCH") continue; return "unknown"; }
    if (!env.split("\0").includes(`LINKCHURN_MUT_OWNER=${token}`)) return "foreign";
    members++;
  }
  return members ? "ours" : "gone";
}
/** The bound on an owner's quiesce of a copy before its kill, apart from the 10 s the copy then has to exit. */
const QUIESCE_MS = 45_000;
/**
 * A quiesce that ran out of its deadline, classified by its kind and not its exact figure: the owner's quiesce is given
 * what is left of its bound (so a 300 ms deadline can read 299 ms), and the helper may also expire early with no time
 * left to let the group run. True when `failure` is such an expiry of a deadline of 1 to `ms` ms.
 */
function quiesceExpired(failure, ms) {
  const m = /before its kill: it did not finish within its (\d+) ms deadline(?: \(no time left to let the group run and stop it again\))?$/.exec(failure ?? "");
  return Boolean(m) && Number(m[1]) >= 1 && Number(m[1]) <= ms;
}
function killGroup(pid) { try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ } }
/**
 * A sleeper for the quiesce self-checks: a group of its own (so the check signals it alone), started only when the
 * harness is not stopping and registered with the stop handler, which ends it and requires it gone. A copy announces
 * it (`SLEEPER <pid>`); the `selfcheck` point signals while the check holds it.
 */
const SLEEPER_MAX_MS = 15 * 60_000;
/**
 * The sleeper's bound, enforced from outside it: a stopped sleeper (the quiesce self-checks SIGSTOP it) cannot run its
 * own timer, so a watchdog in a group of its own, with an empty environment (no owner token: it is nobody's member),
 * SIGKILLs the sleeper's group once SLEEPER_MAX_MS has passed, and only while the leader is still the process it was
 * given (same start time, not a zombie). It checks once a second and ends as soon as the sleeper has, so it never
 * outlives the sleeper by more than a second, nor the bound at all.
 */
const SLEEPER_WATCHDOG = `const [pid, start, ms] = process.argv.slice(1);
const fs = require("fs");
const same = () => { try { const s = fs.readFileSync("/proc/" + pid + "/stat", "utf8"); const f = s.slice(s.lastIndexOf(")") + 2).split(" "); return f[19] === start && f[0] !== "Z" && f[0] !== "X"; } catch { return false; } };
const end = Date.now() + Number(ms);
const tick = () => { if (!same()) process.exit(0); if (Date.now() >= end) { try { process.kill(-Number(pid), "SIGKILL"); } catch {} process.exit(0); } setTimeout(tick, 1000); };
tick();`;
function watchSleeper(pid, ms = SLEEPER_MAX_MS) {
  let start;
  try { const stat = readFileSync(`/proc/${pid}/stat`, "utf8"); start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]; } catch { return undefined; }
  const watchdog = spawn(process.execPath, ["-e", SLEEPER_WATCHDOG, String(pid), start, String(ms)], { detached: true, stdio: "ignore", env: {} });
  watchdog.on("error", () => undefined);
  watchdog.unref();
  return watchdog;
}
function spawnSleeper() {
  checkpoint();
  // It expires on its own after SLEEPER_MAX_MS, so one left behind by an owner that died abruptly (nothing then ends a
  // group of its own) does not outlive the harness by more than that.
  const sleeper = spawn(process.execPath, ["-e", `setTimeout(() => undefined, ${SLEEPER_MAX_MS})`], { detached: true, stdio: "ignore" });
  sleeper.on("error", () => undefined);
  if (sleeper.pid !== undefined) {
    pending.sleepers.add(sleeper.pid);
    watchSleeper(sleeper.pid);
    // Reaped: from here on its pid may be another process's, so nothing may signal it.
    const pid = sleeper.pid;
    sleeper.on("exit", () => pending.sleepers.delete(pid));
  }
  if (INTERRUPT) process.stdout.write(`SLEEPER ${sleeper.pid}\n`);
  if (INTERRUPT === "selfcheck") setTimeout(() => process.kill(process.pid, "SIGTERM"), 100);
  return sleeper;
}
/**
 * Ends every registered sleeper still live and waits, bounded, until each is gone. Only a group read as live is signalled:
 * a gone one's id may be reused, and one whose state cannot be read is not signalled either (fail closed) and is named.
 * `state` is for the sleeper-state control only. Returns the failures.
 */
async function endSleepers(state = groupState) {
  const failures = [];
  for (const pid of [...pending.sleepers]) {
    let seen = state(pid);
    if (seen === "unknown") { failures.push(`the self-check sleeper ${pid}'s state could not be read, so it was not signalled and may still be live`); continue; }
    if (seen === "live") killGroup(pid);
    for (let i = 0; i < 200 && seen === "live"; i++) { await new Promise((r) => setTimeout(r, 25)); seen = state(pid); }
    if (seen !== "gone") failures.push(`the self-check sleeper ${pid} is still live after SIGKILL, or its state could not be read for certain (${seen})`);
    else pending.sleepers.delete(pid);
  }
  return failures;
}
/**
 * The sleeper registry: a sleeper whose state reads unknown is not signalled and is named, and stays registered; a
 * sleeper that exits (here killed from outside) leaves the registry at its exit, so no later end can signal its pid.
 */
async function sleeperStateControl() {
  const sleeper = spawnSleeper();
  const exited = new Promise((r) => sleeper.once("exit", r));
  let failure;
  try {
    const unknown = await endSleepers(() => "unknown");
    assert.deepEqual(unknown, [`the self-check sleeper ${sleeper.pid}'s state could not be read, so it was not signalled and may still be live`], "the sleeper registry: an unknown state is named and not signalled");
    assert.equal(groupState(sleeper.pid), "live", "the sleeper registry: the unknown sleeper was not signalled");
    assert.ok(pending.sleepers.has(sleeper.pid), "the sleeper registry: the unknown sleeper is still registered");
    killGroup(sleeper.pid);
    await exited;
    assert.ok(!pending.sleepers.has(sleeper.pid), "the sleeper registry: the exited sleeper left the registry at its exit");
  } catch (error) { failure = error; }
  // Whatever happened above, the sleeper is ended and the registry settled before this returns: a failed assert must not
  // leave a detached group behind. It is this process's own child, so its handle signals nothing once it has exited.
  if (sleeper.exitCode === null && sleeper.signalCode === null) sleeper.kill("SIGKILL");
  let bound;
  await Promise.race([exited, new Promise((r) => { bound = setTimeout(r, 5_000); })]);
  clearTimeout(bound);
  const left = await endSleepers();
  if (failure && left.length) throw new CleanupError([`${failure.message}`, ...left], { failure });
  if (failure) throw failure;
  assert.deepEqual(left, [], "the sleeper registry: nothing is left to end");
  process.stdout.write("CONTROL a self-check sleeper: an unknown state is named and never signalled, and an exited one leaves the registry at its exit\n");
}
/**
 * The sleeper's outside bound: a sleeper held SIGSTOPped (its own timer cannot fire) is killed by a watchdog given a
 * 1 s bound; a watchdog whose sleeper has already ended exits within its next check and signals nothing.
 */
async function sleeperWatchdogControl() {
  const sleeper = spawn(process.execPath, ["-e", "setInterval(() => undefined, 1000)"], { detached: true, stdio: "ignore" });
  const exited = new Promise((r) => sleeper.once("exit", (code, signal) => r(signal)));
  let failure;
  try {
    process.kill(-sleeper.pid, "SIGSTOP");
    const watchdog = watchSleeper(sleeper.pid, 1_000);
    assert.ok(watchdog, "the sleeper watchdog: started");
    watchdog.ref(); // held here only, so this control waits for it
    let bound;
    const signal = await Promise.race([exited, new Promise((r) => { bound = setTimeout(() => r("none"), 10_000); })]);
    clearTimeout(bound);
    assert.equal(signal, "SIGKILL", "the sleeper watchdog: the stopped sleeper was killed at its bound");
    const watchdogExit = await new Promise((r) => { if (watchdog.exitCode !== null) r(watchdog.exitCode); else watchdog.once("exit", (code) => r(code)); });
    assert.equal(watchdogExit, 0, "the sleeper watchdog: it ended once the sleeper was gone");
  } catch (error) { failure = error; }
  if (sleeper.exitCode === null && sleeper.signalCode === null) sleeper.kill("SIGKILL");
  await exited;
  if (failure) throw failure;
  // A watchdog whose sleeper is already gone (here: a pid that matches no live process with that start) exits at once.
  const stray = spawn(process.execPath, ["-e", SLEEPER_WATCHDOG, String(sleeper.pid), "0", "60000"], { detached: true, stdio: "ignore", env: {} });
  const strayExit = await new Promise((r) => stray.once("exit", (code, sig) => r(sig ?? code)));
  assert.equal(strayExit, 0, "the sleeper watchdog: one whose sleeper has ended exits at once");
  process.stdout.write("CONTROL a self-check sleeper held stopped: its outside watchdog killed it at the bound and then ended; one whose sleeper is gone ends at once\n");
}
/** The quiesce self-checks, each on a registered sleeper that must be gone afterwards. */
async function quiesceSelfChecks() {
  const seen = await checkQuiesceDeadline(spawnSleeper);
  assert.deepEqual(await endSleepers(), [], "the deadline self-check's sleeper is gone");
  process.stdout.write(`CONTROL quiesceGroup past its deadline: settled in ${seen.settledMs} ms, ${seen.signals} signal sent (the first stop), none after\n`);
  const near = await checkQuiesceResumeNearDeadline(spawnSleeper);
  assert.deepEqual(await endSleepers(), [], "the resume self-check's sleeper is gone");
  process.stdout.write(`CONTROL quiesceGroup near its deadline: no resume it could not stop again in time, the group left stopped (${near.states.join(", ")})\n`);
}
/**
 * Runs a copy of this harness that this process owns whole:
 * - its process group: the copy is started detached, as the leader of a group of its own, and the suite child it starts
 *   stays in that group; at the timeout (or, with `killMidSuite`, as soon as the copy's suite child has a
 *   database of its own, or when this harness is stopping) the whole group gets SIGKILL, and afterwards it must be gone;
 * - the built modules' original bytes, read before it starts: any module that differs afterwards is put back and named;
 * - its run names: the copy reports each exact run name before that run can make a database, and afterwards every
 *   database those runs' ledgers record as created is dropped by its exact name (never by a prefix).
 * Returns the copy's exit, its output, the modules it left mutated (already restored) and what the sweep dropped.
 */
function ownedHarness(env, { timeoutMs = 600_000, killMidSuite = false, probeFails = false, probeStalls = false, killInWindow = false, killOnLine, inventoryUnknownAfterClose = false, ignoreClose = false, handle, leaderExitOnLine, identityUnknownReads = 0, armOnLine, readyMs = 60_000, ackHeld = false } = {}) { return track(ownedHarnessOnce({ armOnLine, readyMs, ackHeld }, env, timeoutMs, killMidSuite, probeFails, probeStalls, killInWindow, killOnLine, inventoryUnknownAfterClose, ignoreClose, handle, leaderExitOnLine, identityUnknownReads)); }
async function ownedHarnessOnce({ armOnLine, readyMs, ackHeld }, env, timeoutMs, killMidSuite, probeFails, probeStalls, killInWindow, killOnLine, inventoryUnknownAfterClose, ignoreClose, handle, leaderExitOnLine, identityUnknownReads) {
  checkpoint();
  const originals = harnessFiles.map((f) => readFileSync(f));
  // The copy's identity: a token in its environment, inherited by every process it starts (its suite children and
  // self-check sleepers), so its group and sleepers can be told from a process that reused their ids.
  const token = randomBytes(8).toString("hex");
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url)],
    { detached: true, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...env, LINKCHURN_MUT_REPORT_RUNS: "1", LINKCHURN_MUT_OWNER: token } });
  // Run registration (the owner's side): each run name the copy reports is registered (runs()) and only then
  // acknowledged on the copy's stdin, so the copy cannot start that run's CREATEs before this owner knows the run.
  const acked = new Set();
  child.stdin.on("error", () => undefined);
  let stdout = "", stderr = "", timedOut = false, closed = false, deadline, releaseWatch, probes = 0;
  /** The exact run names the copy has reported so far; each is also known to the stop handler's check. */
  const runs = () => {
    const names = [...stdout.matchAll(/^RUN (r[0-9a-f]{10})$/gm)].map((m) => m[1]);
    for (const n of names) pending.runNames.add(n);
    return names;
  };
  const ours = (n) => runs().some((r) => n.startsWith(`lchn_${r}_`));
  // Released when the copy is killed, closes, or this harness stops, so no probe can hold the watch past any of them.
  const released = new Promise((resolve) => { releaseWatch = resolve; });
  pending.releases.add(releaseWatch);
  // The leader is reaped at `exit` (before `close`): from then on its group id may be reused once the group empties.
  let exited = false, closedAt;
  child.on("exit", () => { exited = true; });
  // The never-closed control (`ignoreClose`) drops the close event, as a copy whose pipes some process holds open would.
  const closing = new Promise((resolve) => child.on("close", (status, signal) => { if (ignoreClose) return; closed = true; closedAt = Date.now(); resolve({ status, signal }); }));
  // The copy's group, read from /proc. The unknown-inventory control makes every read after the leader's exit uncertain.
  const unreadable = () => { throw new Error("control: the process inventory cannot be read"); };
  const state = (pid) => groupState(pid, inventoryUnknownAfterClose && exited ? unreadable : procStats);
  const alive = (pid) => state(pid) !== "gone";
  // The re-quiesce control (`identityUnknownReads`) makes the first reads of the group's identity after the leader's exit
  // inconclusive, as a read racing a member's exit can be.
  let unknownReadsLeft = identityUnknownReads;
  const identity = () => {
    if (exited && unknownReadsLeft > 0) { unknownReadsLeft--; return "unknown"; }
    return groupIdentity(child.pid, token, inventoryUnknownAfterClose && exited ? unreadable : procStats);
  };
  // The group may be signalled while its leader is unreaped (the id is still the copy's), or afterwards only while every
  // live member carries the copy's token. A group that reads `unknown` or `foreign` is never signalled.
  const signallable = () => !exited || identity() === "ours";
  // Bounded by the owner's own end: once its cleanup is over the watch stops and settles, whatever the inventory says and
  // whether or not the copy ever reported its close.
  let ownerDone = false, watchPolls = 0, endWatch;
  const groupGoneAfterClose = new Promise((resolve) => {
    endWatch = resolve;
    void closing.then(async () => { while (!ownerDone && alive(child.pid)) { watchPolls++; await new Promise((r) => setTimeout(r, 25)); } resolve(); });
  });
  child.on("error", () => undefined); // a failed spawn still emits close, and its error is the exit below
  // Every deliberate kill goes through one path: stop the group, bring it to a point where nothing its runs made is left
  // unrecorded (quiesceGroup), then SIGKILL it. A kill that skipped this could land between a CREATE's commit and its
  // CREATED record, leaving a database the sweep must refuse. A failure to get there is named, and the kill goes ahead.
  let killing, quiesceFailure, requiesced = 0, untilSettled = false;
  void groupGoneAfterClose.then(() => { untilSettled = true; });
  const killOwned = () => killing ??= (async () => {
    if (child.pid === undefined) return;
    // A group that is gone has nothing in flight, and its id may be reused: nothing is sent to it.
    if (state(child.pid) === "gone") return;
    // A copy whose leader exited goes through the same quiesce and kill: its group is signalled only while every live
    // member carries the copy's token (signallable). One whose group cannot be read for certain, or holds a process that
    // is not the copy's, gets nothing from either; the reap reports it.
    // The quiesce settles by its own deadline (QUIESCE_MS), after which it sends nothing more and its probe client is
    // closed; the post-kill deadline starts only at the SIGKILL. The late-probe control sets `pending.quiesceControl`.
    const control = pending.quiesceControl;
    // Whether the group is paused now, by the quiesce's own signals: a quiesce that could signal nothing (its target read
    // inconclusive at the time) paused nothing, and the kill must not take its place.
    let paused = false;
    const endAt = Date.now() + (control?.deadlineMs ?? QUIESCE_MS);
    const quiesceOnce = () => quiesceGroup(() => (signallable() ? [child.pid] : []), async () => { const client = boundedClient(); await client.connect(); return client; }, {
      until: groupGoneAfterClose,
      deadlineMs: Math.max(1, endAt - Date.now()),
      probeDelayMs: control?.probeDelayMs,
      onSignal: (signal, target) => {
        if (signal === "SIGSTOP") paused = true; else if (signal === "SIGCONT") paused = false;
        control?.signals.push({ signal, at: Date.now(), target });
      },
      prefixes: () => runs().map((r) => `lchn_${r}_`),
      ledgers: () => runs().map((r) => readLedger(r)),
    });
    try {
      await quiesceOnce();
      // Once the group reads as the copy's again after an attempt that paused nothing, it gets a fresh quiesce before
      // any kill, within the same deadline; a group that never could be paused is named, and the kill goes ahead.
      while (!paused && !untilSettled && signallable() && Date.now() < endAt) {
        requiesced++;
        await quiesceOnce();
        if (!paused) await new Promise((r) => setTimeout(r, 25));
      }
      // Judged on the pause alone: a group that reads foreign or unknown now was not paused either, and is named too.
      if (!paused && !untilSettled) throw new Error(`the group could not be paused before its kill (its identity reads ${exited ? identity() : "ours: the leader is unreaped"})`);
    } catch (error) { quiesceFailure = `quiesce of process group ${child.pid} before its kill: ${error.message}`; }
    finally { if (control) control.killedAt = Date.now(); if (signallable()) sendKill(); }
  })();
  // The owner's kills are recorded apart from the quiesce's own signals (the late-probe control checks those alone).
  function sendKill() { pending.quiesceControl?.kills?.push({ signal: "SIGKILL", at: Date.now() }); killGroup(child.pid); }
  /** Kill and reap the whole group, put back changed modules, sweep its runs; each failure is named. */
  const ownedCleanup = async () => {
    const failures = [];
    let groupGone = true;
    if (child.pid !== undefined) {
      await killOwned();
      if (quiesceFailure) failures.push(quiesceFailure);
      // Reap the copy (bounded), then require its whole group gone before any database is touched.
      await Promise.race([closing, new Promise((r) => setTimeout(r, 5_000))]);
      // The group is judged by the wait's own last reading. Once a reading finds no live member the group cannot get one
      // back (only a reused id could, and that is not this group), so a later, uncertain reading never undoes it.
      let seen = state(child.pid);
      for (let i = 0; i < 200 && seen !== "gone"; i++) { await new Promise((r) => setTimeout(r, 25)); seen = state(child.pid); }
      groupGone = seen === "gone";
      if (!groupGone) failures.push(`process group ${child.pid} is still live after SIGKILL, or its state could not be read for certain (${seen})`);
      // A copy that never reported its close has an uncertain end (its pipes are still held): nothing is swept for it.
      else if (!closed) { groupGone = false; failures.push(`the copy (process group ${child.pid}) never reported its close, so its end is uncertain and nothing is swept for it`); }
      pending.groups.delete(child.pid);
    }
    const mutatedAtEnd = [];
    harnessFiles.forEach((f, i) => {
      try {
        if (!readFileSync(f).equals(originals[i])) { mutatedAtEnd.push(fileURLToPath(f)); writeFileSync(f, originals[i]); }
      } catch (error) { failures.push(`restore of ${fileURLToPath(f)}: ${error.message}`); }
    });
    const ourDatabases = async () => (await harnessDatabases()).filter(ours);
    let leftAtEnd = [];
    if (groupGone) {
      // Each step is attempted whatever the one before it did: a failed inventory still lets every known run be swept.
      try { leftAtEnd = await ourDatabases(); } catch (error) { failures.push(`inventory of the copy's databases before the sweep: ${error.message}`); }
      for (const r of runs()) {
        try { await dropRunDatabases(r); } catch (error) { failures.push(`sweep of run ${r}: ${error.message}`); }
      }
      try {
        const after = await ourDatabases();
        if (after.length) failures.push(`databases left under the copy's runs: ${after.join(", ")}`);
      } catch (error) { failures.push(`check of the copy's databases after the sweep: ${error.message}`); }
    }
    // The copy's ownership fixtures: each name is announced before its CREATE, and the connection that sends it is tagged
    // and announced too. With the group gone, the owner waits until no backend with that tag is left (a CREATE the copy
    // sent finishes on the server by itself), then drops the announced names and checks that none is left. Should a
    // tagged backend outlive the wait, the fixtures are left untouched and named, and the stop fails (ledgers kept).
    const fixtures = [...stdout.matchAll(/^FIXTURE (lchn_[a-z0-9_]+)$/gm)].map((m) => m[1]);
    const fixtureApps = [...stdout.matchAll(/^FIXTUREAPP (lchn_fix_[0-9a-f]{8})$/gm)].map((m) => m[1]);
    let fixturesLeft = [];
    if (groupGone && fixtures.length) {
      for (const name of fixtures) pending.fixtures.add(name);
      try {
        fixturesLeft = await withClient("the copy's fixtures", async (client) => {
          await drainTagged(client, fixtureApps, fixtures);
          const there = (await client.query("SELECT datname FROM pg_database WHERE datname = ANY($1::text[]) ORDER BY 1", [fixtures])).rows.map((r) => r.datname);
          for (const name of there) await client.query(`DROP DATABASE IF EXISTS ${client.escapeIdentifier(name)} WITH (FORCE)`);
          const after = (await client.query("SELECT datname FROM pg_database WHERE datname = ANY($1::text[])", [fixtures])).rows.map((r) => r.datname);
          if (after.length) throw new Error(`fixtures left after their drop: ${after.join(", ")}`);
          return there;
        });
      } catch (error) { failures.push(`fixtures of the copy: ${error.message}`); }
    } else if (fixtures.length) {
      // The group is not known to be gone, so a CREATE may still be running: nothing is dropped, and the exact names are
      // handed to an operator, who drops them once no process of the copy can still be creating them.
      for (const name of fixtures) pending.fixtures.add(name);
      failures.push(`fixtures of the copy left untouched, since its group is not known to be gone (operator: drop by these exact names once nothing of the copy runs): ${fixtures.join(", ")}`);
    }
    // The copy's self-check sleepers are groups of their own, outside its group's kill: the owner adopts each one it
    // announced, ends it only when it carries the copy's token, and requires it gone.
    const sleepers = [...stdout.matchAll(/^SLEEPER (\d+)$/gm)].map((m) => Number(m[1]));
    for (const pid of sleepers) {
      const seen = groupIdentity(pid, token);
      if (seen === "ours") killGroup(pid);
      else if (seen !== "gone") { failures.push(`the copy's self-check sleeper ${pid} could not be confirmed as the copy's (${seen}), so it is left untouched`); continue; }
      let after = groupIdentity(pid, token);
      // A sleeper still exiting can read foreign or unknown for a moment: keep reading (no further signal) until it is gone.
      for (let i = 0; i < 200 && after !== "gone"; i++) { await new Promise((r) => setTimeout(r, 25)); after = groupIdentity(pid, token); }
      if (after !== "gone") { failures.push(`the copy's self-check sleeper ${pid} is still live after SIGKILL, or its state could not be read for certain`); continue; }
      // Gone by identity must also be gone by state (any member of the group, token or not): a disagreement is named with
      // what /proc shows, never taken as gone. Nothing more is sent: the group is no longer known to be the copy's.
      let plain = groupState(pid);
      for (let i = 0; i < 80 && plain === "live"; i++) { await new Promise((r) => setTimeout(r, 25)); plain = groupState(pid); }
      if (plain !== "gone") failures.push(`the copy's self-check sleeper ${pid} reads gone by its owner token but ${plain} by its group (${groupMembersSeen(pid)}), so it is left untouched`);
    }
    return { failures, mutatedAtEnd, leftAtEnd, fixturesLeft, swept: groupGone, sleepers };
  };
  // Ownership starts at the spawn: whatever happens from here (an observation that throws included) is caught, and the
  // cleanup above runs before this function returns or throws.
  let exit, failure, stopKill, notReady = false;
  /** The record-window control's databases: committed, with no record yet, when the owner decided to kill. */
  const windowHeld = [];
  try {
    if (child.pid !== undefined) pending.groups.add(child.pid);
    // Every kill (the deadline, the mid-suite watch, or this harness stopping) also arms a post-kill deadline: a copy that
    // has not closed 10 s after its group got SIGKILL is a failed shutdown, never a wait without end.
    let killedAt, onKilled;
    const postKill = new Promise((resolve) => { onKilled = () => setTimeout(() => resolve({ stuck: true }), 10_000); });
    const kill = (why = "owner") => {
      if (why !== "stop") timedOut = true;
      releaseWatch();
      // The 10 s post-kill deadline counts from the SIGKILL itself, after the quiesce that comes before it.
      void killOwned().then(() => { if (!killedAt) { killedAt = Date.now(); onKilled(); } });
    };
    stopKill = () => kill("stop");
    pending.releases.add(stopKill);
    // A control that gives up waiting on the copy kills it through this same path (quiesce, then SIGKILL, then cleanup).
    if (handle) handle.kill = () => kill();
    closing.then(() => releaseWatch());
    let armed = false;
    deadline = armOnLine ? setTimeout(() => { notReady = true; kill(); }, readyMs) : setTimeout(kill, timeoutMs);
    child.stdout.on("data", (d) => {
      stdout += d;
      for (const name of runs()) if (!acked.has(name)) { acked.add(name); if (!ackHeld) child.stdin.write(`ACK ${name}\n`); }
      // A deadline armed by a line starts only once that line appears; until then the readiness bound runs.
      if (armOnLine && !armed && armOnLine.test(stdout)) { armed = true; clearTimeout(deadline); deadline = setTimeout(kill, timeoutMs); }
    });
    child.stderr.on("data", (d) => { stderr += d; });
    // Mid-suite: the copy has started its suite child and that child has made a database under one of its run names.
    // Each probe is bounded and raced against the release, so a stalled probe never keeps the watch from the cleanup.
    while ((killMidSuite || killOnLine || leaderExitOnLine) && !closed && !timedOut && !pending.stopping) {
      // The held-fixture control: the copy committed an ownership fixture and holds before its teardown.
      if (killOnLine?.test(stdout)) { kill(); continue; }
      // The re-quiesce control: the leader alone is killed from outside once the copy holds, and the owner then kills
      // the group that is left (its other member still runs).
      if (leaderExitOnLine?.test(stdout)) {
        process.kill(child.pid, "SIGKILL");
        for (let i = 0; i < 200 && !exited; i++) await new Promise((r) => setTimeout(r, 25));
        kill();
        continue;
      }
      if (killMidSuite && /^CHILD /m.test(stdout)) {
        // The observation-failure control: the probe throws once the copy's suite child is active.
        if (probeFails) throw new Error("control: the observation fails");
        // The stalled-probe control: a probe that never answers (as a stalled server would).
        probes++;
        const probe = probeStalls ? new Promise(() => {}) : harnessDatabases();
        const names = await Promise.race([probe, released.then(() => [])]);
        // The record-window control kills inside the window: a database exists for an intent with no CREATED record yet.
        if (killInWindow) { const held = runs().flatMap((r) => readLedger(r).uncommitted.filter((n) => names.includes(n))); if (held.length) { windowHeld.push(...held); kill(); } else await new Promise((r) => setTimeout(r, 10)); continue; }
        // The kill waits for positive evidence too: a database of the copy's runs that its ledger records as created.
        if (names.some(ours) && runs().some((r) => readLedger(r).created.some((n) => names.includes(n)))) { kill(); continue; }
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    const settled = await Promise.race([closing, postKill]);
    if (notReady) throw new Error(`the copy did not reach ${armOnLine} within ${readyMs / 1000} s, so its deadline was never armed`);
    if (settled.stuck) throw new Error(`the copy did not exit within 10 s of SIGKILL (process group ${child.pid} ${alive(child.pid) ? "still live" : "gone, but never reported its exit"})`);
    exit = settled;
  } catch (error) { failure = error; } finally { clearTimeout(deadline); releaseWatch(); pending.releases.delete(releaseWatch); pending.releases.delete(stopKill); }
  const cleaned = await ownedCleanup();
  // The owner is done: its close watch stops and settles, so nothing of this copy keeps the process alive.
  ownerDone = true;
  endWatch();
  await groupGoneAfterClose;
  // A cleanup failure is added to the observation's own error, never put in its place.
  if (failure || cleaned.failures.length) {
    const error = new CleanupError([...(failure ? [`${failure.message}`] : []), ...cleaned.failures], { cleaned, failure, runs: runs(), pid: child.pid, stdout, probes, closedAt, watchPolls: () => watchPolls });
    // Only the observation-failure control's own expected error, with a clean cleanup, is left for the control to check;
    // any real cleanup failure stays visible to track and the stop handler.
    if (probeFails && failure?.message === "control: the observation fails" && cleaned.failures.length === 0) recorded.add(error);
    // Likewise the late-probe control's own expected failure, when it is the only one.
    if (pending.quiesceControl && !failure && cleaned.failures.length === 1 && quiesceExpired(cleaned.failures[0], 300)) recorded.add(error);
    // Likewise the unknown-inventory control's own expected failure: the leader closed, and its group could not be read.
    // And the never-closed control's: the copy was killed, never reported its close, and nothing was swept for it.
    if (ignoreClose && failure?.message.startsWith("the copy did not exit within 10 s of SIGKILL") && cleaned.failures.length === 1 && cleaned.failures[0].includes("never reported its close")) recorded.add(error);
    // The unreadable-group controls' failures are not exempted here: they reach the stop handler's record like any
    // other, and each control takes its own expected entries off it once it has checked them (takeOwnFailures).
    throw error;
  }
  return { ...exit, timedOut, stdout, stderr, runs: runs(), pid: child.pid, probes, requiesced, mutatedAtEnd: cleaned.mutatedAtEnd, leftAtEnd: cleaned.leftAtEnd, fixturesLeft: cleaned.fixturesLeft, sleepers: cleaned.sleepers, windowHeld };
}
/**
 * Interruption control: an owned copy of this harness, told to send itself SIGTERM at `point` during its first mutant,
 * must exit 143 having put every built module back byte for byte and left no database of its own (checked before its
 * owner's own restore and sweep).
 */
async function interruptionControl(point) {
  const before = harnessFiles.map(sha);
  const child = await ownedHarness({ LINKCHURN_MUT_INTERRUPT: point });
  assert.deepEqual([child.timedOut, child.signal, child.status], [false, null, 143], `interrupted at ${point}: exits 143\n${child.stdout}${child.stderr}`);
  assert.match(child.stdout, /^SIGNAL SIGTERM acknowledged: stopping$/m, `interrupted at ${point}: the handler acknowledged the signal`);
  assert.match(child.stdout, /^CLEANUP verified after SIGTERM: /m, `interrupted at ${point}: the cleanup was verified`);
  assert.equal(/^CHILD /m.test(child.stdout), point === "child", `interrupted at ${point}: ${point === "child" ? "the suite child had started" : "no suite child started after the signal"}`);
  assert.deepEqual([child.mutatedAtEnd, child.leftAtEnd], [[], []], `interrupted at ${point}: the copy itself restored every module and dropped its databases`);
  assert.deepEqual(harnessFiles.map(sha), before, `interrupted at ${point}: every built module is byte-identical to before`);
  process.stdout.write(`CONTROL interrupted at ${point}: exit 143, built modules unchanged, no database left\n`);
}
/**
 * Timeout-path control: an owned copy runs its first mutant with no signal, and its owner kills the whole process group
 * as soon as the copy's suite child has a database of its own, while the mutant is written and the suite is mid-journey. The
 * copy cannot clean up; its owner must: the group is gone, the module it left mutated is put back, and its runs'
 * databases are dropped.
 */
async function timeoutControl() {
  const before = harnessFiles.map(sha);
  const child = await ownedHarness({ LINKCHURN_MUT_INTERRUPT: "none" }, { killMidSuite: true });
  assert.deepEqual([child.timedOut, child.signal], [true, "SIGKILL"], `the timeout path: the copy was killed by its owner\n${child.stdout}${child.stderr}`);
  assert.match(child.stdout, /^CHILD r[0-9a-f]{10} starts$/m, "the timeout path: the suite child had started");
  assert.doesNotMatch(child.stdout, /^CLEANUP /m, "the timeout path: the copy never ran its own cleanup");
  assert.deepEqual(child.mutatedAtEnd, [fileURLToPath(mutations[0][3])], "the timeout path: the copy left its mutant written, and the owner put it back");
  assert.ok(child.leftAtEnd.length > 0, "the timeout path: the killed suite left databases, and the owner swept them");
  assert.deepEqual(harnessFiles.map(sha), before, "the timeout path: every built module is byte-identical to before");
  assert.ok(child.runs.length > 0, "the timeout path: the copy reported its run");
  assert.deepEqual((await harnessDatabases()).filter((n) => child.runs.some((r) => n.startsWith(`lchn_${r}_`))), [], "the timeout path: nothing is left under the copy's runs");
  process.stdout.write(`CONTROL a copy killed mid-suite: process group gone, ${child.mutatedAtEnd.length} module restored, ${child.leftAtEnd.length} database(s) swept by its owner\n`);
}

/**
 * Observation-failure control: the owner's watch of a copy throws while the copy's suite child is active (first mutant
 * written). The owner must still kill and reap the whole group, put the module back and sweep its runs, and its error
 * must name the failed observation and nothing else.
 */
async function observationControl() {
  const before = harnessFiles.map(sha);
  const error = await ownedHarness({ LINKCHURN_MUT_INTERRUPT: "none" }, { killMidSuite: true, probeFails: true }).then(() => undefined, (e) => e);
  assert.ok(error instanceof CleanupError, `the observation fails: the owner reports an error (${error})`);
  // The failure point was reached: the copy's suite child was active when the observation threw.
  assert.match(error.stdout, /^CHILD r[0-9a-f]{10} starts$/m, "the observation fails: the copy's suite child had started");
  assert.deepEqual(error.failures, ["control: the observation fails"], "the observation fails: the error names it, and the cleanup itself had no failure");
  assert.equal(groupAlive(error.pid), false, "the observation fails: the copy's whole process group is gone");
  assert.deepEqual(error.cleaned.mutatedAtEnd, [fileURLToPath(mutations[0][3])], "the observation fails: the copy's written mutant was put back by its owner");
  assert.deepEqual(harnessFiles.map(sha), before, "the observation fails: every built module is byte-identical to before");
  assert.deepEqual((await harnessDatabases()).filter((n) => error.runs.some((r) => n.startsWith(`lchn_${r}_`))), [], "the observation fails: nothing is left under the copy's runs");
  process.stdout.write("CONTROL an observation that throws mid-suite: process group gone, module restored, runs swept by the owner\n");
}

/**
 * Late-probe control: the owner's quiesce of a copy it kills mid-suite has a short deadline (300 ms), and each of its
 * probes answers only after 1.5 s, so the deadline passes with a probe pending. The quiesce must settle at its deadline,
 * reported as a cleanup failure, and send no signal from the moment the reap starts, even when that probe answers later.
 * The owner still kills, reaps, restores and sweeps.
 */
async function lateProbeControl() {
  const before = harnessFiles.map(sha);
  const control = { deadlineMs: 300, probeDelayMs: 1_500, signals: [] };
  pending.quiesceControl = control;
  let error;
  try { error = await ownedHarness({ LINKCHURN_MUT_INTERRUPT: "none" }, { killMidSuite: true }).then(() => undefined, (e) => e); }
  finally { pending.quiesceControl = undefined; }
  // Long enough for the pending probe to answer, and for any round after it to have sent its signals.
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  assert.ok(error instanceof CleanupError, `the late probe: the owner reports the quiesce that passed its deadline (${error})`);
  assert.ok(error.failures.some((f) => quiesceExpired(f, 300)), `the late probe: the failure names the deadline\n${error.failures.join("\n")}`);
  assert.ok(control.killedAt !== undefined, "the late probe: the owner went on to the kill");
  assert.deepEqual(control.signals.filter((s) => s.at >= control.killedAt), [], "the late probe: no signal is sent once the reap starts");
  assert.deepEqual(control.signals.map((s) => s.signal), ["SIGSTOP"], "the late probe: the only signal is the stop before the first probe");
  assert.equal(groupAlive(error.pid), false, "the late probe: the copy's whole process group is gone");
  assert.deepEqual(harnessFiles.map(sha), before, "the late probe: every built module is byte-identical to before");
  assert.deepEqual((await harnessDatabases()).filter((n) => error.runs.some((r) => n.startsWith(`lchn_${r}_`))), [], "the late probe: nothing is left under the copy's runs");
  process.stdout.write("CONTROL a quiesce whose probe answers after its deadline: it settled at the deadline, sent nothing after the reap began, and the owner still cleaned up\n");
}
/**
 * Record-window control: a kill that lands after a CREATE committed and before the run recorded it would leave
 * a database the sweep must refuse. The copy's suite is held in that window (LINK_CHURN_RECORD_DELAY_MS), and its owner
 * kills it there: the owner must first let it write the record (quiesceGroup), so its sweep is clean.
 */
/** A watch query that settles after the child ended, having seen a database: no timeout is recorded and nothing is killed. */
async function lateWatchControl() {
  process.env.LINKCHURN_MUT_WATCH_LATE = "1";
  let result;
  try { result = await run(mutations[0][2], { killInWindow: true }); } finally { delete process.env.LINKCHURN_MUT_WATCH_LATE; }
  assert.deepEqual([result.status, result.signal, result.error?.code], [0, null, undefined], "a late watch query: the child's own result stands (no timeout, no kill)");
  assert.deepEqual(result.held, ["linkchurn_mut_late_synthetic"], "a late watch query: what it saw is still reported");
  process.stdout.write("CONTROL a record-window watch query that settles after its child ended: no timeout was recorded and nothing was killed\n");
}
/** A suite child whose spawn fails, with the record-window watch on: the run settles, bounded, naming the spawn error. */
async function failedSpawnWatchControl() {
  process.env.LINKCHURN_MUT_SPAWN_FAIL = "1";
  let outcome, bound;
  const started = Date.now();
  try {
    outcome = await Promise.race([
      run(mutations[0][2], { killInWindow: true }).then((result) => ({ result }), (error) => ({ error })),
      new Promise((r) => { bound = setTimeout(() => r({ hung: true }), 20_000); }),
    ]);
  } finally { clearTimeout(bound); delete process.env.LINKCHURN_MUT_SPAWN_FAIL; }
  assert.ok(!outcome.hung, "a failed spawn with the watch on: the run settled within 20 s (the watch ended at the close)");
  assert.equal(outcome.error, undefined, `a failed spawn with the watch on: the run's cleanup was clean (${outcome.error?.message})`);
  assert.equal(outcome.result.error?.code, "ENOENT", "a failed spawn with the watch on: the run reports the spawn error");
  // Its `close` carries the spawn's errno as the status (no exit status exists), and no signal.
  assert.deepEqual([outcome.result.signal, outcome.result.watchFailure], [null, undefined], "a failed spawn with the watch on: no signal, and the watch did not fail");
  process.stdout.write(`CONTROL a suite child whose spawn failed, with the record-window watch on: the run settled in ${Date.now() - started} ms, its watch ended at the close\n`);
}
/** A record-window watch that fails on a normally completing run fails that run, named by the run's own cleanup. */
async function watchFailureControl() {
  process.env.LINKCHURN_MUT_FAIL_WATCH = "1";
  let error;
  try { error = await run(mutations[0][2], { killInWindow: true }).then(() => undefined, (e) => e); }
  finally { delete process.env.LINKCHURN_MUT_FAIL_WATCH; }
  assert.ok(error instanceof CleanupError, `the watch failure: the run fails with a cleanup error (${error?.message ?? "it passed"})`);
  assert.deepEqual(error.failures.map((f) => f.replace(/run r[0-9a-f]{10}:/, "run <run>:")), ["the record-window watch of run <run>: control: the record-window watch fails"],
    "the watch failure: the cleanup names the watch, and nothing else failed");
  // The child itself completed normally: only its watch failed.
  assert.deepEqual([error.result?.status, error.result?.signal, error.result?.error], [0, null, undefined], "the watch failure: the run's child completed normally");
  // The run is tracked, so its failure also reached the stop handler's record: this control expected it, and takes it off,
  // except once a stop is under way, when the stop keeps it (so the stop reports it) and nothing more is asserted of it.
  if (!pending.stopping) {
    for (const f of error.failures) { const at = pending.failures.indexOf(f); if (at >= 0) pending.failures.splice(at, 1); }
    assert.equal(pending.failures.some((f) => f.includes("record-window watch")), false, "the watch failure is the run's, and nothing of it is left for a stop");
  }
  process.stdout.write("CONTROL a record-window watch that fails on a normally completing run fails that run, named by its cleanup\n");
}
async function runRecordWindowControl() {
  process.env.LINK_CHURN_RECORD_DELAY_MS = "1500";
  let result;
  try { result = await run(undefined, { killInWindow: true }); } finally { delete process.env.LINK_CHURN_RECORD_DELAY_MS; }
  // run() did not throw, so its sweep was clean: the held database was recorded before the kill.
  assert.ok(result.held.length > 0, "a suite child's record window: it was killed with a committed CREATE not yet recorded");
  assert.equal(result.signal, "SIGKILL", "a suite child's record window: the child was killed");
  assert.deepEqual((await harnessDatabases()).filter((n) => result.held.includes(n)), [], "a suite child's record window: the held database is gone");
  process.stdout.write("CONTROL a suite child killed between a CREATE's commit and its record: it recorded it first, and its sweep was clean\n");
}
async function recordWindowControl() {
  const before = harnessFiles.map(sha);
  const child = await ownedHarness({ LINKCHURN_MUT_INTERRUPT: "none", LINK_CHURN_RECORD_DELAY_MS: "1500" }, { killMidSuite: true, killInWindow: true });
  assert.deepEqual([child.timedOut, child.signal], [true, "SIGKILL"], `the record window: the copy was killed by its owner\n${child.stdout}${child.stderr}`);
  // The cleanup did not fail (ownedHarness would have thrown): each held database was recorded before the kill. Whether the
  // suite's own teardown dropped it in the moment the copy ran, or the owner's sweep did, it is gone.
  assert.ok(child.windowHeld.length > 0, "the record window: the owner killed with a committed CREATE not yet recorded");
  assert.deepEqual((await harnessDatabases()).filter((n) => child.windowHeld.includes(n)), [], "the record window: the held database is gone");
  assert.deepEqual(harnessFiles.map(sha), before, "the record window: every built module is byte-identical to before");
  assert.deepEqual((await harnessDatabases()).filter((n) => child.runs.some((r) => n.startsWith(`lchn_${r}_`))), [], "the record window: nothing is left under the copy's runs");
  process.stdout.write(`CONTROL a kill between a CREATE's commit and its record: the owner let the copy record it first, and the cleanup was clean (${child.leftAtEnd.length} swept by the owner)\n`);
}

/**
 * Stalled-probe control: the owner's database probe never answers once the copy's suite child is active. The deadline
 * must still kill the group and release the watch, so the cleanup runs: group gone, module put back, runs swept.
 */
async function stalledProbeControl() {
  const before = harnessFiles.map(sha);
  const child = await ownedHarness({ LINKCHURN_MUT_INTERRUPT: "full" }, { killMidSuite: true, probeStalls: true, timeoutMs: 8_000, armOnLine: /^CHILD r[0-9a-f]{10} starts$/m, readyMs: 60_000 });
  // The failure point was reached: the copy's suite child had started and the owner was inside a probe that never answered.
  assert.match(child.stdout, /^CHILD r[0-9a-f]{10} starts$/m, "a stalled probe: the copy's suite child had started");
  assert.equal(child.probes, 1, "a stalled probe: the owner entered exactly one probe, which never answered");
  assert.deepEqual([child.timedOut, child.signal], [true, "SIGKILL"], `a stalled probe: the deadline killed the copy\n${child.stdout}${child.stderr}`);
  assert.equal(groupAlive(child.pid), false, "a stalled probe: the copy's whole process group is gone");
  assert.deepEqual(harnessFiles.map(sha), before, "a stalled probe: every built module is byte-identical to before");
  assert.deepEqual((await harnessDatabases()).filter((n) => child.runs.some((r) => n.startsWith(`lchn_${r}_`))), [], "a stalled probe: nothing is left under the copy's runs");
  process.stdout.write("CONTROL a probe that never answers: the deadline still reached the cleanup (group gone, modules unchanged, runs swept)\n");
}
/**
 * Ownership control: a sweep drops only what its run's ledger records as created. A database under the run's own
 * prefix with no record, an intent with no record that its CREATE committed, a record with no intent before it, a
 * malformed line and another run's database all survive, and the sweep fails naming each ambiguous entry. It is tracked
 * through its teardown, and every fixture name is known to the stop handler's check, so an interruption waits for the
 * teardown and then verifies that no fixture is left.
 */
function exactNameControl() { return track(exactNameControlOnce()); }
/**
 * Sends one ownership fixture's CREATE. A copy announces the name first (`FIXTURE <name>`), and the `fixture1` and
 * `fixture2` points signal with the CREATE sent but not yet answered. The control is tracked work, so a stop waits for the
 * CREATE to settle and for the control's teardown, with no time bound, before it checks that no fixture is left.
 */
async function createFixture(client, name, point) {
  if (INTERRUPT) process.stdout.write(`FIXTURE ${name}\n`);
  const sent = client.query(`CREATE DATABASE ${client.escapeIdentifier(name)}`);
  // The held-fixture control: the CREATE commits, then the copy holds before its teardown until its owner kills it.
  if (INTERRUPT === point && process.env.LINKCHURN_MUT_FIXTURE_HOLD === "1") { await sent; process.stdout.write("FIXTURE HELD\n"); await new Promise(() => undefined); }
  interruptAt(point);
  await sent;
}
/**
 * The ownership control's teardown. Its fixture client may have ended on a query timeout with a CREATE still running on
 * the server, so the drops wait until no backend carries the fixtures' tag (drainTagged). If that cannot be verified,
 * nothing is dropped and the failure names the tag and every exact name. Returns the failures, each named.
 */
async function teardownFixtures(fixtures, app, boundMs = 30_000) {
  const teardown = [];
  try {
    await withClient("the ownership control's teardown", async (client) => {
      try { await drainTagged(client, [app], fixtures, boundMs); } catch (error) { teardown.push(error.message); return; }
      for (const d of fixtures) {
        try { await client.query(`DROP DATABASE IF EXISTS ${client.escapeIdentifier(d)} WITH (FORCE)`); } catch (error) { teardown.push(`drop of ${d}: ${error.message}`); }
      }
    });
  } catch (error) { teardown.push(error.message); }
  return teardown;
}
/**
 * The teardown's drain: a fixture whose tagged backend is still running a statement (pg_sleep stands in for a CREATE
 * that outlived its client's timeout) is not dropped within a 500 ms bound, and the failure names the tag and the
 * fixture; once the backend has gone, the same teardown drops it.
 */
function teardownDrainControl() { return track(teardownDrainControlOnce()); }
async function teardownDrainControlOnce() {
  checkpoint();
  const app = `lchn_fix_${randomBytes(4).toString("hex")}`, fixture = `lchn_r${randomBytes(5).toString("hex")}_ctl_9_${randomBytes(6).toString("hex")}`;
  pending.fixtures.add(fixture);
  const exists = () => withClient("the teardown drain control", async (client) => (await client.query("SELECT datname FROM pg_database WHERE datname = $1", [fixture])).rows.map((r) => r.datname));
  let failure, closeFailure;
  try {
    await withClient("the teardown drain control", (client) => client.query(`CREATE DATABASE ${client.escapeIdentifier(fixture)}`));
    const url = new URL(process.env.DATABASE_URL);
    url.searchParams.set("application_name", app);
    const busy = boundedClient(url.toString());
    let sleeping;
    try {
      await busy.connect();
      sleeping = busy.query("SELECT pg_sleep(2)");
      await new Promise((r) => setTimeout(r, 200));
      const held = await teardownFixtures([fixture], app, 500);
      assert.deepEqual(held, [`a fixture connection (${app}) is still open after 0.5 s, so these fixtures are left untouched: ${fixture}`], "the teardown drain: a tagged backend still running holds every drop, named");
      assert.deepEqual(await exists(), [fixture], "the teardown drain: the held fixture was not dropped");
    } catch (error) { failure = error; }
    // The busy client is closed whatever happened; a failed close is kept apart and never takes the control's place.
    await sleeping?.catch(() => undefined);
    try { await closeBounded(busy, "the teardown drain control's busy client"); } catch (error) { closeFailure = error; }
  } catch (error) { failure ??= error; }
  // The teardown runs whatever happened above, after the busy client's own cleanup; the control's failure stays first,
  // then the close failure, then the teardown's.
  const teardown = await teardownFixtures([fixture], app);
  let left = [];
  try { left = await exists(); } catch (error) { teardown.push(`check of the drain control's fixture: ${error.message}`); }
  if (left.length && !teardown.length) teardown.push(`the drain control's fixture is left after its drop: ${left.join(", ")}`);
  const after = [...(closeFailure ? [`${closeFailure.message}`] : []), ...teardown];
  if (failure && after.length) throw new CleanupError([`${failure.message}`, ...after], { failure });
  if (failure) throw failure;
  if (closeFailure) throw new CleanupError(after, { failure: closeFailure });
  assert.deepEqual(teardown, [], "the teardown drain: once the backend is gone, the fixture is dropped");
  assert.deepEqual(left, [], "the teardown drain: nothing is left");
  process.stdout.write("CONTROL a fixture whose tagged backend still runs is not dropped, and the failure names the tag and the fixture; once it is gone the fixture is dropped\n");
}
async function exactNameControlOnce() {
  checkpoint();
  const runName = `r${randomBytes(5).toString("hex")}`, name = (n) => `lchn_${runName}_ctl_${n}_${randomBytes(6).toString("hex")}`;
  // own: intended and recorded as created. unowned: the run's own prefix and shape, but no record. uncommitted: an intent
  // with no record of its CREATE committing, whose database exists. orphan: recorded as created with no intent before it.
  // neighbour: another run's prefix. A malformed line names a database the sweep must never touch.
  const own = name(1), unowned = name(2), uncommitted = name(3), orphan = name(5), neighbour = `lchn_${runName}0_other`;
  const validRun = `r${randomBytes(5).toString("hex")}`, validOwn = `lchn_${validRun}_ctl_7_${randomBytes(6).toString("hex")}`, validStray = `lchn_${validRun}_ctl_8_${randomBytes(6).toString("hex")}`;
  const first = [own, unowned, uncommitted, orphan, neighbour], fixtures = [...first, validOwn, validStray];
  const bad = `CREATED ${name(4)}" WITH (FORCE); DROP DATABASE "${neighbour}`;
  for (const d of fixtures) pending.fixtures.add(d);
  let failure;
  const fixtureApp = `lchn_fix_${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(ledgerOf(runName), [`INTENT ${own}`, `CREATED ${own}`, `INTENT ${uncommitted}`, bad, `CREATED ${orphan}`, ""].join("\n"));
    // The fixtures' connection is tagged on its URL (the URL's own query wins over a config option), and a copy announces
    // the tag before it connects, so its owner can wait out a CREATE still running for a copy it killed.
    const fixtureUrl = new URL(process.env.DATABASE_URL);
    fixtureUrl.searchParams.set("application_name", fixtureApp);
    if (INTERRUPT) process.stdout.write(`FIXTUREAPP ${fixtureApp}\n`);
    await withClient("the ownership control", async (client) => {
      for (const d of first) { checkpoint(); await createFixture(client, d, "fixture1"); }
      const made = (await client.query("SELECT datname FROM pg_database WHERE datname = ANY($1) ORDER BY 1", [first])).rows.map((r) => r.datname);
      assert.deepEqual(made, [...first].sort(), "every fixture exists before the sweep");
      await assert.rejects(dropRunDatabases(runName), (error) => {
        assert.match(error.message, new RegExp(`${uncommitted} has no record that its CREATE committed, so it is left untouched`), "the uncommitted intent is reported");
        // ...in the words the failed-quiesce control recognises as a handoff, and only that part.
        assert.deepEqual(error.message.split("; ").map((part) => handedOffName(part, runName)).filter(Boolean), [uncommitted], "the failed-quiesce control reads the sweep's handoff, and nothing else, by name");
        assert.ok(error.message.includes(`ledger line ${JSON.stringify(bad)} rejected`), "the malformed line is reported");
        assert.ok(error.message.includes(`ledger line ${JSON.stringify(`CREATED ${orphan}`)} rejected`), "a record with no intent before it is reported");
        assert.ok(error.message.includes(`${unowned} is under the run's prefix with no ledger record, so it is left untouched`), "the unrecorded database under the run's prefix is reported");
        assert.ok(!error.message.includes(`${neighbour} is under`), "another run's database is not this run's to report");
        return true;
      }, "a sweep with ambiguous entries fails, naming each");
      const left = (await client.query("SELECT datname FROM pg_database WHERE datname = ANY($1) ORDER BY 1", [fixtures])).rows.map((r) => r.datname);
      assert.deepEqual(left, [unowned, uncommitted, orphan, neighbour].sort(), "the sweep dropped only its recorded database; the unrecorded one under its own prefix survives");
      // An otherwise valid ledger: the run's own recorded database is dropped, and an unrecorded one under its exact
      // prefix is still reported by name and left in place (the sweep does not pass silently).
      writeFileSync(ledgerOf(validRun), [`INTENT ${validOwn}`, `CREATED ${validOwn}`, ""].join("\n"));
      for (const d of [validOwn, validStray]) { checkpoint(); await createFixture(client, d, "fixture2"); }
      await assert.rejects(dropRunDatabases(validRun), (error) => {
        assert.equal(error.message, `${validStray} is under the run's prefix with no ledger record, so it is left untouched`, "a valid ledger's sweep names the unrecorded database, and only it");
        return true;
      }, "a sweep that finds an unrecorded database under its prefix fails");
      const validLeft = (await client.query("SELECT datname FROM pg_database WHERE datname = ANY($1) ORDER BY 1", [[validOwn, validStray]])).rows.map((r) => r.datname);
      assert.deepEqual(validLeft, [validStray], "with a valid ledger, the recorded database is dropped and the unrecorded one survives");
    }, fixtureUrl.toString());
  } catch (error) { failure = error; }
  // Teardown: every drop, the ledger's removal and the close are attempted, each failure named.
  const teardown = await teardownFixtures(fixtures, fixtureApp);
  // The control's ledgers are its record of what it made, so they go only once every drop succeeded.
  if (!teardown.length) for (const r of [runName, validRun]) { try { rmSync(ledgerOf(r), { force: true }); } catch (error) { teardown.push(`removal of the control's ledger: ${error.message}`); } }
  // The names stay registered after a clean teardown: a later stop checks them too, as positive evidence that none is left.
  // The control's own failure stays first; a teardown failure is added to it, never put in its place.
  if (teardown.length) throw new CleanupError([...(failure ? [`${failure.message}`] : []), ...teardown], { failure });
  if (failure) throw failure;
  process.stdout.write("CONTROL a sweep drops only what its run's ledger records as created: an unrecorded database under the run's prefix (with a valid ledger too), an uncommitted intent and malformed lines are left untouched and reported\n");
}

/**
 * Bound controls: a client whose end() never settles is torn down within its bound (socket destroyed, named error), and
 * a `query_timeout` in the database URL cannot lower or lift the harness's own cap.
 */
async function boundControls() {
  checkpoint();
  let destroyed = false;
  const stuck = { end: () => new Promise(() => {}), connection: { stream: { destroy: () => { destroyed = true; } } } };
  await assert.rejects(closeBounded(stuck, "a stuck client"), /^Error: teardown of a stuck client: client\.end\(\) did not finish within 5 s; its socket was destroyed$/,
    "a client whose end() never settles fails its teardown by name");
  assert.equal(destroyed, true, "and its socket is destroyed");
  const url = new URL(process.env.DATABASE_URL);
  url.searchParams.set("query_timeout", "1");
  // The failure point is real: a plain client given the same URL and the same 30 s cap does cut the query.
  const plain = new pg.Client({ connectionString: url.toString(), connectionTimeoutMillis: 10_000, query_timeout: 30_000 });
  plain.on("error", () => undefined);
  await plain.connect();
  try {
    await assert.rejects(plain.query("SELECT pg_sleep(0.2)"), /Query read timeout/, "without the strip, the URL's query_timeout overrides the cap");
  } finally { await closeBounded(plain, "the plain URL client"); }
  const client = boundedClient(url.toString());
  await client.connect();
  try {
    await client.query("SELECT pg_sleep(0.2)");
  } finally { await closeBounded(client, "the URL-override control"); }
  // Group-state parser: zombies are not live members; a live member (even beside zombies) is; an unreadable or garbled
  // /proc entry is uncertain and counts as live (fail closed); a member of another group does not count.
  const stat = (pid, comm, state, pgrp) => `${pid} (${comm}) ${state} 1 ${pgrp} ${pgrp} 0 -1 4194560`;
  assert.equal(groupState(4242, () => [stat(4242, "node", "Z", 4242), stat(4243, "node (x) y", "Z", 4242)]), "gone", "a zombie-only group is gone");
  // What a reaped task reads while the kernel releases it (as seen during a group's teardown): it has ended.
  assert.equal(groupState(4242, () => [stat(4242, "node", "Z", 4242), "4243 (node) X 0 -1 -1 0 -1 4227084 98 0 0"]), "gone", "a dead task being released (state X, pgrp -1) has ended");
  assert.equal(groupIdentity(4242, "t", () => [stat(4242, "node", "Z", 4242), "4243 (node) X 0 -1 -1 0 -1 4227084 98 0 0"], () => { throw new Error("no environ read expected"); }), "gone", "identity: a dead task being released has ended");
  assert.equal(groupState(4242, () => [stat(4242, "node", "Z", 4242), stat(4243, "sh", "S", 4242)]), "live", "a live member beside zombies keeps the group live");
  assert.equal(groupState(4242, () => [stat(4243, "sh", "R", 4241), undefined]), "gone", "members of another group, and ended processes, do not count");
  assert.equal(groupState(4242, () => ["garbled"]), "unknown", "a garbled entry is uncertain");
  assert.equal(groupState(4242, () => { throw new Error("EACCES"); }), "unknown", "an unreadable /proc is uncertain");
  process.stdout.write("CONTROL group state: zombie-only groups and released tasks are gone, uncertain reads count as live\n");
  process.stdout.write("CONTROL a stuck end() is torn down by name, and a URL query_timeout does not override the harness cap\n");
}

/**
 * The quiesce self-checks interrupted while a sleeper is held: a copy runs only those checks and signals itself 100 ms
 * into the first one. It must exit 143 with its cleanup verified, and the sleeper it announced must be gone.
 */
async function selfCheckInterruptControl() {
  const child = await ownedHarness({ LINKCHURN_MUT_INTERRUPT: "selfcheck" });
  const sleepers = [...child.stdout.matchAll(/^SLEEPER (\d+)$/gm)].map((m) => Number(m[1]));
  {
    assert.deepEqual([child.timedOut, child.signal, child.status], [false, null, 143], `a self-check interrupted: exits 143\n${child.stdout}${child.stderr}`);
    assert.match(child.stdout, /^CLEANUP verified after SIGTERM: /m, "a self-check interrupted: the cleanup was verified");
    assert.equal(sleepers.length, 1, `a self-check interrupted: the copy announced the one sleeper it held\n${child.stdout}`);
    // No fallback kill here: a sleeper still live is not known to be the copy's any more, so it is only named.
    assert.deepEqual(sleepers.filter(groupAlive), [], `a self-check interrupted: its sleeper is gone (left: ${sleepers.filter(groupAlive).join(", ")})`);
  }
  process.stdout.write("CONTROL a quiesce self-check interrupted while it held a sleeper: the stop ended the sleeper, exit 143\n");
}
/**
 * A suite child whose quiesce before its kill fails: it runs the whole suite (well over 2 s, so no journey can finish
 * first), its timeout (2 s) starts the kill, the quiesce expires (300 ms
 * deadline, every probe 1.5 s late), and the kill follows. The run must still sweep, then reject naming the quiesce.
 */
async function childQuiesceFailureControl() {
  pending.quiesceControl = { deadlineMs: 300, probeDelayMs: 1_500, signals: [] };
  let error;
  try { error = await run(undefined, { timeoutMs: 2_000, expectQuiesceFailure: true }).then(() => undefined, (e) => e); } finally { pending.quiesceControl = undefined; }
  assert.ok(error instanceof CleanupError, `a failed suite-child quiesce: the run failed (${error?.message ?? "it passed"})`);
  assert.ok(/^quiesce of the suite child of run r[0-9a-f]{10} before its kill: /.test(error.failures[0]) && quiesceExpired(error.failures[0], 300), `${error.failures[0]}: ` + "a failed suite-child quiesce: the run's error names the quiesce");
  assert.equal(error.result?.signal, "SIGKILL", "a failed suite-child quiesce: the child was still killed");
  // The kill may have landed in a record window (a quiesce that failed guarantees nothing): such a database is named in
  // the sweep's failure and left untouched; this control is the operator for its own run and drops it by that name.
  const sweep = `sweep of run ${error.runName}: `, extra = error.failures.slice(1);
  const parts = extra.flatMap((f) => f.startsWith(sweep) ? f.slice(sweep.length).split("; ") : [f]);
  const named = parts.map((part) => handedOffName(part, error.runName));
  assert.ok(extra.every((f) => f.startsWith(sweep)) && named.every((n) => n !== undefined), `a failed suite-child quiesce: nothing else failed (${extra.join("; ")})`);
  if (named.length) await withClient("the operator's drop", async (client) => { for (const name of named) await client.query(`DROP DATABASE IF EXISTS ${client.escapeIdentifier(name)} WITH (FORCE)`); });
  // Those handoffs reached the stop handler's record (only the quiesce failure is the control's own); once the operator
  // has dropped them, they are taken off it again.
  if (!pending.stopping) for (const entry of extra) { const at = pending.failures.indexOf(entry); assert.ok(at >= 0, "a failed suite-child quiesce: a sweep failure reached the stop handler's record"); pending.failures.splice(at, 1); }
  assert.deepEqual((await harnessDatabases()).filter((n) => n.startsWith(`lchn_${error.runName}_`)), [], "a failed suite-child quiesce: nothing is left under the run");
  process.stdout.write(`CONTROL a suite child whose quiesce failed before its kill: the run swept, then failed naming the quiesce${named.length ? ` (${named.length} handed off)` : ""}\n`);
}
/**
 * A suite child that closes while its quiesce is under way: a stand-in child is given a 100 ms timeout, its quiesce's
 * probes answer 2 s late, and the child is killed from outside at 400 ms. The run's kill must end at the close, with
 * no signal sent to the pid afterwards (no SIGKILL from the kill, no SIGCONT or SIGSTOP from the quiesce).
 */
async function childClosedControl() {
  checkpoint();
  const control = { deadlineMs: 10_000, probeDelayMs: 2_000, signals: [], kills: [] };
  pending.quiesceControl = control;
  const runName = `r${randomBytes(5).toString("hex")}`;
  let result;
  try {
    const settled = track(suiteChild(runName, ["-e", "setInterval(() => undefined, 1000)"], process.env, 100, false));
    await new Promise((r) => setTimeout(r, 400));
    const pid = [...pending.children.keys()].at(-1);
    assert.ok(pid !== undefined, "a closed suite child: the stand-in is running");
    const killedOutside = Date.now();
    process.kill(pid, "SIGKILL");
    result = await settled;
    assert.ok(Date.now() - killedOutside < 1_000, `a closed suite child: the run settled ${Date.now() - killedOutside} ms after the close, not at it`);
  } finally { pending.quiesceControl = undefined; }
  await new Promise((r) => setTimeout(r, 2_500));
  assert.equal(result.quiesceFailure, undefined, `a closed suite child: its quiesce ended without a failure (${result.quiesceFailure})`);
  assert.deepEqual(control.signals.map((s) => s.signal), ["SIGSTOP"], `a closed suite child: only the first stop was sent (${control.signals.map((s) => s.signal).join(", ")})`);
  assert.deepEqual(control.signals.filter((s) => s.at > result.exitAt), [], "a closed suite child: nothing was sent after the exit");
  assert.deepEqual(control.kills, [], "a closed suite child: no final SIGKILL went to its pid");
  process.stdout.write("CONTROL a suite child that closed while its quiesce was under way: the kill ended at the close, nothing sent to its pid after\n");
}
/**
 * A copy killed by its owner with a committed ownership fixture and no teardown (it holds after its first fixture
 * CREATE): the owner must wait out the copy's tagged connection, drop the fixture by its announced name, and find
 * nothing left.
 */
async function heldFixtureControl() {
  const child = await ownedHarness({ LINKCHURN_MUT_INTERRUPT: "fixture1", LINKCHURN_MUT_FIXTURE_HOLD: "1" }, { killOnLine: /^FIXTURE HELD$/m });
  const names = [...child.stdout.matchAll(/^FIXTURE (lchn_[a-z0-9_]+)$/gm)].map((m) => m[1]);
  assert.deepEqual([child.timedOut, child.signal], [true, "SIGKILL"], `a held fixture: the copy was killed by its owner\n${child.stdout}${child.stderr}`);
  assert.equal(names.length, 1, "a held fixture: the copy announced its one fixture");
  assert.deepEqual(child.fixturesLeft, names, "a held fixture: the owner found the committed fixture and dropped it");
  const left = await withClient("the held fixture check", async (client) => (await client.query("SELECT datname FROM pg_database WHERE datname = ANY($1::text[])", [names])).rows.map((r) => r.datname));
  assert.deepEqual(left, [], "a held fixture: nothing is left");
  process.stdout.write("CONTROL a copy killed with a committed fixture and no teardown: its owner dropped it by its announced name\n");
}

/**
 * A copy whose leader closes while its process group cannot be read for certain (every /proc read after the close
 * fails): the owner must not signal it, must report the group as not known to be gone, must sweep nothing, and its
 * close watch must stop once the owner is done, so nothing keeps this process polling.
 */
async function unknownInventoryControl() {
  const error = await ownedHarness({ LINKCHURN_MUT_INTERRUPT: "selfcheck" }, { inventoryUnknownAfterClose: true }).then(() => undefined, (e) => e);
  assert.ok(error instanceof CleanupError, `an unknown inventory: the owner reported a failure (${error?.message ?? "it passed"})`);
  // The quiesce could pause nothing (the group was unreadable), and that is named too, before the group it could not read.
  assert.deepEqual(error.cleaned.failures, [`quiesce of process group ${error.pid} before its kill: the group could not be paused before its kill (its identity reads unknown)`, `process group ${error.pid} is still live after SIGKILL, or its state could not be read for certain (unknown)`], "an unknown inventory: the failures are the pause it could not make and the group it could not read");
  assert.equal(error.cleaned.swept, false, "an unknown inventory: no database was swept");
  const polls = error.watchPolls();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(error.watchPolls(), polls, "an unknown inventory: the close watch stopped when the owner was done");
  takeOwnFailures(error, "an unknown inventory");
  process.stdout.write(`CONTROL a copy whose group cannot be read after its close: the owner reported it, swept nothing, and its close watch stopped (${polls} polls)\n`);
}

/** A copy killed while it holds a self-check sleeper (a group of its own): its owner must adopt the sleeper and end it. */
async function heldSleeperControl() {
  const child = await ownedHarness({ LINKCHURN_MUT_INTERRUPT: "hold" }, { killOnLine: /^HELD$/m });
  {
    assert.deepEqual([child.timedOut, child.signal], [true, "SIGKILL"], `a held sleeper: the copy was killed by its owner\n${child.stdout}${child.stderr}`);
    assert.equal(child.sleepers.length, 1, "a held sleeper: the owner adopted the one sleeper the copy announced");
    // No fallback kill: the owner's adoption is the only kill, and it requires the copy's token.
    assert.deepEqual(child.sleepers.filter(groupAlive), [], `a held sleeper: the sleeper is gone (${child.sleepers.map(groupMembersSeen).join(" | ")})`);
  }
  process.stdout.write("CONTROL a copy killed while it held a self-check sleeper: its owner adopted the sleeper and ended it\n");
}
/**
 * Waits, bounded, for the owner's first stop of a copy. An owner that settles first (a copy that failed to spawn, or
 * exited early) or the deadline ends the wait with a named failure. On the deadline the copy is killed through its
 * owner's path, and the owner's cleanup is awaited before the failure is raised, so no copy outlives the throw.
 */
async function awaitFirstStop(control, owned, handle, readyMs, label) {
  let ownerSettled = false;
  void owned.finally(() => { ownerSettled = true; });
  const readyBy = Date.now() + readyMs;
  while (!control.signals.some((s) => s.signal === "SIGSTOP")) {
    if (ownerSettled) throw new Error(`${label}: the owner settled before its first stop (${(await owned)?.message ?? "it passed"})`);
    if (Date.now() > readyBy) {
      handle.kill?.();
      const result = await owned;
      throw Object.assign(new Error(`${label}: no first stop within ${readyMs / 1000} s (the copy was killed and its owner settled: ${result?.message ?? "clean"})`), { ownerSettled });
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}
/**
 * The re-quiesce: a copy holds with a second member in its group; its leader alone is killed from outside, and the
 * owner's first read of the group's identity after that exit is inconclusive, so its first quiesce pauses nothing. The
 * owner must quiesce again once the group reads as the copy's, so a SIGSTOP comes before its SIGKILL, and clean up.
 */
async function requiesceControl() {
  const control = { signals: [], kills: [] };
  pending.quiesceControl = control;
  let child;
  try { child = await ownedHarness({ LINKCHURN_MUT_INTERRUPT: "holdgroup" }, { leaderExitOnLine: /^HELD$/m, identityUnknownReads: 1 }); }
  finally { pending.quiesceControl = undefined; }
  assert.ok(child.requiesced >= 1, `the re-quiesce: the owner quiesced again after an attempt that paused nothing (${child.requiesced})`);
  const firstStop = control.signals.find((s) => s.signal === "SIGSTOP");
  assert.ok(firstStop && control.kills.length > 0 && firstStop.at <= control.kills[0].at, "the re-quiesce: a SIGSTOP came before the owner's SIGKILL");
  assert.ok(!groupAlive(child.pid), "the re-quiesce: the copy's group is gone");
  process.stdout.write("CONTROL a quiesce that paused nothing (identity inconclusive after the leader's exit): the owner quiesced again before its kill, and cleaned up\n");
}
/**
 * Run registration: an owner that never acknowledges a copy's run (the acknowledgement held back) must keep the copy
 * from starting it. The copy fails, naming the run, with no suite child started and nothing made under the run.
 */
async function registrationControl() {
  const child = await ownedHarness({ LINKCHURN_MUT_INTERRUPT: "none", LINKCHURN_MUT_ACK_MS: "1000" }, { ackHeld: true });
  assert.equal(child.status, 1, `run registration: the copy failed\n${child.stdout}${child.stderr}`);
  assert.equal(child.runs.length, 1, "run registration: the copy reported one run");
  assert.match(child.stderr, new RegExp(`the owner did not acknowledge run ${child.runs[0]} within 1 s, so the run never started`), "run registration: the copy named the unacknowledged run");
  assert.doesNotMatch(child.stdout, /^CHILD /m, "run registration: no suite child started");
  assert.deepEqual((await harnessDatabases()).filter((n) => n.startsWith(`lchn_${child.runs[0]}_`)), [], "run registration: nothing was made under the run");
  process.stdout.write("CONTROL a run its owner never acknowledged: the copy never started it, and failed naming it\n");
}
/**
 * The readiness deadline: a copy that never reaches its first stop (it holds no line the owner waits for, and nothing
 * records a stop) is killed through its owner's path when the 2 s deadline passes, and the failure is raised only once
 * the owner has settled, with the copy's group gone.
 */
async function readinessDeadlineControl() {
  const control = { signals: [] };
  const handle = {};
  let pid;
  const owned = ownedHarness({ LINKCHURN_MUT_INTERRUPT: "hold" }, { killOnLine: /^NEVER$/m, handle }).then((r) => { pid = r.pid; }, (e) => { pid = e.pid; return e; });
  const error = await awaitFirstStop(control, owned, handle, 2_000, "the readiness deadline").then(() => undefined, (e) => e);
  assert.match(error?.message ?? "", /^the readiness deadline: no first stop within 2 s \(the copy was killed and its owner settled: clean\)$/, `the readiness deadline: a named failure after a clean owner cleanup (${error?.message})`);
  assert.equal(error.ownerSettled, true, "the readiness deadline: the owner settled before the failure was raised");
  assert.ok(pid !== undefined && !groupAlive(pid), "the readiness deadline: the copy's group is gone");
  process.stdout.write("CONTROL a copy that never reaches its first stop: the deadline killed it through its owner, and the failure came after the owner settled\n");
}
/**
 * A copy whose leader exits while its owner's quiesce is under way (the copy holds; its quiesce probes answer 1.5 s
 * late; the leader is killed from outside 300 ms after the first stop), with its group unreadable from then on: the
 * owner must send nothing to the group after the close, report it, and sweep nothing.
 */
async function closedDuringQuiesceControl() {
  const control = { deadlineMs: 20_000, probeDelayMs: 1_500, signals: [], kills: [] };
  pending.quiesceControl = control;
  let error;
  try {
    const handle = {};
    const owned = ownedHarness({ LINKCHURN_MUT_INTERRUPT: "hold" }, { killOnLine: /^HELD$/m, inventoryUnknownAfterClose: true, handle }).then(() => undefined, (e) => e);
    await awaitFirstStop(control, owned, handle, 60_000, "a close during the quiesce");
    await new Promise((r) => setTimeout(r, 300));
    process.kill(control.signals.find((s) => s.signal === "SIGSTOP").target, "SIGKILL");
    error = await owned;
  } finally { pending.quiesceControl = undefined; }
  assert.ok(error instanceof CleanupError, `a close during the quiesce: the owner reported a failure (${error?.message ?? "it passed"})`);
  assert.ok(error.closedAt !== undefined, "a close during the quiesce: the copy closed");
  assert.deepEqual(control.signals.filter((s) => s.at >= error.closedAt).map((s) => s.signal), [], "a close during the quiesce: nothing was sent to the group after the close");
  assert.deepEqual(control.kills, [], "a close during the quiesce: the owner sent no SIGKILL to a group it could not confirm");
  assert.equal(error.cleaned.swept, false, "a close during the quiesce: nothing was swept");
  assert.deepEqual(error.cleaned.sleepers.filter(groupAlive), [], `a close during the quiesce: the copy's sleeper was adopted and ended (${error.cleaned.sleepers.map(groupMembersSeen).join(" | ")})`);
  takeOwnFailures(error, "a close during the quiesce");
  process.stdout.write("CONTROL a copy whose leader exited during its quiesce, its group then unreadable: nothing sent after the close, nothing swept\n");
}
/** A copy that never reports its close (the event is dropped): its owner must still finish, report it, sweep nothing, and settle its watch. */
async function neverClosedControl() {
  const started = Date.now();
  const error = await ownedHarness({ LINKCHURN_MUT_INTERRUPT: "hold" }, { killOnLine: /^HELD$/m, ignoreClose: true }).then(() => undefined, (e) => e);
  assert.ok(error instanceof CleanupError, `a copy that never closes: the owner reported a failure (${error?.message ?? "it passed"})`);
  assert.match(error.failures[0], /^the copy did not exit within 10 s of SIGKILL/, "a copy that never closes: the owner named the missing exit");
  assert.ok(error.cleaned.failures.some((f) => f.includes("never reported its close")), "a copy that never closes: its end is reported as uncertain");
  assert.equal(error.cleaned.swept, false, "a copy that never closes: nothing was swept");
  assert.deepEqual(error.cleaned.sleepers.filter(groupAlive), [], `a copy that never closes: its sleeper was adopted and ended (${error.cleaned.sleepers.map(groupMembersSeen).join(" | ")})`);
  const polls = error.watchPolls();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(error.watchPolls(), polls, "a copy that never closes: the close watch settled");
  process.stdout.write(`CONTROL a copy that never reported its close: its owner finished in ${Math.round((Date.now() - started) / 1000)} s, swept nothing, and its watch settled\n`);
}

/**
 * A copy killed with a committed fixture, its group unreadable after the leader's exit: the owner must not drop the
 * fixture (a CREATE may still be running), and its failure must name the exact fixture names for an operator. The
 * control then acts as that operator and drops them by those names.
 */
async function heldFixtureUnknownControl() {
  const error = await ownedHarness({ LINKCHURN_MUT_INTERRUPT: "fixture1", LINKCHURN_MUT_FIXTURE_HOLD: "1" }, { killOnLine: /^FIXTURE HELD$/m, inventoryUnknownAfterClose: true }).then(() => undefined, (e) => e);
  assert.ok(error instanceof CleanupError, `an unreadable fixture copy: the owner reported a failure (${error?.message ?? "it passed"})`);
  const names = [...error.stdout.matchAll(/^FIXTURE (lchn_[a-z0-9_]+)$/gm)].map((m) => m[1]);
  assert.equal(names.length, 1, "an unreadable fixture copy: the copy announced its one fixture");
  const handoff = error.cleaned.failures.find((f) => f.startsWith("fixtures of the copy left untouched"));
  assert.ok(handoff?.endsWith(`: ${names.join(", ")}`), `an unreadable fixture copy: the failure names the exact fixtures (${handoff})`);
  assert.equal(error.cleaned.swept, false, "an unreadable fixture copy: nothing was swept");
  const there = await withClient("the operator's fixture check", async (client) => (await client.query("SELECT datname FROM pg_database WHERE datname = ANY($1::text[])", [names])).rows.map((r) => r.datname));
  assert.deepEqual(there, names, "an unreadable fixture copy: the owner left the fixture untouched");
  await withClient("the operator's fixture drop", async (client) => { for (const name of names) await client.query(`DROP DATABASE IF EXISTS ${client.escapeIdentifier(name)} WITH (FORCE)`); });
  takeOwnFailures(error, "an unreadable fixture copy");
  process.stdout.write("CONTROL a fixture copy whose group cannot be read after its kill: nothing dropped, the exact fixture names handed to the operator\n");
}

/**
 * Exit-before-close controls: a suite child starts a detached grandchild that shares its stdout and stderr, then ends,
 * so Node reports its `exit` long before its `close`. The child is retired at the exit: from then on nothing may signal
 * its pid. Two ways in:
 * - the timer: the child exits at 100 ms, before its 400 ms timeout, while the grandchild holds the pipes for 2.5 s;
 * - an in-flight quiesce: a 500 ms timeout starts it (probes 1.5 s late), the child is killed from outside at 800 ms
 *   while a probe is pending, and the grandchild holds the pipes for 12 s.
 * In both, no quiesce signal and no final SIGKILL may follow the exit, and the close, when it comes, collects the output.
 */
async function exitBeforeCloseControl() {
  checkpoint();
  const args = (holdMs, exitMs) => ["-e", `const { spawn } = require("node:child_process"); const g = spawn(process.execPath, ["-e", "setTimeout(() => {}, ${holdMs})"], { detached: true, stdio: ["ignore", "inherit", "inherit"] }); g.unref(); process.stdout.write("GRANDCHILD " + g.pid + "\\n"); setTimeout(() => process.exit(0), ${exitMs});`];
  const newRun = () => `r${randomBytes(5).toString("hex")}`;
  {
    const control = { signals: [], kills: [] };
    pending.quiesceControl = control;
    let exitAt, result;
    try { result = await track(suiteChild(newRun(), args(2_500, 100), process.env, 400, false, (at) => { exitAt = at; })); }
    finally { pending.quiesceControl = undefined; }
    assert.ok(exitAt !== undefined, "exit before close, timer: the child's exit was seen");
    assert.ok(result.closedAt - exitAt > 1_000, "exit before close, timer: the close came well after the exit");
    assert.match(result.stdout, /^GRANDCHILD \d+$/m, "exit before close, timer: the close still collected the output");
    assert.deepEqual([result.error, result.status, result.unclosed], [undefined, 0, false], "exit before close, timer: the timeout never fired after the exit");
    assert.deepEqual([control.signals, control.kills], [[], []], "exit before close, timer: nothing was sent to the child's pid");
  }
  {
    const control = { deadlineMs: 10_000, probeDelayMs: 1_500, signals: [], kills: [] };
    pending.quiesceControl = control;
    let exitAt, result, outside;
    try {
      const running = track(suiteChild(newRun(), args(12_000, 60_000), process.env, 500, false, (at) => { exitAt = at; }));
      // The child is still unreaped (stopped by the quiesce), so its pid is still its own.
      outside = setTimeout(() => { for (const pid of pending.children.keys()) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } } }, 800);
      result = await running;
    } finally { clearTimeout(outside); pending.quiesceControl = undefined; }
    assert.ok(exitAt !== undefined, "exit before close, in-flight quiesce: the child's exit was seen");
    assert.ok(control.signals.some((x) => x.signal === "SIGSTOP"), "exit before close, in-flight quiesce: the quiesce had started");
    assert.ok(control.killedAt !== undefined && control.killedAt - exitAt < 500, "exit before close, in-flight quiesce: the quiesce ended at the exit");
    assert.deepEqual(control.signals.filter((x) => x.at >= exitAt), [], "exit before close, in-flight quiesce: the quiesce sent nothing after the exit");
    assert.deepEqual(control.kills, [], "exit before close, in-flight quiesce: no final SIGKILL went to the released pid");
    assert.deepEqual([result.signal, result.unclosed], ["SIGKILL", false], "exit before close, in-flight quiesce: the outside kill ended the child, and the close still came");
    assert.ok(result.closedAt - exitAt > 5_000, "exit before close, in-flight quiesce: the close came long after the exit");
    assert.match(result.stdout, /^GRANDCHILD \d+$/m, "exit before close, in-flight quiesce: the close still collected the output");
  }
  process.stdout.write("CONTROL a suite child that exits long before its pipes close: retired at the exit, so neither its timer nor an in-flight quiesce signalled its pid afterwards\n");
}

/**
 * The stop race: a copy records an expected control failure, signals itself, and takes the failure off the record while
 * its stop handler's database check is held (2 s). The stop must report that failure and exit 1, never "verified".
 */
async function stopRaceControl() {
  const child = await ownedHarness({ LINKCHURN_MUT_INTERRUPT: "takeown", LINKCHURN_MUT_STOP_CHECK_DELAY_MS: "2000" });
  assert.deepEqual([child.timedOut, child.signal, child.status], [false, null, 1], `the stop race: the stop failed (exit 1)\n${child.stdout}${child.stderr}`);
  assert.doesNotMatch(child.stdout, /^CLEANUP verified/m, "the stop race: the stop did not report a verified cleanup");
  assert.match(child.stdout, /^CLEANUP FAILED after SIGTERM: control: an expected failure, taken off mid-stop$/m, "the stop race: the stop kept the entry it saw");
  process.stdout.write("CONTROL a control's expected failure taken off while a stop is under way: the stop kept it and failed, never verified\n");
}
/**
 * Takes a control's own expected failures off the stop handler's record, requiring each to be there. Never while a stop
 * is under way: its verdict may still be pending (its database check), and an entry taken off then would let it report
 * a verified cleanup; a stop keeps every entry it saw.
 */
function takeOwnFailures(error, label) {
  if (pending.stopping) return;
  for (const entry of error.failures) {
    const at = pending.failures.indexOf(entry);
    assert.ok(at >= 0, `${label}: its expected failure reached the stop handler's record (${entry})`);
    pending.failures.splice(at, 1);
  }
}

async function main() {
if (INTERRUPT) {
  assert.ok(["write", "child", "ack", "none", "full", "fixture1", "fixture2", "selfcheck", "hold", "takeown", "holdgroup"].includes(INTERRUPT), `LINKCHURN_MUT_INTERRUPT must be write, child, ack, none, full, fixture1, fixture2, selfcheck, hold, takeown or holdgroup, not ${INTERRUPT}`);
  // `selfcheck` runs only the quiesce self-checks, and signals while one holds its sleeper.
  if (INTERRUPT === "selfcheck") { await quiesceSelfChecks(); throw new Error("the run was not interrupted at selfcheck"); }
  // `hold` starts one self-check sleeper, says so, and holds until its owner kills it.
  // `takeown` records an expected control failure through track, signals itself, and then (with the stop's database
  // check held) takes that failure off the record as a control would: the stop must still report it.
  if (INTERRUPT === "takeown") {
    const expected = new CleanupError(["control: an expected failure, taken off mid-stop"]);
    await track(Promise.reject(expected)).catch(() => undefined);
    process.kill(process.pid, "SIGTERM");
    await new Promise((r) => setTimeout(r, 200));
    takeOwnFailures(expected, "the stop race");
    await new Promise(() => undefined);
  }
  // `holdgroup` holds with a second member in its own group (it carries the owner token, as everything the copy starts does).
  if (INTERRUPT === "holdgroup") { spawn(process.execPath, ["-e", "setInterval(() => undefined, 1000)"], { stdio: "ignore" }); process.stdout.write("HELD\n"); await new Promise(() => undefined); }
  if (INTERRUPT === "hold") { spawnSleeper(); process.stdout.write("HELD\n"); await new Promise(() => undefined); }
  // `fixture1` and `fixture2` run only the ownership control, and signal with a fixture CREATE sent but not yet answered,
  // in its first or its second CREATE loop.
  if (INTERRUPT === "fixture1" || INTERRUPT === "fixture2") { await exactNameControl(); throw new Error(`the run was not interrupted at ${INTERRUPT}`); }
  const [, , pattern, file, edits] = mutations[0];
  // `full` runs the first mutant against the whole suite, ten times over, for the stalled-probe control's deadline: this
  // suite takes a few seconds, so one pass could end before an 8 s deadline on a fast host; ten cannot.
  await mutate(file, edits, async () => {
    if (INTERRUPT !== "full") return run(pattern);
    for (let i = 0; i < 10; i++) await run();
  });
  throw new Error(`the run was not interrupted at ${INTERRUPT}`);
}
const baseline = await run();
assert.deepEqual([baseline.error, baseline.signal, baseline.status], [undefined, null, 0], `the unmutated suite passes\n${baseline.stdout}${baseline.stderr}`);
assert.match(baseline.stdout, /^# pass 24$/m);
// Each journey must pass on its own, unmutated, exactly as the mutants run it (filtered by name).
for (const pattern of [...new Set(mutations.map(([, , p]) => p))]) {
  const alone = await run(pattern);
  assert.deepEqual([alone.error, alone.signal, alone.status], [undefined, null, 0], `${pattern} passes alone, unmutated\n${alone.stdout}${alone.stderr}`);
  assert.match(alone.stdout, /^# pass 1$/m, `${pattern} runs alone as exactly one passing test`);
  assert.match(alone.stdout, /^# fail 0$/m, `${pattern} has no failure alone`);
  assert.match(alone.stdout, new RegExp(`^ok \\d+ - ${pattern}:`, "m"), `the passing test is ${pattern}`);
  process.stdout.write(`ALONE ${pattern} passes unmutated\n`);
}
// Harness check: a world that fails to set up (before its first run) fails the named journey with a plain error, not an
// assertion. That must not count as a kill.
const CONTROL = J("PROMOTE", "MIDRUN");
const control = await mutate(suiteUrl, [["const w = await personWorld(t);", 'throw new Error("control: setup fails");\n        const w = await personWorld(t);']], () => run(CONTROL));
assert.notEqual(control.status, 0, "the broken setup fails the run");
assert.match(control.stdout, /control: setup fails/, "the broken setup is what failed");
assert.notEqual(verdict(control, CONTROL, FIRST), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing setup is not counted: ${verdict(control, CONTROL, FIRST).split("\n")[0]}\n`);

// Interruption controls: a signal while the mutant is written, and while a suite child runs.
for (const point of ["write", "child", "ack"]) await interruptionControl(point);
// Timeout-path control: a copy killed with its suite mid-journey is cleaned up by its owner.
await timeoutControl();
// Observation-failure control: the owner's own watch throws while the copy's suite child is active.
await observationControl();
// Record-window control: a kill between a CREATE's commit and its record still ends with a clean sweep.
await recordWindowControl();
// The quiesce's deadline itself, on a real process group with a probe that answers late: it settles at the deadline
// and sends nothing after it.
await quiesceSelfChecks();
await sleeperStateControl();
await sleeperWatchdogControl();
// The same self-checks interrupted while a sleeper is held: the stop ends it, and it must be gone.
await selfCheckInterruptControl();
// A suite child whose quiesce fails before its kill: the run fails after its sweep, never passes.
await childQuiesceFailureControl();
// A suite child that closes while its quiesce is under way: no signal reaches its pid after the close.
await childClosedControl();
// A suite child that exits long before its pipes close: retired at the exit, by its timer and in an in-flight quiesce.
await exitBeforeCloseControl();
// Late-probe control: a quiesce past its deadline sends nothing once the reap starts.
await lateProbeControl();
// The same window for this harness's own suite child, killed by the run itself (its timeout path).
await runRecordWindowControl();
// Watch-failure control: the record-window watch fails at once (FAIL_WATCH) while the run itself completes normally, with
// no stop. The run must still fail, naming the watch, through its own cleanup and not only a stop's.
await watchFailureControl();
// Failed-spawn control: with the watch on, a suite child whose spawn fails (error and close, no exit) still settles its
// run at once; the watch ends at the close, and nothing is signalled.
await failedSpawnWatchControl();
// Late-watch control: a watch query that settles after its child ended records no timeout and kills nothing.
await lateWatchControl();
// Stalled-probe control: a probe that never answers cannot keep the owner from its cleanup.
await stalledProbeControl();
// Ownership control: a run's sweep drops only what its ledger records, and leaves an unrecorded database under its own prefix.
await exactNameControl();
// The ownership control's teardown waits out its fixtures' tagged backend before any drop.
await teardownDrainControl();
// The ownership control interrupted inside each CREATE loop: the copy must report its cleanup verified only once every
// fixture it announced is gone, with the in-flight CREATE settled first.
for (const point of ["fixture1", "fixture2"]) {
  const child = await ownedHarness({ LINKCHURN_MUT_INTERRUPT: point });
  assert.deepEqual([child.timedOut, child.signal, child.status], [false, null, 143], `interrupted at ${point}: exits 143\n${child.stdout}${child.stderr}`);
  assert.match(child.stdout, /^SIGNAL SIGTERM acknowledged: stopping$/m, `interrupted at ${point}: the handler acknowledged the signal`);
  assert.match(child.stdout, /^CLEANUP verified after SIGTERM: /m, `interrupted at ${point}: the cleanup was verified`);
  const names = [...child.stdout.matchAll(/^FIXTURE (lchn_[a-z0-9_]+)$/gm)].map((m) => m[1]);
  assert.equal(names.length, point === "fixture1" ? 1 : 6, `interrupted at ${point}: the copy announced the fixtures up to its interrupted CREATE\n${child.stdout}`);
  // The copy's own stop dropped every fixture: its owner, which now accounts for them too, found none left.
  assert.deepEqual(child.fixturesLeft, [], `interrupted at ${point}: the copy's owner found no fixture left by the copy`);
  // Give any CREATE the copy's stop did not settle time to commit, then check: nothing may appear after a verified cleanup.
  await new Promise((resolve) => setTimeout(resolve, 500));
  const left = await withClient("the fixture check", async (client) => (await client.query("SELECT datname FROM pg_database WHERE datname = ANY($1::text[])", [names])).rows.map((r) => r.datname));
  if (left.length) await withClient("the fixture cleanup", async (client) => { for (const name of left) await client.query(`DROP DATABASE IF EXISTS ${client.escapeIdentifier(name)} WITH (FORCE)`); });
  assert.deepEqual(left, [], `interrupted at ${point}: no fixture database is left`);
  process.stdout.write(`CONTROL interrupted during the ownership control's ${point === "fixture1" ? "first" : "second"} CREATE loop: the CREATE settled, every fixture dropped, exit 143\n`);
}
// A copy killed by its owner with a committed fixture and no teardown: the owner drops it by its announced name.
await heldFixtureControl();
// A copy whose leader closed while its group cannot be read: the owner reports it, sweeps nothing, and stops watching.
await unknownInventoryControl();
// The same with its group unreadable after the kill: the owner sweeps nothing and hands the fixture names to an operator.
await heldFixtureUnknownControl();
// A control's own expected failure taken off while a stop is under way: the stop still reports it.
await stopRaceControl();
// A copy that never reaches its owner's first stop: the readiness deadline kills it through its owner first.
await readinessDeadlineControl();
// A run its owner has not registered never starts.
await registrationControl();
// A first quiesce that paused nothing is followed by a fresh one before any kill.
await requiesceControl();
// A copy killed by its owner while it holds a self-check sleeper: the owner adopts the sleeper and ends it.
await heldSleeperControl();
// A copy whose leader exits while its quiesce is under way, its group then unreadable: nothing is sent to it after.
await closedDuringQuiesceControl();
// A copy that never reports its close: the owner still finishes, sweeps nothing, and its close watch settles.
await neverClosedControl();
// Bound controls: a stuck close and a URL timeout override.
await boundControls();
// Cleanup-failure control: the run's sweep fails during an interruption. The stop must be reported as failed (exit 1, a
// line naming the failed sweep), never as a clean interruption.
{
  const before = harnessFiles.map(sha);
  const child = await ownedHarness({ LINKCHURN_MUT_INTERRUPT: "child", LINKCHURN_MUT_FAIL_SWEEP: "1" });
  const started = /^CHILD (r[0-9a-f]{10}) starts$/m.exec(child.stdout)?.[1];
  assert.deepEqual([child.timedOut, child.signal, child.status], [false, null, 1], `a failed sweep: exits 1, not 143\n${child.stdout}${child.stderr}`);
  assert.match(child.stdout, /^SIGNAL SIGTERM acknowledged: stopping$/m, "a failed sweep: the signal is acknowledged");
  assert.doesNotMatch(child.stdout, /^CLEANUP verified/m, "a failed sweep: the cleanup is not reported as verified");
  assert.match(child.stdout, new RegExp(`^CLEANUP FAILED after SIGTERM: sweep of run ${started}: control: the sweep fails$`, "m"),
    "a failed sweep: the line names the run whose sweep failed");
  assert.deepEqual(child.mutatedAtEnd, [], "a failed sweep: the copy itself restored the built modules");
  assert.deepEqual(harnessFiles.map(sha), before, "a failed sweep: the built modules are byte-identical to before");
  process.stdout.write("CONTROL a sweep that fails during an interruption is reported as failed (exit 1), not as clean\n");
}

for (const [name, expected, pattern, file, edits] of mutations) {
  const result = await mutate(file, edits, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}: ${expected}\n`);
}
const restored = await run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 24$/m, "the restored suite runs every journey");
process.stdout.write(`${mutations.length}/${mutations.length} link churn mutations killed\n`);
}
let mainSettled = false;
// An event loop that drains while main() is still pending (an owner or a wait that can never settle) is a failure,
// never a silent exit 0.
process.on("beforeExit", () => {
  if (mainSettled || pending.stopping) return;
  process.stderr.write("HARNESS UNSETTLED: the event loop drained with the harness's work still pending\n");
  process.exitCode = 1;
});
main().then(() => { mainSettled = true; }, (error) => {
  mainSettled = true;
  // Once stopping, the handler owns the exit; any other failure is the harness's own.
  if (pending.stopping) return;
  console.error(error);
  process.exit(1);
});

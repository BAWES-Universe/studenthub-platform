import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { databaseExists, dropRunDatabase, ownedRun, runDatabaseName, runGroup } from "./helpers/owned-run-database.mjs";
import { assertDropSparesNeighbours } from "./helpers/owned-run-database-control.mjs";

// Synthetic acceptance evidence for release row A-08, the staff side of requests: the queue, a request's story and its
// recruiter assignment, and a recruiter's own requests, on the real gateway over PostgreSQL. Each mutation rewrites one
// built module in place, the named journey test must fail by its pinned assertion, and the module is restored before
// the next. This shows the journeys would notice each fault; it is not release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the staff requests acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
// The stores are reached through @studenthub/db (packages/db/dist); the pages and the access rules through the root build.
const requests = new URL("../dist/recruit/postgres-recruit-requests-store.js", import.meta.url);
const pipeline = new URL("../dist/recruit/postgres-recruit-pipeline-store.js", import.meta.url);
const rules = built("packages/recruit/src/requests.js");
const http = built("apps/gateway/src/recruit/requests-http.js");
const pipelineHttp = built("apps/gateway/src/recruit/pipeline-http.js");
const suite = fileURLToPath(built("packages/db/test/postgres-recruit-staff-requests-acceptance.test.js"));
const Q = "A08_ACCEPT_QUEUE", S = "A08_ACCEPT_STORY", D = "A08_ACCEPT_DENIED";
const mutations = [
  ["queue drafts", Q, requests, "WHERE r.status <> 'draft' AND", "WHERE true AND", "staff: every company's requests, newest first, drafts left out"],
  ["queue the oldest request first", Q, requests, "ORDER BY r.created_at DESC, r.id DESC LIMIT $4::int", "ORDER BY r.created_at ASC, r.id ASC LIMIT $4::int", "staff: every company's requests, newest first, drafts left out"],
  ["accept a filter given twice", Q, http, "if (!allowed.includes(key) || params.getAll(key).length !== 1)", "if (!allowed.includes(key))", "the queue refuses status=open&status=closed"],
  ["print a title's markup raw in the queue", Q, http, "${html(r.positionTitle)}</a></td><td>${html(r.organizationName)}</td><td>${html(storeText(r.storeName))}</td><td>${r.headcount}",
    "${r.positionTitle}</a></td><td>${html(r.organizationName)}</td><td>${html(storeText(r.storeName))}</td><td>${r.headcount}", "each row opens the request's story, its title escaped"],
  ["offer to assign a closed request", Q, pipeline, "canAssign && request.status !== \"closed\" && !request.imported", "canAssign && !request.imported", "they may assign it unless it is closed"],
  ["restart the assignment time on a reassignment", S, pipeline, "assigned_at = COALESCE(assigned_at, clock_timestamp())", "assigned_at = clock_timestamp()", "the first assignment time kept"],
  ["reassign a closed request", S, pipeline, "if (request.status === \"closed\" || request.imported)", "if (request.imported)", "a closed request cannot be reassigned"],
  ["assign someone who is not a recruiter", S, pipeline, "if (!this.options.recruiterEligible(await this.#grants(c, recruiterId, true)))", "if (false)", "only a recruiter or staff member can be assigned"],
  ["keep a closed request in the active tab", S, requests, "[\"open\", \"filling\"] : [\"filled\", \"closed\"]", "[\"open\", \"filling\", \"closed\"] : [\"filled\", \"closed\"]", "a closed request leaves the active tab"],
  ["count contacted people as suggested", S, requests, "count(c.id) FILTER (WHERE c.stage = 'suggested')::int AS suggested", "count(c.id) FILTER (WHERE c.stage = 'contacted')::int AS suggested",
    "the person suggested of the two needed"],
  ["tell a recruiter they see every request", S, requests, "seesAllRequests: this.options.staffDecision(grants)", "seesAllRequests: true", "the person suggested of the two needed"],
  ["let a recruiter read another recruiter's requests", D, requests, "if (!leadDecision(grants) && !(query.recruiterId === principalId && recruiterEligible(grants)))",
    "if (!leadDecision(grants) && !recruiterEligible(grants))", "second GET another recruiter's requests: not found"],
  ["show recruiters the queue", D, rules, "const STAFF_ROLES = [\"staff\", \"admin\"];", "const STAFF_ROLES = [\"staff\", \"admin\", \"recruiter\"];", "a recruiter GET the queue: not found"],
  ["let anyone assign", D, pipeline, "if (!this.options.assignDecision(await this.#grants(c, principalId, true)))", "if (false)", "owner assigns: not found"],
  ["accept a cross-site assignment", D, pipelineHttp, "if (req.headers.origin !== origin || req.headers[\"sec-fetch-site\"] === \"cross-site\")", "if (req.headers.origin !== origin)",
    "an assignment from a cross-site fetch with this origin: refused"],
];
const PREFIX = "recruit_acceptance_", LABEL = "a08";
const args = (pattern) => ["--test", "--test-reporter=tap", "--test-concurrency=1", ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite];
/**
 * One run of the suite, or of one named test. The harness names the run's database before it spawns, the runner gets a
 * process group of its own (killed and reaped on the timeout), and the database is dropped by that exact name in
 * finally: for the baseline, the controls, every mutant and the restored run.
 */
const run = (pattern, timeoutMs = 300_000) => ownedRun({ prefix: PREFIX, label: LABEL, args: args(pattern), timeoutMs });

/**
 * A mutant counts as killed only when the child ran and exited normally with status 1, exactly one test failed, and
 * that failure is the named test's own assertion: its TAP record says `failureType: 'testCodeFailure'` with an
 * assertion error carrying the mutant's pinned text. A setup or hook failure, a timeout, a signal, a spawn error or any
 * other failure is not a kill.
 */
function verdict(result, pattern, expected) {
  if (result.error) return `spawn error: ${result.error.message}`;
  if (result.signal !== null) return `killed by signal ${result.signal}`;
  if (result.status !== 1) return `exit status ${result.status}, not 1`;
  const lines = result.stdout.split("\n");
  const failed = lines.filter((line) => /^not ok \d+ - /.test(line));
  if (failed.length !== 1) return `${failed.length} failed tests, not exactly one`;
  if (!new RegExp(`^not ok \\d+ - ${pattern} `).test(failed[0])) return `the failure is not ${pattern}: ${failed[0]}`;
  if (!/^# fail 1$/m.test(result.stdout)) return "the run does not report exactly one failure";
  const start = lines.indexOf(failed[0]);
  const end = lines.indexOf("  ...", start);
  if (end < 0) return "no diagnostic block for the failure";
  const block = lines.slice(start + 1, end).join("\n");
  if (!/^  failureType: 'testCodeFailure'$/m.test(block)) return `failure type is not testCodeFailure:\n${block}`;
  if (!/^  code: 'ERR_ASSERTION'$/m.test(block) || !/^  name: 'AssertionError'$/m.test(block)) return `the failure is not an assertion:\n${block}`;
  if (expected && !block.includes(expected)) return `the failure is not the expected assertion "${expected}":\n${block}`;
  return "killed";
}
async function mutate(file, from, to, work) {
  const original = await readFile(file, "utf8");
  assert.equal(original.split(from).length - 1, 1, `mutation binds exactly once: ${from}`);
  try { await writeFile(file, original.replace(from, () => to)); return await work(); } finally { await writeFile(file, original); }
}

const baseline = await run();
assert.deepEqual([baseline.error, baseline.signal, baseline.status], [undefined, null, 0], `the unmutated suite passes\n${baseline.stdout}${baseline.stderr}`);
assert.match(baseline.stdout, /^# pass 3$/m);
// Harness check: a fixture that fails in setup (the suite's own empty-database check expects a grant that is not there,
// so before() fails its own assertion) fails the named test as a hook failure. That must not count as a kill.
const control = await mutate(suite, "[{ g: 0, r: 0 }]", "[{ g: 1, r: 0 }]", () => run(Q));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, Q), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, Q).split("\n")[0]}\n`);
// Harness check of the cleanup: a run whose fixture hangs once its database exists is killed at a short timeout. Its
// database must have been created by the run, must be gone after the exact drop, and no process of its group may be left.
const hung = await mutate(suite, "pool = db.pool;", "pool = db.pool; await new Promise(() => { setInterval(() => undefined, 1_000); });", async () => {
  const database = runDatabaseName(PREFIX, LABEL);
  let created = false, result;
  try {
    const running = runGroup(args(Q), { ...process.env, ACCEPTANCE_RUN_DATABASE: database }, 30_000);
    let ended = false; running.finally(() => { ended = true; }).catch(() => undefined);
    while (!ended && !created) { created = await databaseExists(database); if (!created) await new Promise((resolve) => setTimeout(resolve, 200)); }
    result = await running;
  } finally { await dropRunDatabase(database); }
  return { ...result, database, created };
});
assert.equal(hung.created, true, "the hanging run created its database");
assert.equal(hung.timedOut, true, "the hanging run is stopped at its timeout");
assert.notEqual(verdict(hung, Q), "killed", "a timeout is never counted as a kill");
assert.equal(await databaseExists(hung.database), false, "the hanging run's database is dropped");
process.stdout.write(`CONTROL a hanging run is stopped, reaped and its database dropped: ${verdict(hung, Q).split("\n")[0]}\n`);
await assertDropSparesNeighbours(PREFIX, LABEL);
process.stdout.write("CONTROL the exact drop spares a neighbouring database and idle sessions that named the target\n");

for (const [name, pattern, file, from, to, expected] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
}
const restored = await run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 3$/m, "the restored suite runs all three tests");
process.stdout.write(`${mutations.length}/${mutations.length} staff requests acceptance mutations killed\n`);

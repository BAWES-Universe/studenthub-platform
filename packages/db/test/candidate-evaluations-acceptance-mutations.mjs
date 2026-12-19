import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { databaseExists, dropRunDatabase, ownedRun, runDatabaseName, runGroup } from "./helpers/owned-run-database.mjs";
import { assertDropSparesNeighbours } from "./helpers/owned-run-database-control.mjs";

// Synthetic acceptance evidence for release row A-30, candidate evaluations: the question bank, writing and reading an
// evaluation and its PDF, and the reports list, on the real gateway over PostgreSQL. Each mutation rewrites one built
// module in place, the named journey test must fail by its pinned assertion, and the module is restored before the
// next. This shows the journeys would notice each fault; it is not release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the candidate evaluations acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
// The store is reached through @studenthub/db/reports (packages/db/dist); the pages, services and the staff rule through the root build.
const store = new URL("../dist/reports/postgres-evaluation-bank-store.js", import.meta.url);
const bank = built("packages/reports/src/candidate-evaluations.js");
const records = built("packages/reports/src/candidate-evaluation-records.js");
const http = built("apps/gateway/src/reports/candidate-evaluations-http.js");
const staffRule = built("apps/gateway/src/wiring/profile.js");
const suite = fileURLToPath(built("packages/db/test/postgres-candidate-evaluations-acceptance.test.js"));
const N = "EVAL_ACCEPT_NORMAL", S = "EVAL_ACCEPT_STALE", D = "EVAL_ACCEPT_DENIED";
const mutations = [
  ["give staff the admin's edit forms", N, bank, "questions: canManage ? questions : []", "questions", "staff get no edit forms"],
  ["keep a retired question in the bank", N, store, "WHERE q.retired_at IS NULL", "WHERE true", "a retired question leaves the bank"],
  ["round the average to a whole number", N, store, "round(avg(a.rating), 1)", "round(avg(a.rating), 0)", "the evaluation as written"],
  ["list a person's oldest evaluation first", N, store, "ORDER BY e.created_at DESC, e.id`, [personId]", "ORDER BY e.created_at ASC, e.id`, [personId]", "a person's evaluations, newest first"],
  ["ignore the writer filter on the reports list", N, store, "($1::text IS NULL OR e.staff_principal_id = $1)", "($1::text IS NULL OR true)", "reports filtered by staff=stf"],
  ["send a saved evaluation back to the bank", N, http, "location: `${EVALUATIONS}${result.id}`", "location: CANDIDATE_EVALUATIONS_PATH", "the redirect names the new evaluation"],
  ["let the PDF be cached", N, http, "\"cache-control\": \"no-store\", \"x-content-type-options\": \"nosniff\", \"referrer-policy\"", "\"x-content-type-options\": \"nosniff\", \"referrer-policy\"",
    "the PDF downloads, never cached"],
  ["overwrite a question from a stale form", S, store, "if (row.version === version)\n            return null;", "return null;", "an edit from a stale form is a conflict"],
  ["save answers to a question reworded under the form", S, store, " || live.some(q => given.get(q.id)?.version !== q.version)", "", "a question reworded under the open form: refused"],
  ["accept a rating of 11", S, records, "/^(?:[1-9]|10)$/", "/^(?:[1-9]|1[01])$/", "a rating of 11: refused"],
  ["accept a period that ends before it starts", S, records, " || input.endDate < input.startDate", "", "a period that ends before it starts: refused"],
  ["forget a question was retired", S, store, "if (row.retired)\n            return { refused: \"retired\" };", "", "a retired question cannot be retired again"],
  ["count StudentHub finance as staff", D, staffRule, "(grant.role === \"staff\" || grant.role === \"admin\")", "(grant.role === \"staff\" || grant.role === \"admin\" || grant.role === \"finance\")",
    "finance GET /candidate-evaluations application/json: the same not found"],
  ["let any staff member manage the bank", D, bank, "async mayManage(viewer) { return this.#authority.isAdmin(viewer); }", "async mayManage(viewer) { return this.#authority.isStaff(viewer); }",
    "staff POST to the bank: method not allowed"],
  ["ask a retired question on the form", N, store, "AND q.retired_at IS NULL ORDER BY q.created_at, q.id`, [department]", "ORDER BY q.created_at, q.id`, [department]", "the form leaves out a retired question"],
  ["accept a write from another origin", D, http, " || req.headers.origin !== origin ||", " ||", "an admin's bank write from another origin that says it is same-site: forbidden"],
  ["accept a cross-site fetch that names this origin", D, http, " || req.headers[\"sec-fetch-site\"] === \"cross-site\";", ";",
    "an admin's bank write from a cross-site fetch with this origin: forbidden"],
];
const PREFIX = "evaluations_acceptance_", LABEL = "evaluations";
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
const control = await mutate(suite, "[{ g: 0, q: 0, e: 0 }]", "[{ g: 1, q: 0, e: 0 }]", () => run(N));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, N), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, N).split("\n")[0]}\n`);
// Harness check of the cleanup: a run whose fixture hangs once its database exists is killed at a short timeout. Its
// database must have been created by the run, must be gone after the exact drop, and no process of its group may be left.
const hung = await mutate(suite, "pool = db.pool;", "pool = db.pool; await new Promise(() => { setInterval(() => undefined, 1_000); });", async () => {
  const database = runDatabaseName(PREFIX, LABEL);
  let created = false, result;
  try {
    const running = runGroup(args(N), { ...process.env, ACCEPTANCE_RUN_DATABASE: database }, 30_000);
    let ended = false; running.finally(() => { ended = true; }).catch(() => undefined);
    while (!ended && !created) { created = await databaseExists(database); if (!created) await new Promise((resolve) => setTimeout(resolve, 200)); }
    result = await running;
  } finally { await dropRunDatabase(database); }
  return { ...result, database, created };
});
assert.equal(hung.created, true, "the hanging run created its database");
assert.equal(hung.timedOut, true, "the hanging run is stopped at its timeout");
assert.notEqual(verdict(hung, N), "killed", "a timeout is never counted as a kill");
assert.equal(await databaseExists(hung.database), false, "the hanging run's database is dropped");
process.stdout.write(`CONTROL a hanging run is stopped, reaped and its database dropped: ${verdict(hung, N).split("\n")[0]}\n`);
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
process.stdout.write(`${mutations.length}/${mutations.length} candidate evaluations acceptance mutations killed\n`);

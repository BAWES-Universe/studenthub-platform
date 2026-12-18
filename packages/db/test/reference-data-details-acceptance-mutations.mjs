import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";

// Access lane A-07 synthetic acceptance: bank payment details and currency details set from the entry page through review
// and confirm, a stale review, and the refusals, on the real gateway over PostgreSQL. Each mutation rewrites one built
// module in place, the named acceptance test must fail by its own assertion with the pinned message (the assertion this
// mutant targets, not any other), and the module is restored before the next.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the reference data details acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const page = built("apps/gateway/src/reference-data-page.js");
// @studenthub/db resolves to the package's own build.
const store = new URL("../dist/postgres-catalogue-store.js", import.meta.url);
const suite = fileURLToPath(built("packages/db/test/postgres-reference-data-details-acceptance.test.js"));
const JOURNEYS = ["REFDET_ACCEPT_BANK", "REFDET_ACCEPT_CURRENCY", "REFDET_ACCEPT_STALE", "REFDET_ACCEPT_REFUSED", "REFDET_ACCEPT_PURPOSE"];
const mutations = [
  ["staff get the details form", "staff: no details form", "REFDET_ACCEPT_REFUSED", page,
    "!removed && !!writes && operator.role === \"admin\")", "!removed && !!writes)"],
  ["staff may preview details", "staff: preview refused", "REFDET_ACCEPT_REFUSED", page,
    "if (change.action === \"details\" && operator.role !== \"admin\")", "if (false)"],
  ["the confirm writes whatever is there", "stale: the second confirm is refused", "REFDET_ACCEPT_STALE", page,
    "const options = { expectedUpdatedAt: intent.seenDetails };", "const options = {};"],
  ["the store ignores the reviewed version", "stale over stored details: the fourth confirm is refused", "REFDET_ACCEPT_STALE", store,
    "date_trunc('milliseconds', catalogue_bank_payment_details.updated_at) = $9::timestamptz", "$9::timestamptz IS NOT NULL"],
  ["the review signs no version", "bank: the second review signs the version it showed", "REFDET_ACCEPT_BANK", page,
    "seenDetails: before?.updatedAt ?? null", "seenDetails: null"],
  ["a details confirm returns to the list", "bank: the confirm returns to the entry", "REFDET_ACCEPT_BANK", page,
    "change.action === \"change\" || change.action === \"details\" ?", "change.action === \"change\" ?"],
  ["decimal places stay text", "currency: the review opens", "REFDET_ACCEPT_CURRENCY", page,
    "Number(params.get(\"decimal_places\").trim())", "params.get(\"decimal_places\").trim()"],
  ["details are signed for the add, change and removal purpose", "purpose: a details review does not hold as an add, change or removal signature", "REFDET_ACCEPT_PURPOSE", page,
    'DETAILS_PURPOSE = "reference-data-details-v1"', 'DETAILS_PURPOSE = "reference-data-confirm-v1"'],
  ["an unknown action removes", "purpose: an unknown action is refused", "REFDET_ACCEPT_PURPOSE", page,
    'else if (intent.action === "remove")', "else if (true)"],
  ["the details write does not hold the bank", "race: the details write waited for the removal", "REFDET_ACCEPT_PURPOSE", store,
    "WHERE bank_id=$1))\n       FOR SHARE OF catalogue_items", "WHERE bank_id=$1))"],
];
/**
 * One child run of the suite. The suite file runs as the child itself, not under `--test`: a `--test` runner runs it in a
 * grandchild, which outlives a runner killed by the timeout and could still make a database after the drop below. Its
 * tests run one at a time, in order. The suite names its database `refdata_acceptance_refdet_<its pid>_<random>` and drops
 * it in its after hook, which a child killed by the timeout never runs; so whatever is left under this child's pid
 * afterwards is its own and is dropped here. Databases with any other name are never touched.
 */
async function run(pattern) {
  const result = spawnSync(process.execPath, ["--test-reporter=tap", ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite],
    { encoding: "utf8", timeout: 180_000, killSignal: "SIGKILL" });
  await dropRunDatabases(result.pid);
  return result;
}
async function dropRunDatabases(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return; // the child never started, so it made no database
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const { rows } = await client.query("SELECT datname FROM pg_database WHERE datname LIKE $1", [`refdata\\_acceptance\\_refdet\\_${pid}\\_%`]);
    for (const { datname } of rows) await client.query(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`);
  } finally { await client.end(); }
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
  if (!new RegExp(`^not ok \\d+ - ${pattern} `).test(failed[0])) return `the failure is not ${pattern}: ${failed[0]}`;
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
async function mutate(file, from, to, work) {
  const original = await readFile(file, "utf8");
  assert.equal(original.split(from).length - 1, 1, `mutation binds exactly once: ${from}`);
  try { await writeFile(file, original.replace(from, () => to)); return await work(); } finally { await writeFile(file, original); }
}

const baseline = await run();
assert.deepEqual([baseline.error, baseline.signal, baseline.status], [undefined, null, 0], `the unmutated suite passes\n${baseline.stdout}${baseline.stderr}`);
assert.match(baseline.stdout, /^# pass 5$/m);
// Each journey passes on its own, unmutated, so no mutant is counted as killed for state an earlier journey left behind.
for (const journey of JOURNEYS) {
  const alone = await run(journey);
  assert.deepEqual([alone.error, alone.signal, alone.status], [undefined, null, 0], `${journey} passes alone\n${alone.stdout}${alone.stderr}`);
  assert.match(alone.stdout, /^# pass 1$/m, `${journey} runs exactly one test alone`);
  process.stdout.write(`ALONE ${journey} passes on its own\n`);
}
// Harness check: a suite whose setup fails (before() throws) fails the named test as a hook failure. That must not
// count as a kill.
const control = await mutate(suite, 'await authz.upsertOrganization(createOrganization({ id: OPERATOR, name: "StudentHub" }));', 'throw new Error("control: setup fails");', () => run("REFDET_ACCEPT_BANK"));
assert.notEqual(control.status, 0, "the broken setup fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken setup is reported as a hook failure");
assert.notEqual(verdict(control, "REFDET_ACCEPT_BANK", "bank: the entry opens"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing setup is not counted: ${verdict(control, "REFDET_ACCEPT_BANK", "bank: the entry opens").split("\n")[0]}\n`);

for (const [name, expected, pattern, file, from, to] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}: ${expected}\n`);
}
const restored = await run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
process.stdout.write(`${mutations.length}/${mutations.length} reference data details acceptance mutations killed\n`);

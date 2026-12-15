import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Recruit import chain restart safety (postgres-import-recruit-chain-restart). Each mutation rewrites one built module
// in place (the import store or a read-only planner), the named journey must fail by its own assertion with the
// pinned message (the assertion this mutant targets, not any other), and the module is restored before the next.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the recruit chain restart mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const planner = (slice) => built(`tools/legacy-import/src/recruit-${slice}.js`);
// What @studenthub/db resolves to.
const store = new URL("../dist/recruit/import-store.js", import.meta.url);
const suiteUrl = built("packages/db/test/postgres-import-recruit-chain-restart.test.js");
const suite = fileURLToPath(suiteUrl);
const BETWEEN = "RECRUIT_RESTART_BETWEEN_SLICES", INSIDE = "RECRUIT_RESTART_INSIDE_BATCH", STORIES = "RECRUIT_RESTART_INSIDE_STORIES";
const RERUN = "the re-run finds the finished slices unchanged, writes the rest, and meets no conflict or refusal";
const unchangedIn = (table, key) => `"SELECT legacy_digest FROM ${table} WHERE ${key} = $1", [row.legacyUuid]);\n                if (held[0]) {\n                    if (held[0].legacy_digest === row.digest)`;
const INTERVIEW_VALUES = "VALUES($1::uuid, $2::uuid, $3::timestamptz, $4, $5, $6, $7::smallint, $8::timestamptz, $9::timestamptz)";
// [name, expected assertion message, journey, file, [[from, to] or (text) => text, ...]]
const mutations = [
  ["a re-run takes a finished request as a conflict", "the re-run plans every slice whole", BETWEEN, store,
    [[unchangedIn("recruit_requests", "legacy_request_uuid"), unchangedIn("recruit_requests", "legacy_request_uuid").replace("if (held[0].legacy_digest === row.digest)", "if (false)")]]],
  ["a re-run takes a finished application as a conflict", "the re-run plans every slice whole", INSIDE, store,
    [[unchangedIn("recruit_request_applications", "legacy_application_uuid"), unchangedIn("recruit_request_applications", "legacy_application_uuid").replace("if (held[0].legacy_digest === row.digest)", "if (false)")]]],
  // With stories in the chain, a suggestion conflict leaves its stories without an accepted card, so the re-run's plan is
  // the first assertion this mutant breaks.
  ["a suggestion's digest changes from run to run", "the re-run plans every slice whole", INSIDE, planner("suggestions"),
    [["planned.push({ ...body, digest: digestOf(body) });", "planned.push({ ...body, digest: digestOf({ ...body, at: process.hrtime.bigint().toString() }) });"]]],
  ["an imported request takes its creation time from the clock", "public.recruit_requests already matches the twin after the stop", BETWEEN, store,
    [["coalesce($18::timestamptz, clock_timestamp()), coalesce($19::timestamptz, $18::timestamptz, clock_timestamp()))", "clock_timestamp(), coalesce($19::timestamptz, $18::timestamptz, clock_timestamp()))"]]],
  ["a failed interview batch keeps the rows before the failure", "the failed batch left no interview, and every slice before it is whole", INSIDE, store,
    [(text) => {
      const at = text.indexOf(INTERVIEW_VALUES);
      const end = text.indexOf("throw e;", at);
      assert.ok(at >= 0 && end > at, "mutation binds: the interview batch");
      return `${text.slice(0, end)}{ await client.query("COMMIT"); throw e; }${text.slice(end + "throw e;".length)}`;
    }]],
  ["an imported job takes its creation time from the clock", "after the re-run every slice reconciles clean", INSIDE, store,
    [["$17, $18, $19::smallint, $20::timestamptz, COALESCE($21::timestamptz, $20::timestamptz))", "$17, $18, $19::smallint, clock_timestamp(), COALESCE($21::timestamptz, $20::timestamptz))"]]],
  ["a repeated history row counts as inserted", "a third run writes nothing", BETWEEN, store,
    [["const { rows: held } = await client.query(`SELECT legacy_digest FROM ${table} WHERE ${key} = $1`, [row.legacyUuid]);\n                if (held[0]) {\n                    if (held[0].legacy_digest === row.digest)\n                        unchanged++;",
      "const { rows: held } = await client.query(`SELECT legacy_digest FROM ${table} WHERE ${key} = $1`, [row.legacyUuid]);\n                if (held[0]) {\n                    if (held[0].legacy_digest === row.digest)\n                        inserted++;"]]],
  ["a checklist receipt names a step", "a receipt carries a ref, a name or a text", INSIDE, planner("checklist"),
    [["const counts = { planned: plan.steps.length, unaccounted: plan.unaccounted };", "const counts = { planned: plan.steps.length, unaccounted: plan.unaccounted, first: plan.steps[0]?.legacyUuid };"]]],
  // Stories (S1).
  ["a failed story batch keeps the rows before the failure", "the failed story batch left no story, and every slice before it is whole", STORIES, store,
    [(text) => {
      const at = text.indexOf("async #importBatch(");
      const from = 'await client.query("ROLLBACK").catch(() => undefined);';
      const end = text.indexOf(from, at);
      assert.ok(at >= 0 && end > at, "mutation binds: the shared batch writer's rollback");
      return `${text.slice(0, end)}await client.query("COMMIT").catch(() => undefined);${text.slice(end + from.length)}`;
    }]],
  ["a story's digest changes from run to run", RERUN, INSIDE, planner("stories"),
    [["digestOf({ revision: RECRUIT_STORY_REVISION, ...base })", "digestOf({ revision: RECRUIT_STORY_REVISION, ...base, at: process.hrtime.bigint().toString() })"]]],
  ["a story receipt names a story", "a receipt carries a ref, a name or a text", INSIDE, planner("stories"),
    [["byLegacyStatus[String(s.legacyStatus)] = (byLegacyStatus[String(s.legacyStatus)] ?? 0) + 1;", "byLegacyStatus[s.legacyUuid] = (byLegacyStatus[s.legacyUuid] ?? 0) + 1;"]]],
];
const run = (pattern) => spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1",
  ...(pattern ? [`--test-name-pattern=^${pattern}:`] : []), suite], { encoding: "utf8", timeout: 300_000 });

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
async function mutate(file, edits, work) {
  const original = await readFile(file, "utf8");
  let changed = original;
  for (const edit of edits) {
    if (typeof edit === "function") { changed = edit(changed); continue; }
    const [from, to] = edit;
    assert.equal(changed.split(from).length - 1, 1, `mutation binds exactly once: ${from}`);
    changed = changed.replace(from, () => to);
  }
  try { await writeFile(file, changed); return await work(); } finally { await writeFile(file, original); }
}

const baseline = run();
assert.deepEqual([baseline.error, baseline.signal, baseline.status], [undefined, null, 0], `the unmutated suite passes\n${baseline.stdout}${baseline.stderr}`);
assert.match(baseline.stdout, /^# pass 3$/m);
// Each journey must pass on its own, unmutated, exactly as the mutants run it (filtered by name). Otherwise a journey
// that depends on another test's leftovers would fail by itself and every mutant scored against it would count as a
// kill for the wrong reason.
for (const pattern of [...new Set(mutations.map(([, , p]) => p))]) {
  const alone = run(pattern);
  assert.deepEqual([alone.error, alone.signal, alone.status], [undefined, null, 0], `${pattern} passes alone, unmutated\n${alone.stdout}${alone.stderr}`);
  assert.match(alone.stdout, /^# pass 1$/m, `${pattern} runs alone as exactly one passing test`);
  assert.match(alone.stdout, /^# fail 0$/m, `${pattern} has no failure alone`);
  assert.match(alone.stdout, new RegExp(`^ok \\d+ - ${pattern}:`, "m"), `the passing test is ${pattern}`);
  process.stdout.write(`ALONE ${pattern} passes unmutated\n`);
}
// Harness check: a seed that fails (the operator org cannot be made) fails the named journey with a plain error, not an
// assertion. That must not count as a kill.
const control = await mutate(suiteUrl, [['await authz.upsertOrganization(createOrganization({ id: OPS, name: "Operator" }));', 'throw new Error("control: setup fails");']],
  () => run(BETWEEN));
assert.notEqual(control.status, 0, "the broken setup fails the run");
assert.match(control.stdout, /control: setup fails/, "the broken setup is what failed");
assert.notEqual(verdict(control, BETWEEN, RERUN), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing setup is not counted: ${verdict(control, BETWEEN, RERUN).split("\n")[0]}\n`);

for (const [name, expected, pattern, file, edits] of mutations) {
  const result = await mutate(file, edits, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}: ${expected}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 3$/m, "the restored suite runs all three journeys");
process.stdout.write(`${mutations.length}/${mutations.length} recruit chain restart mutations killed\n`);

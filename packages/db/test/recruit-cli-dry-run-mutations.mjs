import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Recruit import through the operator CLI (`m4 recruit`, postgres-import-recruit-cli-dry-run). Each mutation rewrites
// one built module in place (the CLI or the recruit chain runner), the named journey must fail by its own assertion
// with the pinned message (the assertion this mutant targets, not any other), and the module is restored before the
// next. The planners and the store have their own mutants (recruit-chain-dry-run-mutations); these target the wiring.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the recruit CLI dry run mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const cli = built("tools/legacy-import/src/m4-cli.js");
const runner = built("tools/legacy-import/src/recruit-run.js");
const suiteUrl = built("packages/db/test/postgres-import-recruit-cli-dry-run.test.js");
const suite = fileURLToPath(suiteUrl);
const FIRST = "RECRUIT_CLI_FIRST", REPLAY = "RECRUIT_CLI_REPLAY", HELD = "RECRUIT_CLI_HELD", REFUSED = "RECRUIT_CLI_REFUSED";
const DOWN = "every R1 child is held by its planner, down the chain";
// [name, expected assertion message, journey, file, [[from, to], ...]]
const mutations = [
  // Lookups: each through its own map, and staff only by the M-5 rule for this operator.
  ["the person map is asked for no one", "every lookup resolves through its map", FIRST, cli,
    [["client.query(APPLICATION_PERSON_MAP_SQL_FOR_SHARE, [[...ids]])", "client.query(APPLICATION_PERSON_MAP_SQL_FOR_SHARE, [[]])"]]],
  ["people resolve through the old person map, which no import writes", "every lookup resolves through its map", FIRST, built("tools/legacy-import/src/recruit-applications.js"),
    [["SELECT legacy_candidate_id AS legacy_id, principal_id FROM legacy_account_links\n  WHERE legacy_candidate_id = ANY($1::text[]) ORDER BY legacy_candidate_id",
      "SELECT legacy_id, platform_id AS principal_id FROM legacy_id_maps\n  WHERE legacy_table = 'candidate' AND entity = 'person' AND legacy_id = ANY($1::text[]) ORDER BY legacy_id"]]],
  ["people resolve through M-1's snapshot map (a legacy id, not a principal)", "the run completes", FIRST, built("tools/legacy-import/src/recruit-applications.js"),
    [["SELECT legacy_candidate_id AS legacy_id, principal_id FROM legacy_account_links\n  WHERE legacy_candidate_id = ANY($1::text[]) ORDER BY legacy_candidate_id",
      "SELECT legacy_id, platform_id AS principal_id FROM legacy_id_maps\n  WHERE legacy_table = 'candidate' AND entity = 'person_snapshot' AND legacy_id = ANY($1::text[]) ORDER BY legacy_id"]]],
  ["staff resolve against another organization", "every lookup resolves through its map", FIRST, cli,
    [["staff = await resolveStaff(staffRows, target.staffMatcher(), operator);", "staff = await resolveStaff(staffRows, target.staffMatcher(), `${operator}-other`);"]]],
  ["stories lose the resolved recruiter", "every slice planned whole, written whole and reconciled clean", FIRST, runner,
    [["requestMap, lookups.staff);", "requestMap, { principals: new Map() });"]]],
  // Replay: a row the store kept unchanged is still an accepted parent.
  ["unchanged rows are not taken as accepted parents", "the replay completes", REPLAY, runner,
    [["return planned.filter((p) => !out.has(p.legacyUuid));", "return planned.filter((p) => !out.has(p.legacyUuid) && w.inserted > 0);"]]],
  // A held parent holds its children.
  ["a conflict is taken as an accepted parent", DOWN, HELD, runner,
    [["const out = new Set([...w.conflicts, ...w.refused].map((x) => x.legacyUuid));", "const out = new Set([...w.refused].map((x) => x.legacyUuid));"]]],
  ["suggestions get the planned requests, not the accepted ones", DOWN, HELD, runner,
    [["suggestionParents(okRequests, accepted(fulltimers.fulltimers, fulltimersW))", "suggestionParents(requests.requests, accepted(fulltimers.fulltimers, fulltimersW))"]]],
  ["story reconciliation is not told which stories were held", "reported first-run children are kept and held: stories", HELD, runner,
    [["store.reconcileStories(stories.stories, storyHeldUuids(stories))", "store.reconcileStories(stories.stories, [])"]]],
  ["a run with a conflict counts as complete", "a changed request makes the run incomplete", HELD, runner,
    [["const complete = RECRUIT_SLICES.every(", "const complete = true || RECRUIT_SLICES.every("]]],
  ["the receipt names a held request", "a receipt carries a ref, a name or a text", HELD, cli,
    [["unaccounted: outcome.unaccounted, evaluationsHeld", "unaccounted: { ...outcome.unaccounted, ...Object.fromEntries(outcome.refs.requests.conflicts.map((r) => [r, 1])) }, evaluationsHeld"]]],
  // Refusals before any write.
  ["recruit does not check the target it names", "a run naming another target is refused", REFUSED, cli,
    [["if (marker?.environment !== \"staging\" || marker.targetId !== targetId)\n        return refuse(\"target\");\n    if (!await target.hasOperator(operator))\n        return refuse(\"operator\");\n    if (!await target.recruitReady())",
      "if (marker?.environment !== \"staging\")\n        return refuse(\"target\");\n    if (!await target.hasOperator(operator))\n        return refuse(\"operator\");\n    if (!await target.recruitReady())"]]],
  ["a torn staff read is taken whole", "tornStaff: a read whose row count differs from its count is refused", REFUSED, runner,
    [["if (rows.length !== before || after !== before)", "if (after !== before)"]]],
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
  for (const [from, to] of edits) {
    assert.equal(changed.split(from).length - 1, 1, `mutation binds exactly once: ${from}`);
    changed = changed.replace(from, () => to);
  }
  try { await writeFile(file, changed); return await work(); } finally { await writeFile(file, original); }
}

const baseline = run();
assert.deepEqual([baseline.error, baseline.signal, baseline.status], [undefined, null, 0], `the unmutated suite passes\n${baseline.stdout}${baseline.stderr}`);
assert.match(baseline.stdout, /^# pass 4$/m);
// Each journey must pass on its own, unmutated, exactly as the mutants run it (filtered by name).
for (const pattern of [...new Set(mutations.map(([, , p]) => p))]) {
  const alone = run(pattern);
  assert.deepEqual([alone.error, alone.signal, alone.status], [undefined, null, 0], `${pattern} passes alone, unmutated\n${alone.stdout}${alone.stderr}`);
  assert.match(alone.stdout, /^# pass 1$/m, `${pattern} runs alone as exactly one passing test`);
  assert.match(alone.stdout, /^# fail 0$/m, `${pattern} has no failure alone`);
  assert.match(alone.stdout, new RegExp(`^ok \\d+ - ${pattern}:`, "m"), `the passing test is ${pattern}`);
  process.stdout.write(`ALONE ${pattern} passes unmutated\n`);
}
// Harness check: a world that fails to set up (the operator org cannot be made) fails the named journey with a plain
// error, not an assertion. That must not count as a kill.
const control = await mutate(suiteUrl, [["await pool.query(\"INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, 'Operator', NULL)\", [operator]);", 'throw new Error("control: setup fails");']],
  () => run(FIRST));
assert.notEqual(control.status, 0, "the broken setup fails the run");
assert.match(control.stdout, /control: setup fails/, "the broken setup is what failed");
assert.notEqual(verdict(control, FIRST, "every lookup resolves"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing setup is not counted: ${verdict(control, FIRST, "every lookup resolves").split("\n")[0]}\n`);

for (const [name, expected, pattern, file, edits] of mutations) {
  const result = await mutate(file, edits, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}: ${expected}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 4$/m, "the restored suite runs every journey");
process.stdout.write(`${mutations.length}/${mutations.length} recruit CLI dry run mutations killed\n`);

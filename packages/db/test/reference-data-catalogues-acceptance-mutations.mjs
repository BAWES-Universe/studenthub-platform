import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// A-07 reference data for the ten catalogues other than tag (postgres-reference-data-catalogues-acceptance), on the real
// gateway over PostgreSQL. Each mutation rewrites one built module in place, the named acceptance test must fail by its
// own assertion with the pinned message (the assertion this mutant targets, not any other), and the module is restored
// before the next. The suite makes and drops a database of its own on every run, and each journey has writers of its own.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the A-07 catalogues acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const page = built("apps/gateway/src/reference-data-page.js");
// What @studenthub/db resolves to.
const store = new URL("../dist/postgres-catalogue-store.js", import.meta.url);
const suiteUrl = built("packages/db/test/postgres-reference-data-catalogues-acceptance.test.js");
const suite = fileURLToPath(suiteUrl);
// [name, expected assertion message, journey, file, [[from, to], ...]]. Each SQL mutant keeps every bind parameter in use.
const mutations = [
  ["the index leaves out a catalogue", "the index links area", "REFCAT_ACCEPT_EACH_CATALOGUE", page,
    [["const links = CATALOGUE_TYPES.map(", 'const links = CATALOGUE_TYPES.filter((c) => c !== "area").map(']]],
  ["one catalogue is named as another", "the index links university", "REFCAT_ACCEPT_EACH_CATALOGUE", page,
    [['university: "Universities"', 'university: "Majors"']]],
  ["an add review names the wrong catalogue", "country: the review names the catalogue", "REFCAT_ACCEPT_EACH_CATALOGUE", page,
    [["<p>Add this entry to ${LABELS[type]}.</p>", "<p>Add this entry to ${LABELS.tag}.</p>"]]],
  ["an entry is stored in the wrong catalogue", "country: the stored entry", "REFCAT_ACCEPT_EACH_CATALOGUE", store,
    [["[input.id, input.type, input.name, catalogueSortKey(input.name), input.code ?? null, input.actorRef, input.createdAt]", "[input.id, input.type === \"country\" ? \"tag\" : input.type, input.name, catalogueSortKey(input.name), input.code ?? null, input.actorRef, input.createdAt]"]]],
  ["a duplicate refusal names the wrong catalogue", "country: names the catalogue in the refusal", "REFCAT_ACCEPT_EACH_CATALOGUE", page,
    [["<p>${LABELS[type]} already has an entry with that name.</p>", "<p>${LABELS.tag} already has an entry with that name.</p>"]]],
  ["a change review names the wrong catalogue", "country: the change review", "REFCAT_ACCEPT_EACH_CATALOGUE", page,
    [["<p>Change this entry in ${LABELS[type]}.</p>", "<p>Change this entry in ${LABELS.tag}.</p>"]]],
  ["a change keeps the last writer", "country: the same entry, renamed by the second writer, still created by the first", "REFCAT_ACCEPT_EACH_CATALOGUE", store,
    [["SET name=$3, normalized_name=$4, code=$5, updated_by_ref=$6,", "SET name=$3, normalized_name=$4, code=$5, updated_by_ref=CASE WHEN $6::text IS NULL THEN $6 ELSE updated_by_ref END,"]]],
  ["a removal records no removal time", "country: the removal confirm", "REFCAT_ACCEPT_EACH_CATALOGUE", store,
    [["SET status='deleted', deleted_at=$4,", "SET status='deleted', deleted_at=NULL,"]]],
  ["the list shows removed entries", "country: the list no longer shows it", "REFCAT_ACCEPT_EACH_CATALOGUE", store,
    [["WHERE catalogue_type = $1 AND status = 'active'\n         AND ($2::text IS NULL", "WHERE catalogue_type = $1\n         AND ($2::text IS NULL"]]],
  ["an entry is found under any catalogue", "country entry under currency: not found", "REFCAT_ACCEPT_APART", store,
    [["FROM catalogue_items WHERE catalogue_type = $1 AND id = $2`", "FROM catalogue_items WHERE ($1::text IS NULL OR true) AND id = $2`"]]],
  ["a review for one catalogue is taken at another", "a country review confirmed at currency", "REFCAT_ACCEPT_APART", page,
    [["&& intent.type === type &&", "&&"]]],
  ["a company's admin opens these catalogues", "country list, coadmin: the unknown-path 404", "REFCAT_ACCEPT_DENIED", page,
    [['(context.role === "staff" || context.role === "admin") && DEFAULT_OPERATOR_ORG_IDS.includes(context.orgId)', '(context.role === "staff" || context.role === "admin")']]],
  ["a review is taken from another writer", "country: another writer can't use this writer's review", "REFCAT_ACCEPT_DENIED", page,
    [["intent.actor === who.principalRef && intent.role === who.role && intent.orgId === who.orgId\n        && intent.session === sha256(session) &&", "intent.role === who.role && intent.orgId === who.orgId\n        &&"]]],
];
const run = (pattern) => spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1",
  ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite], { encoding: "utf8", timeout: 300_000 });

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
  // The message is the error's first line: "<message>" alone, or followed by the assertion's own detail.
  const message = error.replace(/^'(.*)'$/, "$1").replaceAll("''", "'");
  if (!(message === expected || message.startsWith(`${expected} `))) return `the failing assertion is not "${expected}": ${error}`;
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
assert.match(baseline.stdout, /^# pass 3$/m);
// Each journey must pass on its own, unmutated, exactly as the mutants run it (filtered by name). Otherwise a journey
// that depends on another test's leftovers would fail by itself and every mutant scored against it would count as a
// kill for the wrong reason.
for (const pattern of [...new Set(mutations.map(([, , p]) => p))]) {
  const alone = run(pattern);
  assert.deepEqual([alone.error, alone.signal, alone.status], [undefined, null, 0], `${pattern} passes alone, unmutated\n${alone.stdout}${alone.stderr}`);
  assert.match(alone.stdout, /^# pass 1$/m, `${pattern} runs alone as exactly one passing test`);
  assert.match(alone.stdout, /^# fail 0$/m, `${pattern} has no failure alone`);
  assert.match(alone.stdout, new RegExp(`^ok \\d+ - ${pattern} `, "m"), `the passing test is ${pattern}`);
  process.stdout.write(`ALONE ${pattern} passes unmutated\n`);
}
// Harness check: a setup that fails (before() throws) fails the named test as a hook failure. That must not count as a kill.
const control = await mutate(suiteUrl, [['await authz.upsertOrganization(createOrganization({ id: OPERATOR, name: "StudentHub" }));', 'throw new Error("control: setup fails");']],
  () => run("REFCAT_ACCEPT_EACH_CATALOGUE"));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, "REFCAT_ACCEPT_EACH_CATALOGUE", "the index links area"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, "REFCAT_ACCEPT_EACH_CATALOGUE", "the index links area").split("\n")[0]}\n`);

for (const [name, expected, pattern, file, edits] of mutations) {
  const result = await mutate(file, edits, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}: ${expected}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 3$/m, "the restored suite runs all three tests");
process.stdout.write(`${mutations.length}/${mutations.length} A-07 catalogues acceptance mutations killed\n`);

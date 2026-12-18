import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// A-07 reference data synthetic acceptance (postgres-reference-data-acceptance, #929), on the real gateway over
// PostgreSQL, for the `tag` catalogue. Each mutation rewrites one built module in place, the named acceptance test must
// fail by its own assertion with the pinned message (the assertion this mutant targets, not any other), and the module
// is restored before the next. The suite's assertions carry no messages of their own, so the pin is a distinctive part
// of the assertion's own error text and the suite line it was raised on.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the A-07 reference data acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const page = built("apps/gateway/src/reference-data-page.js");
// What @studenthub/reference-catalogue and @studenthub/db/catalogue resolve to.
const catalogue = new URL("../../reference-catalogue/dist/catalogue.js", import.meta.url);
const store = new URL("../dist/postgres-catalogue-store.js", import.meta.url);
const suiteUrl = built("packages/db/test/postgres-reference-data-acceptance.test.js");
const suite = fileURLToPath(suiteUrl);
const SUITE_FILE = "postgres-reference-data-acceptance.test.js";
// [name, expected: { error, at }, journey, file, [[from, to], ...]]. `error` is part of the assertion's own error text;
// `at` is the text of the suite line it must be raised on: the first built line, after the journey's own test(, that
// holds it. Each SQL mutant keeps every bind parameter in use, so the statement still runs.
const mutations = [
  ["the review shows no code", { error: "did not match the regular expression /<th scope=\"row\">Code<\\/th><td>—<\\/td><td>RA-", at: "<th scope=\"row\">Code</th>" }, "REFDATA_ACCEPT_ADD_PREVIEW_STORES_NOTHING", page,
    [['${row("Code", undefined, codeText(change.input.code))}', '${row("Code", undefined, codeText(undefined))}']]],
  ["the name is stored without its lowercase sort key", { error: "+ 'Refdata accept confirm", at: "assert.equal(row.normalized_name" }, "REFDATA_ACCEPT_ADD_CONFIRM_ONCE", store,
    [["VALUES ($1,$2,$3,$4,$5,'active',$6,$6,$7,$7)\n       RETURNING id, catalogue_type, name, code, status, created_at, updated_at, deleted_at`, [input.id, input.type, input.name, catalogueSortKey(input.name),", "VALUES ($1,$2,$3,$4,$5,'active',$6,$6,$7,$7)\n       RETURNING id, catalogue_type, name, code, status, created_at, updated_at, deleted_at`, [input.id, input.type, input.name, input.name,"]]],
  ["the writer is recorded by session, not person", { error: "Expected values to be strictly equal", at: "assert.equal(row.created_by_ref, hash(rootAdmin))" }, "REFDATA_ACCEPT_ADD_CONFIRM_ONCE", page,
    [["return record ? { principalRef: sha256(record.personId),", "return record ? { principalRef: sha256(session),"]]],
  ["a confirmed add review confirmed again is refused", { error: "409 !== 303", at: "assert.equal(replay.status, 303);" }, "REFDATA_ACCEPT_ADD_CONFIRM_ONCE", page,
    [["if (intent.action === \"add\" && await ctx.catalogue.resolveHistorical(type, intent.addId))", "if (false)"]]],
  ["staff may not write reference data", { error: "403 !== 303", at: "assert.equal(confirmed.status, 303);" }, "REFDATA_ACCEPT_CHANGE_REMOVE", catalogue,
    [['const WRITE_ROLES = new Set(["staff", "admin"]);', 'const WRITE_ROLES = new Set(["admin"]);']]],
  ["a change returns to the list", { error: "+ '/reference-data/tag' -", at: "assert.equal(confirmed.headers.get(\"location\"), `/reference-data/tag/${created.row.id}`);" }, "REFDATA_ACCEPT_CHANGE_REMOVE", page,
    [['location: change.action === "change" || change.action === "details" ? `/reference-data/${type}/${change.id}`', 'location: change.action === "details" ? `/reference-data/${type}/${change.id}`']]],
  ["a change keeps the last writer", { error: "Expected values to be strictly equal", at: "assert.equal(current.updated_by_ref, hash(staff));" }, "REFDATA_ACCEPT_CHANGE_REMOVE", store,
    [["SET name=$3, normalized_name=$4, code=$5, updated_by_ref=$6,", "SET name=$3, normalized_name=$4, code=$5, updated_by_ref=CASE WHEN $6::text IS NULL THEN $6 ELSE updated_by_ref END,"]]],
  ["a change keeps the version", { error: "The expression evaluated to a falsy value", at: "assert.ok(current.updated_at > created.row.updated_at);" }, "REFDATA_ACCEPT_CHANGE_REMOVE", store,
    [["updated_by_ref=$6,\n         updated_at=GREATEST($7::timestamptz, date_trunc('milliseconds', updated_at) + interval '1 millisecond')", "updated_by_ref=$6,\n         updated_at=CASE WHEN $7::timestamptz IS NULL THEN $7 ELSE updated_at END"]]],
  ["the removal review names no code", { error: "did not match the regular expression /Remove <strong>", at: "assert.match(removePage, new RegExp(`Remove <strong>" }, "REFDATA_ACCEPT_CHANGE_REMOVE", page,
    [["(code ${codeText(current.code)})", "(code ${codeText(undefined)})"]]],
  ["a removal records no removal time", { error: "503 !== 303", at: "assert.equal(removed.status, 303);" }, "REFDATA_ACCEPT_CHANGE_REMOVE", store,
    [["SET status='deleted', deleted_at=$4,", "SET status='deleted', deleted_at=NULL,"]]],
  ["a removed entry reads as active", { error: "did not match the regular expression /<dt>State<\\/dt><dd>Removed<\\/dd>/", at: "<dd>Removed<" }, "REFDATA_ACCEPT_CHANGE_REMOVE", page,
    [['<dt>State</dt><dd>${removed ? "Removed" : "Active"}</dd>', '<dt>State</dt><dd>${"Active"}</dd>']]],
  ["a removed entry keeps its forms", { error: "expected to not match the regular expression /Review change|Review removal/", at: "assert.doesNotMatch(removedPage" }, "REFDATA_ACCEPT_CHANGE_REMOVE", page,
    [["const forms = !removed && writes", "const forms = writes"]]],
  ["a stale change is written", { error: "303 !== 409", at: "await assertRefused(stale, 409," }, "REFDATA_ACCEPT_STALE", store,
    [["WHERE catalogue_type=$1 AND id=$2 AND status='active'\n         AND ($8::timestamptz IS NULL OR date_trunc('milliseconds', updated_at) = $8::timestamptz)", "WHERE catalogue_type=$1 AND id=$2 AND status='active'\n         AND ($8::timestamptz IS NULL OR true)"]]],
  ["a stale removal is written", { error: "303 !== 409", at: "await assertRefused(staleRemove, 409," }, "REFDATA_ACCEPT_STALE", store,
    [["WHERE catalogue_type=$1 AND id=$2 AND status='active'\n         AND ($5::timestamptz IS NULL OR date_trunc('milliseconds', updated_at) = $5::timestamptz)", "WHERE catalogue_type=$1 AND id=$2 AND status='active'\n         AND ($5::timestamptz IS NULL OR true)"]]],
  ["a review is taken from another session", { error: "303 !== 400", at: "await assertRefused(await request(), 400," }, "REFDATA_ACCEPT_DENIED", page,
    [["&& intent.session === sha256(session) &&", "&&"]]],
  ["a company's admin opens reference data", { error: "200 !== 404", at: "await assertRefused(await request(), 404," }, "REFDATA_ACCEPT_DENIED", page,
    [['(context.role === "staff" || context.role === "admin") && DEFAULT_OPERATOR_ORG_IDS.includes(context.orgId)', '(context.role === "staff" || context.role === "admin")']]],
  ["a signed-out request reads as not found", { error: "404 !== 401", at: "await assertRefused(await request(), 401," }, "REFDATA_ACCEPT_DENIED", page,
    [["if (navigation.status === 401)\n        return refuse(() => plain(ctx, 401));", "if (navigation.status === 401)\n        return refuse(() => plain(ctx, 404));"]]],
  ["another origin is taken", { error: "200 !== 403", at: "await assertRefused(await attempt(), 403," }, "REFDATA_ACCEPT_ORIGIN", page,
    [["if (!origin || ctx.request.headers.origin !== origin || ", "if (!origin || "]]],
  ["a cross-site fetch is taken", { error: "200 !== 403", at: "await assertRefused(await attempt(), 403," }, "REFDATA_ACCEPT_ORIGIN", page,
    [[' || ctx.request.headers["sec-fetch-site"] === "cross-site")\n            return refuse', ")\n            return refuse"]]],
];
const { isolatedImportDatabase } = await import(built("packages/db/test/helpers/isolated-import-database.js").href);
/**
 * Every run gets a new, migrated database of its own, dropped afterwards. The suite signs every write in as the
 * database's root admin, and the gateway allows one person 120 writes per 10 minutes, so runs that shared one database
 * would trip that limit part way through the harness and fail for the wrong reason (429).
 */
async function run(pattern) {
  // The helper hands over its drop the moment the database exists, before it migrates; it is kept and called from the
  // outer finally, so a migration or setup failure leaves no database behind either.
  let drop;
  try {
    const log = console.log;
    console.log = () => {}; // the migration runner names every file it applies
    let db;
    try { db = await isolatedImportDatabase(process.env.DATABASE_URL, "run", (d) => { drop = d; }, "refdata_mutation_"); } finally { console.log = log; }
    return spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1",
      ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite], { encoding: "utf8", timeout: 300_000, env: { ...process.env, DATABASE_URL: db.url } });
  } finally { if (drop) await drop(); }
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
  if (!error.includes(expected.error)) return `the failing assertion is not "${expected.error}": ${error}`;
  // The assertion's own line: the stack (not the test's location) must pass through it.
  const stack = block.slice(block.indexOf("\n  stack: "));
  const frames = [...stack.matchAll(new RegExp(`${SUITE_FILE}:(\\d+):\\d+`, "g"))].map((m) => Number(m[1]));
  const line = lineOf(pattern, expected.at);
  if (!frames.includes(line)) return `the failing assertion is not at suite line ${line} (${expected.at}): frames ${frames.join(", ") || "none"}`;
  return "killed";
}
const builtSuite = (await readFile(suiteUrl, "utf8")).split("\n");
/** The 1-based built suite line that holds `text`: the first after the journey's own test( line. */
function lineOf(pattern, text) {
  const start = builtSuite.findIndex((l) => l.startsWith(`test("${pattern} `));
  assert.ok(start >= 0, `the built suite has ${pattern}`);
  const at = builtSuite.findIndex((l, i) => i > start && l.includes(text));
  assert.ok(at > start, `${pattern} has a line with ${text}`);
  return at + 1;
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

const baseline = await run();
assert.deepEqual([baseline.error, baseline.signal, baseline.status], [undefined, null, 0], `the unmutated suite passes\n${baseline.stdout}${baseline.stderr}`);
assert.match(baseline.stdout, /^# pass 6$/m);
// Each journey must pass on its own, unmutated, exactly as the mutants run it (filtered by name). Otherwise a journey
// that depends on another test's leftovers would fail by itself and every mutant scored against it would count as a
// kill for the wrong reason.
for (const pattern of [...new Set(mutations.map(([, , p]) => p))]) {
  const alone = await run(pattern);
  assert.deepEqual([alone.error, alone.signal, alone.status], [undefined, null, 0], `${pattern} passes alone, unmutated\n${alone.stdout}${alone.stderr}`);
  assert.match(alone.stdout, /^# pass 1$/m, `${pattern} runs alone as exactly one passing test`);
  assert.match(alone.stdout, /^# fail 0$/m, `${pattern} has no failure alone`);
  assert.match(alone.stdout, new RegExp(`^ok \\d+ - ${pattern} `, "m"), `the passing test is ${pattern}`);
  process.stdout.write(`ALONE ${pattern} passes unmutated\n`);
}
// Harness check: a setup that fails (before() throws) fails the named test as a hook failure. That must not count as a kill.
const control = await mutate(suiteUrl, [["    await pool.query(\"INSERT INTO organizations(id,name,parent_org_id) VALUES($1,'StudentHub',NULL) ON CONFLICT (id) DO NOTHING\", [OPERATOR_ORG]);", 'throw new Error("control: setup fails");']],
  () => run("REFDATA_ACCEPT_ADD_PREVIEW_STORES_NOTHING"));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, "REFDATA_ACCEPT_ADD_PREVIEW_STORES_NOTHING", { error: "" }), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, "REFDATA_ACCEPT_ADD_PREVIEW_STORES_NOTHING", { error: "" }).split("\n")[0]}\n`);

for (const [name, expected, pattern, file, edits] of mutations) {
  const result = await mutate(file, edits, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}: ${expected.error} (at ${expected.at})\n`);
}
const restored = await run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 6$/m, "the restored suite runs all six tests");
process.stdout.write(`${mutations.length}/${mutations.length} A-07 reference data acceptance mutations killed\n`);

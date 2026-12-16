import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// A-05 staff company directory synthetic acceptance (postgres-company-directory-acceptance, #1030), on the real gateway
// over PostgreSQL. Each mutation rewrites one built module in place, the named acceptance test must fail by its own
// assertion with the pinned message (the assertion this mutant targets, not any other), and the module is restored
// before the next. The suite's assertions carry no messages of their own, so the pin is a distinctive part of the
// assertion's own error text and the suite line it was raised on.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the A-05 company directory acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const directoryPage = built("apps/gateway/src/company-directory.js");
const exportsService = built("packages/exports/src/exports.js");
const directoryExport = built("packages/exports/src/company-directory-export.js");
// What @studenthub/organizations resolves to.
const organizations = new URL("../../organizations/dist/organizations.js", import.meta.url);
const suiteUrl = built("packages/db/test/postgres-company-directory-acceptance.test.js");
const suite = fileURLToPath(suiteUrl);
const SUITE_FILE = "postgres-company-directory-acceptance.test.js";
// [name, expected: { error, at }, journey, file, [[from, to], ...]]. `error` is part of the assertion's own error text;
// `at` is the text of the suite line it must be raised on: the first built line, after the journey's own test(, that
// holds it. Mutants tried and left out as equivalent are listed in the evidence note.
const mutations = [
  ["the search matches every company", { error: "No companies match these filters", at: "q=${randomUUID()}`); assert.equal(r.status, 200); assert.match(await r.text(), /No companies match" }, "DIRECTORY_ACCEPT_SEARCH", organizations,
    [["        if (!names.some((name) => searchable(name).includes(needle)))\n            return false;", ""]]],
  ["sub-companies are listed beside their parent", { error: "Companies 1–2 of 2", at: "Companies 1–2 of 2" }, "DIRECTORY_ACCEPT_SEARCH", organizations,
    [["                if (companyParentOf(organizations, org.id, this.#operators) !== null)\n                    continue;\n", ""]]],
  ["the list is sorted backwards", { error: "falsy value", at: "page.indexOf(a.name) < page.indexOf(b.name)" }, "DIRECTORY_ACCEPT_SEARCH", organizations,
    [["entries.sort((a, b) => a.registryName.localeCompare(b.registryName)", "entries.sort((a, b) => b.registryName.localeCompare(a.registryName)"]]],
  ["sub-companies are not counted", { error: "<td>1<\\/td>", at: "<td>1</td>`" }, "DIRECTORY_ACCEPT_SEARCH", organizations,
    [["(coveredChildCounts.get(child.parentOrgId) ?? 0) + 1)", "(coveredChildCounts.get(child.parentOrgId) ?? 0) + 0)"]]],
  ["the approved-to-hire filter is ignored", { error: "expected to not match", at: "assert.doesNotMatch(page, new RegExp(hidden));" }, "DIRECTORY_ACCEPT_FILTERS", organizations,
    [["    if (filters.approvedToHire !== undefined && availableValue(entry.approvedToHire) !== filters.approvedToHire)\n        return false;\n", ""]]],
  ["the currency filter is ignored", { error: "expected to not match", at: "assert.doesNotMatch(page, new RegExp(hidden));" }, "DIRECTORY_ACCEPT_FILTERS", organizations,
    [["        || availableValue(entry.currencyCode) === filters.currencyCode.toUpperCase();", "        || true;"]]],
  ["a lower-case currency is kept as typed", { error: "falsy value", at: "assert.ok(page.includes(selection));" }, "DIRECTORY_ACCEPT_FILTERS", directoryPage,
    [["filters.currencyCode = currency.toUpperCase();", "filters.currencyCode = currency;"]]],
  ["an uncovered context reads as not found", { error: "404 !== 403", at: "assert.equal(r.status, 403);" }, "DIRECTORY_ACCEPT_COMPANY_ADMIN", directoryPage,
    [["                if (result.kind === \"not_found\")\n                    return { status: 403,", "                if (result.kind === \"not_found\")\n                    return { status: 404,"]]],
  ["another person downloads the export", { error: "200 !== 404", at: "await json404(await http.get(other, link" }, "DIRECTORY_ACCEPT_EXPORT", exportsService,
    [["record.requesterPrincipalId !== principalId || ", ""]]],
  ["the CSV names the account manager column differently", { error: "Account manager name", at: "assert.equal(lines[0]," }, "DIRECTORY_ACCEPT_EXPORT", directoryExport,
    [['"Account manager name"', '"Account manager"']]],
  ["a repeated parameter is read as its first value", { error: "200 !== 400", at: "assert.equal(r.status, 400);" }, "DIRECTORY_ACCEPT_INVALID", directoryPage,
    [["if (!PARAMETERS.has(key) || query.getAll(key).length !== 1)", "if (!PARAMETERS.has(key))"]]],
  ["a signed-out caller is refused as forbidden", { error: "403 !== 401", at: "assert.equal(r.status, 401);" }, "DIRECTORY_ACCEPT_DENIED", directoryPage,
    [['return { status: 401, body: { error: "unauthorized" } };', 'return { status: 403, body: { error: "unauthorized" } };']]],
  ["a company owner opens the directory", { error: "200 !== 403", at: "assert.equal(r.status, 403);" }, "DIRECTORY_ACCEPT_DENIED", organizations,
    [['export const ORGANIZATION_DIRECTORY_ROLES = new Set(["staff", "admin"]);', 'export const ORGANIZATION_DIRECTORY_ROLES = new Set(["staff", "admin", "org-owner"]);']]],
  ["a refused export leaves no record", { error: "0 !== 1", at: "assert.equal(after.exports.length, before.exports.length + 1)" }, "DIRECTORY_ACCEPT_DENIED", exportsService,
    [['            await this.#save(principalId, kindId, closed, 0, "refused_authorization", null);\n', ""]]],
];
const { isolatedImportDatabase } = await import(built("packages/db/test/helpers/isolated-import-database.js").href);
/**
 * Every run gets a new, migrated database of its own, dropped afterwards. The suite takes the database's root admin
 * (or makes one) and writes companies and exports into whatever database it is given; a fresh one per run keeps every
 * run, and so every verdict, independent of earlier runs and of the shared test database.
 */
async function run(pattern) {
  // The helper hands over its drop the moment the database exists, before it migrates; it is kept and called from the
  // outer finally, so a migration or setup failure leaves no database behind either.
  let drop;
  try {
    const log = console.log;
    console.log = () => {}; // the migration runner names every file it applies
    let db;
    try { db = await isolatedImportDatabase(process.env.DATABASE_URL, "run", (d) => { drop = d; }, "directory_mutation_"); } finally { console.log = log; }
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
/** The 1-based built suite line that holds `text`: the first from the journey's own test( line on (the built suite keeps
 * several statements on that line). */
function lineOf(pattern, text) {
  const start = builtSuite.findIndex((l) => l.startsWith(`test("${pattern} `));
  assert.ok(start >= 0, `the built suite has ${pattern}`);
  const at = builtSuite.findIndex((l, i) => i >= start && l.includes(text));
  assert.ok(at >= start, `${pattern} has a line with ${text}`);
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
const control = await mutate(suiteUrl, [["await pool.query(\"INSERT INTO organizations(id,name,parent_org_id) VALUES($1,'StudentHub',NULL) ON CONFLICT (id) DO NOTHING\", [ROOT]);", 'throw new Error("control: setup fails");']],
  () => run("DIRECTORY_ACCEPT_SEARCH"));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, "DIRECTORY_ACCEPT_SEARCH", { error: "" }), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, "DIRECTORY_ACCEPT_SEARCH", { error: "" }).split("\n")[0]}\n`);

for (const [name, expected, pattern, file, edits] of mutations) {
  const result = await mutate(file, edits, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}: ${expected.error} (at ${expected.at})\n`);
}
const restored = await run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 6$/m, "the restored suite runs all six tests");
process.stdout.write(`${mutations.length}/${mutations.length} A-05 company directory acceptance mutations killed\n`);

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Synthetic acceptance evidence for C-10 (a person's own placements) on the real gateway over PostgreSQL. Each mutation
// rewrites one built module in place, the named journey test must fail by assertion, and the module is restored
// before the next. This shows the journey would notice each fault; it is not release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the work placement acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const store = new URL("../dist/postgres-work-store.js", import.meta.url);
const pages = built("apps/gateway/src/work/pages.js");
const copy = built("apps/gateway/src/work/copy.js");
const suite = fileURLToPath(built("packages/db/test/postgres-work-placement-acceptance.test.js"));
const mutations = [
  ["count an ended placement as current", "WORK_PLACEMENT_ACCEPT_NORMAL", pages, "(a.endDate === null || a.endDate >= today)", "(true)"],
  ["count every placement as coming up", "WORK_PLACEMENT_ACCEPT_NORMAL", pages, "all.filter((a) => a.startDate > today)", "all.filter((a) => a.startDate > \"0\")"],
  ["count a placement with any end date as before", "WORK_PLACEMENT_ACCEPT_NORMAL", pages, "a.endDate !== null && a.endDate < today", "a.endDate !== null"],
  ["open the first placement whatever the id", "WORK_PLACEMENT_ACCEPT_NORMAL", pages, ".find((x) => x.id === id)", ".find((x) => x.id !== \"\")"],
  ["say every placement was simply placed", "WORK_PLACEMENT_ACCEPT_NORMAL", pages, "c.placedBy[a.source] ?? p.placed", "p.placed"],
  ["drop the store's name", "WORK_PLACEMENT_ACCEPT_NORMAL", pages, "known.get(a.storeId) ?? c.aStore", "c.aStore"],
  ["ignore the person's saved language", "WORK_PLACEMENT_ACCEPT_NORMAL", copy, "WORK_COPY[saved ?? browserLanguage(req)]", "WORK_COPY[browserLanguage(req)]"],
  ["list everyone's placements as the person's", "WORK_PLACEMENT_ACCEPT_DENIED", store, "($1::text IS NULL OR a.person_principal_id = $1)", "($1::text IS NULL OR true)"],
  ["let a signed-out visitor through", "WORK_PLACEMENT_ACCEPT_DENIED", pages, "if (!person) {", "if (false) {"],
  ["let a POST past the read-only pages", "WORK_PLACEMENT_ACCEPT_DENIED", pages, "if (req.method !== \"POST\" || !writable)", "if (req.method !== \"POST\" && !writable)"],
  ["serve the pages with the lane switched off", "WORK_PLACEMENT_ACCEPT_OFF", pages, "if (!services || !origin)", "if (!origin)"],
];
const run = (pattern) => spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1",
  ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite], { encoding: "utf8", timeout: 300_000 });

/**
 * A mutant counts as killed only when the child ran and exited normally with status 1, exactly one test failed, and
 * that failure is the named test's own assertion: its TAP record says `failureType: 'testCodeFailure'` with an
 * assertion error. A setup or hook failure, a timeout, a signal, a spawn error or any other failure is not a kill.
 */
function verdict(result, pattern) {
  if (result.error) return `spawn error: ${result.error.message}`;
  if (result.signal !== null) return `killed by signal ${result.signal}`;
  if (result.status !== 1) return `exit status ${result.status}, not 1`;
  const lines = result.stdout.split("\n");
  const failed = lines.filter((line) => /^not ok \d+ - /.test(line));
  if (failed.length !== 1) return `${failed.length} failed tests, not exactly one`;
  if (!failed[0].startsWith("not ok ") || !new RegExp(`^not ok \\d+ - ${pattern} `).test(failed[0])) return `the failure is not ${pattern}: ${failed[0]}`;
  if (!/^# fail 1$/m.test(result.stdout)) return "the run does not report exactly one failure";
  const start = lines.indexOf(failed[0]);
  const end = lines.indexOf("  ...", start);
  if (end < 0) return "no diagnostic block for the failure";
  const block = lines.slice(start + 1, end).join("\n");
  if (!/^  failureType: 'testCodeFailure'$/m.test(block)) return `failure type is not testCodeFailure:\n${block}`;
  if (!/^  code: 'ERR_ASSERTION'$/m.test(block) || !/^  name: 'AssertionError'$/m.test(block)) return `the failure is not an assertion:\n${block}`;
  return "killed";
}
async function mutate(file, from, to, work) {
  const original = await readFile(file, "utf8");
  assert.equal(original.split(from).length - 1, 1, `mutation binds exactly once: ${from}`);
  try { await writeFile(file, original.replace(from, () => to)); return await work(); } finally { await writeFile(file, original); }
}

const baseline = run();
assert.deepEqual([baseline.error, baseline.signal, baseline.status], [undefined, null, 0], `the unmutated suite passes\n${baseline.stdout}${baseline.stderr}`);
assert.match(baseline.stdout, /^# pass 3$/m);
// Harness check: a fixture that fails in setup (the suite's own placement step expects a result it never gets, so
// before() fails its own assertion) fails the named test as a hook failure. That must not count as a kill.
const control = await mutate(suite, "assert.equal(out.kind, \"placed\",", "assert.equal(out.kind, \"unplaced\",", () => run("WORK_PLACEMENT_ACCEPT_NORMAL"));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, "WORK_PLACEMENT_ACCEPT_NORMAL"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, "WORK_PLACEMENT_ACCEPT_NORMAL").split("\n")[0]}\n`);

for (const [name, pattern, file, from, to] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 3$/m, "the restored suite runs all three tests");
process.stdout.write(`${mutations.length}/${mutations.length} work placement acceptance mutations killed\n`);

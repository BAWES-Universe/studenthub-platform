import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Synthetic acceptance evidence for C-12 (History by month and by day) on the real gateway over PostgreSQL. Each mutation
// rewrites one built module in place, the named journey test must fail by assertion, and the module is restored
// before the next. This shows the journey would notice each fault; it is not release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the work history acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const store = new URL("../dist/postgres-work-store.js", import.meta.url);
const views = built("packages/work/src/views.js");
const pages = built("apps/gateway/src/work/pages.js");
const suite = fileURLToPath(built("packages/db/test/postgres-work-history-acceptance.test.js"));
const mutations = [
  ["show a decision's private note to the person", "WORK_HISTORY_ACCEPT_NORMAL", views, "note: d.notePublic ? d.note : null", "note: d.note"],
  ["list a month's days oldest first", "WORK_HISTORY_ACCEPT_NORMAL", pages, ".sort(([a], [b]) => b.localeCompare(a))", ".sort(([a], [b]) => a.localeCompare(b))"],
  ["drop the in-progress mark", "WORK_HISTORY_ACCEPT_NORMAL", pages, "${d.open ? esc(h.inProgressPart) : \"\"}", "${\"\"}"],
  ["offer an appeal on hours that were not rejected", "WORK_HISTORY_ACCEPT_NORMAL", pages, "session.endedAt === null || session.status !== \"rejected\" ? \"\"", "session.endedAt === null ? \"\""],
  ["hide the reason for a decision", "WORK_HISTORY_ACCEPT_NORMAL", pages, "const reason = decision?.reason ?", "const reason = false ?"],
  ["offer a next month after the current one", "WORK_HISTORY_ACCEPT_NORMAL", pages, "const next = month < current ?", "const next = month <= current ?"],
  ["drop the entered-late mark", "WORK_HISTORY_ACCEPT_NORMAL", pages, "session.source === \"manual\" ? s.enteredLate : null", "null"],
  ["show everyone's hours as the person's", "WORK_HISTORY_ACCEPT_NORMAL", store, "AND ($1::text IS NULL OR s.person_principal_id = $1) AND ($2::text[]", "AND ($1::text IS NULL OR true) AND ($2::text[]"],
  ["open a month in the future", "WORK_HISTORY_ACCEPT_DENIED", pages, "!MONTH.test(month) || month > current", "!MONTH.test(month)"],
  ["accept another day's page on this day", "WORK_HISTORY_ACCEPT_DENIED", pages, "(after && after.workDate !== day)", "(false)"],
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
assert.match(baseline.stdout, /^# pass 2$/m);
// Harness check: a fixture that fails in setup (the suite's own placement step expects a result it never gets, so
// before() fails its own assertion) fails the named test as a hook failure. That must not count as a kill.
const control = await mutate(suite, "assert.equal(out.kind, \"placed\",", "assert.equal(out.kind, \"unplaced\",", () => run("WORK_HISTORY_ACCEPT_NORMAL"));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, "WORK_HISTORY_ACCEPT_NORMAL"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, "WORK_HISTORY_ACCEPT_NORMAL").split("\n")[0]}\n`);

for (const [name, pattern, file, from, to] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 2$/m, "the restored suite runs both tests");
process.stdout.write(`${mutations.length}/${mutations.length} work history acceptance mutations killed\n`);

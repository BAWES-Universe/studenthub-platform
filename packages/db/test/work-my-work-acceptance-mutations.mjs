import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Synthetic acceptance evidence for A-14 (My work: the staff day, the stand-up, leave and expenses) on the real gateway over
// PostgreSQL. Each mutation rewrites one built module in place, the named journey test must fail by its pinned assertion, and
// the module is restored before the next. This shows the journey would notice each fault; it is not release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the My work acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
// The gateway reaches the work lane's rules through its own build (dist/packages/work) and the stores through @studenthub/db
// (packages/db/dist).
const staffTime = built("packages/work/src/staff-time.js");
const requests = built("packages/work/src/staff-requests.js");
const common = built("packages/work/src/common.js");
const standupStore = new URL("../dist/postgres-work-standup.js", import.meta.url);
const dayPages = built("apps/gateway/src/work/staff-time-pages.js");
const requestPages = built("apps/gateway/src/work/staff-request-pages.js");
const wiring = built("apps/gateway/src/wiring/work.js");
const suite = fileURLToPath(built("packages/db/test/postgres-work-my-work-acceptance.test.js"));
const N = "MY_WORK_ACCEPT_NORMAL", D = "MY_WORK_ACCEPT_DENIED", O = "MY_WORK_ACCEPT_OFF";
const mutations = [
  ["end the day without storing the end", N, staffTime, "const session = await this.#store.end(open.id, now);", "const session = open;", "ended, with whole minutes"],
  ["ask the stand-up before the day starts", N, dayPages, "standupCard(services, actor, open !== undefined, c)", "standupCard(services, actor, true, c)", "the stand-up waits for the day"],
  ["take stand-up answers out of order", N, standupStore, "if (next.rows[0]?.id !== a.questionId) {", "if (false) {", "sara POST /me/work/standup: 303"],
  ["show an admin everyone's days on My work", N, dayPages, "{ staffId: actor });", "{});", "the admin's own day and no one's days"],
  ["show an admin everyone's leave on My work", N, requestPages, "leaves(actor, { mine: true, after })", "leaves(actor, { after })", "adel /me/work/leave: omar-note never shows"],
  ["offer a withdrawal on decided leave", N, requestPages, "${l.status === \"pending\"", "${true", "withdrawn, with no form"],
  ["drop the typed leave form on a refusal", N, requestPages, "renderLeave(services, actor, null, { kind: \"error\", text: t.refused[result.code] }, form, c)", "renderLeave(services, actor, null, { kind: \"error\", text: t.refused[result.code] }, {}, c)", "the typed form kept"],
  ["bind the edit form to the first revision", N, requestPages, "name=\"revision\" value=\"${e.revision}\"", "name=\"revision\" value=\"1\"", "the form at revision 2"],
  ["hide the typed changes of a stale edit", N, requestPages, "invalid ? null : form)", "null)", "the typed change, not saved"],
  ["let a staff member withdraw someone else's leave", D, requests, "if (!leave || leave.staffId !== actorId)", "if (!leave)", "sara POST /me/work/leave/"],
  ["open someone else's expense on My work", D, requestPages, "if (read.expense.staffId !== actor)", "if (false)", "adel GET /me/work/expenses/"],
  ["edit someone else's expense on My work", D, requestPages, "own.expense.staffId !== actor", "false", "adel POST /me/work/expenses/"],
  ["count a company's staff as StudentHub staff", D, common, "STAFF_ROLES.includes(g.role) && OPERATOR_ORG_IDS.includes(g.orgId) && g.scope === \"subtree\");", "STAFF_ROLES.includes(g.role) && g.scope === \"subtree\");", "stfP GET /me/work: 200"],
  ["accept a cross-site start", D, dayPages, "if (req.headers.origin !== origin || req.headers[\"sec-fetch-site\"] === \"cross-site\")", "if (false)", "hana POST /me/work/start: 303"],
  ["switch the work lane on when unset", O, wiring, "if (value === undefined || value === \"false\")", "if (value === undefined)\n        return true;\n    if (value === \"false\")", "sara GET /me/work: 200"],
];
const run = (pattern) => spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1",
  ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite], { encoding: "utf8", timeout: 300_000 });

/**
 * A mutant counts as killed only when the child ran and exited normally with status 1, exactly one test failed, and
 * that failure is the named test's own assertion: its TAP record says `failureType: 'testCodeFailure'` with an
 * assertion error. A setup or hook failure, a timeout, a signal, a spawn error or any other failure is not a kill.
 */
function verdict(result, pattern, expected) {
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
  if (expected && !block.includes(expected)) return `the failure is not the expected assertion "${expected}":\n${block}`;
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
// Harness check: a fixture that fails in setup (the suite's own empty-database check expects a grant it never has, so
// before() fails its own assertion) fails the named test as a hook failure. That must not count as a kill.
const control = await mutate(suite, "[{ g: 0, n: 0 }],", "[{ g: 1, n: 0 }],", () => run(N));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, N), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, N).split("\n")[0]}\n`);

for (const [name, pattern, file, from, to, expected] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 3$/m, "the restored suite runs all three tests");
process.stdout.write(`${mutations.length}/${mutations.length} My work acceptance mutations killed\n`);

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Recruit O-10 synthetic acceptance: a company's interviews, on the real gateway over PostgreSQL. Each mutation rewrites
// one built module in place, the named acceptance test must fail by its own assertion with the pinned message (the
// assertion this mutant targets, not any other), and the module is restored before the next.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the recruit O-10 acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const rules = built("packages/recruit/src/interviews.js");
const requests = built("packages/recruit/src/requests.js");
const page = built("apps/gateway/src/organizations/interviews-page.js");
// What @studenthub/db/recruit resolves to.
const store = new URL("../dist/recruit/postgres-recruit-interviews-store.js", import.meta.url);
const suiteUrl = built("packages/db/test/postgres-org-interviews-acceptance.test.js");
const suite = fileURLToPath(suiteUrl);
const OWNER_ROWS = "owner: every interview on the company's requests, latest first, with the Kuwait time, length, mode, status and outcome";
// [name, expected assertion message, journey, file, [[from, to], ...]]
const mutations = [
  ["a deleted company stays open to its own readers", "deleted company: its owner status", "ORGINT_ACCEPT_DENIED", store,
    [["if (await organizationLive(c, orgId, false))", "if (true)"]]],
  ["anyone signed in reads a company", "denied: another company's owner status", "ORGINT_ACCEPT_DENIED", store,
    [["if (this.options.staffDecision(grants) || company)", "if (true)"]]],
  ["a paused person is shown to the company", "paused: the owner no longer sees the paused person's interview", "ORGINT_ACCEPT_NORMAL", store,
    [["AND ($4::boolean OR c.person_principal_id IS NULL", "AND ($4::boolean OR true"]]],
  ["a paused person is hidden from the lead too", "paused: the lead still sees every interview", "ORGINT_ACCEPT_NORMAL", store,
    [["[orgId, limit + 1, (page - 1) * limit, internal]", "[orgId, limit + 1, (page - 1) * limit, false]"]]],
  ["every company's interviews are listed", OWNER_ROWS, "ORGINT_ACCEPT_NORMAL", store,
    [["WHERE r.org_id = $1::text", "WHERE $1::text IS NOT NULL"]]],
  ["the earliest interview comes first", OWNER_ROWS, "ORGINT_ACCEPT_NORMAL", store,
    [["ORDER BY i.scheduled_at DESC, i.id LIMIT $2 OFFSET $3", "ORDER BY i.scheduled_at ASC, i.id LIMIT $2 OFFSET $3"]]],
  ["the outcome is never shown", OWNER_ROWS, "ORGINT_ACCEPT_NORMAL", store,
    [["i.mode, i.status,\n               (SELECT outcome FROM recruit_interview_evaluations", "i.mode, i.status,\n               (SELECT NULL::text FROM recruit_interview_evaluations"]]],
  ["the time is shown in UTC", OWNER_ROWS, "ORGINT_ACCEPT_NORMAL", rules,
    [["const d = new Date((instant instanceof Date ? instant : new Date(instant)).getTime() + 3 * 3_600_000);", "const d = new Date((instant instanceof Date ? instant : new Date(instant)).getTime());"]]],
  ["the company's name is not escaped", "owner: the company's name, escaped", "ORGINT_ACCEPT_NORMAL", page,
    [["${esc(body.company)}", "${body.company}"]]],
  ["a recruiter of the company cannot read it", "recruiter: status", "ORGINT_ACCEPT_NORMAL", requests,
    [['const CREATE_ROLES = ["staff", "admin", "org-owner", "recruiter"];', 'const CREATE_ROLES = ["staff", "admin", "org-owner"];']]],
  ["the store never reports an earlier page", "owner page 1: links the earlier page only", "ORGINT_ACCEPT_PAGES", store,
    [["const more = rows.length > limit;\n                    rows.length = Math.min(rows.length, limit);\n                    result = { org_name:", "const more = false;\n                    rows.length = Math.min(rows.length, limit);\n                    result = { org_name:"]]],
  ["page two overlaps page one", "owner page 2: the one remaining interview", "ORGINT_ACCEPT_PAGES", store,
    [["[orgId, limit + 1, (page - 1) * limit, internal]", "[orgId, limit + 1, (page - 1) * (limit - 1), internal]"]]],
  ["the page drops the earlier link", "owner page 1: links the earlier page only", "ORGINT_ACCEPT_PAGES", page,
    [["body.more ? `<a href", "false ? `<a href"]]],
  ["the page drops the later link", "owner page 2: links the later page only", "ORGINT_ACCEPT_PAGES", page,
    [["page > 1 ? `<a href", "false ? `<a href"]]],
  ["the empty texts are swapped", "owner page 3: says there are no more", "ORGINT_ACCEPT_PAGES", page,
    [["const empty = page === 1 ?", "const empty = page !== 1 ?"]]],
  ["unknown parameters are taken", "bad parameters: ?sort=asc refused", "ORGINT_ACCEPT_DENIED", page,
    [['if (params.some((key) => key !== "page") || params.length > 1)', "if (params.length > 1)"]]],
  ["signed out gets not found", "signed out: asks to sign in", "ORGINT_ACCEPT_DENIED", page,
    [["if (result.status === 401)\n            return error(ctx, 401);", "if (result.status === 401)\n            return error(ctx, 404);"]]],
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
// Harness check: a fixture that fails in setup (a session for a person who does not exist is refused, so before()
// throws) fails the named test as a hook failure. That must not count as a kill.
const control = await mutate(suiteUrl, [["await logins.sessions.put({ id: session, personId: id });", "await logins.sessions.put({ id: session, personId: `${id}-missing` });"]],
  () => run("ORGINT_ACCEPT_NORMAL"));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, "ORGINT_ACCEPT_NORMAL", "owner: status"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, "ORGINT_ACCEPT_NORMAL", "owner: status").split("\n")[0]}\n`);

for (const [name, expected, pattern, file, edits] of mutations) {
  const result = await mutate(file, edits, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}: ${expected}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 3$/m, "the restored suite runs all three tests");
process.stdout.write(`${mutations.length}/${mutations.length} recruit O-10 acceptance mutations killed\n`);

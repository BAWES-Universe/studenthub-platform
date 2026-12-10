import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Recruit O-09 synthetic acceptance: a request's matches as its company sees them, on the real gateway over
// PostgreSQL. Each mutation rewrites one built module in place, the named acceptance test must fail by its own assertion
// with the pinned message (the assertion this mutant targets, not any other), and the module is restored before the next.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the recruit O-09 acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const rules = built("packages/recruit/src/interviews.js");
const pages = built("apps/gateway/src/recruit/requests-http.js");
// What @studenthub/db resolves to.
const store = new URL("../dist/recruit/postgres-recruit-requests-store.js", import.meta.url);
const suite = fileURLToPath(built("packages/db/test/postgres-recruit-request-matches-acceptance.test.js"));
const mutations = [
  ["the request page has no Matches link", "request page: the company has a Matches link", "O09_ACCEPT_LIST", pages,
    "${body.matches ? `", "${false ? `"],
  ["an invited suggestion is listed twice", "matches: newest first; a suggested person who is invited is listed once", "O09_ACCEPT_LIST", store,
    "AND NOT EXISTS (SELECT 1 FROM recruit_invitations x WHERE x.request_id = c.request_id AND x.person_principal_id = c.person_principal_id AND x.status <> 'withdrawn')", ""],
  ["matches are oldest first", "matches: newest first; a suggested person who is invited is listed once", "O09_ACCEPT_LIST", store,
    "ORDER BY m.at DESC, m.id", "ORDER BY m.at, m.id"],
  ["an invitation's answer is not shown", "matches: every answer, newest first", "O09_ACCEPT_ANSWERS", pages,
    'm.kind === "suggested" ? "suggested" : m.status', 'm.kind === "suggested" ? "suggested" : "sent"'],
  ["withdrawn invitations are listed", "matches: no withdrawn invitation and no paused person", "O09_ACCEPT_ANSWERS", store,
    "WHERE i.request_id = $1::uuid AND i.status <> 'withdrawn') m", "WHERE i.request_id = $1::uuid) m"],
  ["paused people are listed", "matches: no withdrawn invitation and no paused person", "O09_ACCEPT_ANSWERS", store,
    "const visible = rows.filter((r) => !r.person_principal_id || !hidden.has(r.person_principal_id));", "const visible = rows;"],
  ["operator grants count as the company", "denied: lead matches status", "O09_ACCEPT_DENIED", rules,
    "rows.filter((row) => !operators.includes(row.org_id))", "rows"],
  ["anyone signed in sees a request's matches", "denied: lead matches status", "O09_ACCEPT_DENIED", store,
    "const [allowed] = await this.#allowed(this.#pool, principalId, request.org_id, [company]);", "const allowed = true;"],
  ["a refusal has a page of its own", "denied: lead gets the unknown-path bytes", "O09_ACCEPT_DENIED", pages,
    "byte for byte.\n        if (r.status === 404)\n            writeNotFound(req, res);", 'byte for byte.\n        if (r.status === 404)\n            write(404, "Matches", "<main>Not yours</main>");'],
];
const run = (pattern) => spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1",
  ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite], { encoding: "utf8", timeout: 180_000 });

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

const baseline = run();
assert.deepEqual([baseline.error, baseline.signal, baseline.status], [undefined, null, 0], `the unmutated suite passes\n${baseline.stdout}${baseline.stderr}`);
assert.match(baseline.stdout, /^# pass 3$/m);
// Harness check: a suite whose setup fails (before() throws) fails the named test as a hook failure. That must not
// count as a kill.
const control = await mutate(suite, "sessions.unknown = token();", 'throw new Error("control: setup fails");', () => run("O09_ACCEPT_ANSWERS"));
assert.notEqual(control.status, 0, "the broken setup fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken setup is reported as a hook failure");
assert.notEqual(verdict(control, "O09_ACCEPT_ANSWERS", "matches: every answer, newest first"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing setup is not counted: ${verdict(control, "O09_ACCEPT_ANSWERS", "matches: every answer, newest first").split("\n")[0]}\n`);

for (const [name, expected, pattern, file, from, to] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}: ${expected}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
process.stdout.write(`${mutations.length}/${mutations.length} recruit O-09 acceptance mutations killed\n`);

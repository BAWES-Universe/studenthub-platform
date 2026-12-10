import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Recruit C-06 synthetic acceptance: the job board and a job page, on the real gateway over PostgreSQL. Each mutation
// rewrites one built module in place, the named acceptance test must fail by its own assertion with the pinned message
// (the assertion this mutant targets, not any other), and the module is restored before the next.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the recruit C-06 acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const rules = built("packages/recruit/src/jobs.js");
const pages = built("apps/gateway/src/recruit/jobs-http.js");
// What @studenthub/db resolves to.
const store = new URL("../dist/recruit/postgres-recruit-jobs-store.js", import.meta.url);
const suite = fileURLToPath(built("packages/db/test/postgres-recruit-job-board-acceptance.test.js"));
const mutations = [
  ["the board lists drafts", "board: the draft is not listed", "C06_ACCEPT_BOARD", store,
    `"j.status = 'active' AND a.id IS NULL"`, `"j.status <> 'closed' AND a.id IS NULL"`],
  ["the search words are ignored", "search: other words find nothing", "C06_ACCEPT_BOARD", store,
    "AND ($2::text IS NULL OR j.position ILIKE $2", "AND (true OR j.position ILIKE $2"],
  ["a candidate opens a draft job", "draft job page: status", "C06_ACCEPT_BOARD", store,
    '(job.status === "active" || job.application_status)', '(job.status !== "closed" || job.application_status)'],
  ["an applied job stays on the board", "after applying: the job leaves the board", "C06_ACCEPT_APPLY", store,
    `"j.status = 'active' AND a.id IS NULL"`, `"j.status = 'active'"`],
  ["a closed job opens for anyone", "closed: another candidate cannot open it", "C06_ACCEPT_APPLY", store,
    '(job.status === "active" || job.application_status)', '(job.status !== "draft" || job.application_status)'],
  ["a closed job takes applications", "closed: another candidate's application is refused", "C06_ACCEPT_APPLY", rules,
    'return status === "active";', 'return status !== "draft";'],
  ["anyone signed in browses the board", "denied: caller board status", "C06_ACCEPT_DENIED", rules,
    'return rows.some((row) => row.role === "candidate");', "return true;"],
  ["a draft job takes applications", "a draft job: the candidate's application is refused", "C06_ACCEPT_DENIED", store,
    'if (!job || (job.status === "draft" && !existing))', "if (!job)"],
  ["a cross-site application is taken", "cross-site apply status", "C06_ACCEPT_DENIED", pages,
    "if (!sameOrigin(req, origin)) {\n            req.resume();\n            sendJson(res, { status: 403", "if (false) {\n            req.resume();\n            sendJson(res, { status: 403"],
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
const control = await mutate(suite, "sessions.unknown = token();", 'throw new Error("control: setup fails");', () => run("C06_ACCEPT_APPLY"));
assert.notEqual(control.status, 0, "the broken setup fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken setup is reported as a hook failure");
assert.notEqual(verdict(control, "C06_ACCEPT_APPLY", "apply: status"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing setup is not counted: ${verdict(control, "C06_ACCEPT_APPLY", "apply: status").split("\n")[0]}\n`);

for (const [name, expected, pattern, file, from, to] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}: ${expected}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
process.stdout.write(`${mutations.length}/${mutations.length} recruit C-06 acceptance mutations killed\n`);

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Recruit A-10 synthetic acceptance: staff matches and staff jobs, on the real gateway over PostgreSQL. Each mutation
// rewrites one built module in place, the named acceptance test must fail by its own assertion with the pinned message
// (the assertion this mutant targets, not any other), and the module is restored before the next.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the recruit A-10 acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const notesRule = built("packages/recruit/src/checklist.js");
const jobRules = built("packages/recruit/src/jobs.js");
const matchPages = built("apps/gateway/src/recruit/invitations-http.js");
const jobPages = built("apps/gateway/src/recruit/jobs-http.js");
// What @studenthub/db resolves to.
const invitations = new URL("../dist/recruit/postgres-recruit-invitations-store.js", import.meta.url);
const jobs = new URL("../dist/recruit/postgres-recruit-jobs-store.js", import.meta.url);
const suite = fileURLToPath(built("packages/db/test/postgres-recruit-staff-matches-jobs-acceptance.test.js"));
const OPEN = "staff matches: open matches newest first; not accepted, withdrawn or on a closed request";
const mutations = [
  ["accepted invitations are listed", OPEN, "A10_ACCEPT_MATCHES", invitations,
    "WHERE i.status IN ('sent','seen')) m", "WHERE i.status IN ('sent','seen','accepted')) m"],
  ["withdrawn invitations are listed", OPEN, "A10_ACCEPT_MATCHES", invitations,
    "WHERE i.status IN ('sent','seen')) m", "WHERE i.status IN ('sent','seen','withdrawn')) m"],
  ["closed requests' matches are listed", OPEN, "A10_ACCEPT_MATCHES", invitations,
    "r.status IN ('open','filling') AND r.legacy_request_uuid IS NULL", "r.status <> 'draft' AND r.legacy_request_uuid IS NULL"],
  ["matches are oldest first", OPEN, "A10_ACCEPT_MATCHES", invitations,
    "ORDER BY m.at DESC, m.id LIMIT $1", "ORDER BY m.at, m.id LIMIT $1"],
  ["recruiters see no matches", "a recruiter sees the same matches", "A10_ACCEPT_MATCHES", notesRule,
    'subtree(rows, ["staff", "admin", "recruiter"], operators)', 'subtree(rows, ["staff", "admin"], operators)'],
  ["the jobs status filter is ignored", "status filter: drafts only", "A10_ACCEPT_JOBS", jobs,
    "($1::text IS NULL OR j.status = $1)", "($1::text IS NULL OR true)"],
  ["the jobs request filter is ignored", "request filter: that request's jobs only", "A10_ACCEPT_JOBS", jobs,
    "($2::uuid IS NULL OR j.request_id = $2::uuid)", "($2::uuid IS NULL OR true)"],
  ["a shortlisted application offers Shortlist again", "after shortlisting: Reject only", "A10_ACCEPT_JOBS", jobPages,
    'a.status === "interested" ? action(a, "shortlist"', 'a.status !== "rejected" ? action(a, "shortlist"'],
  ["decisions queue no notice", "each decision queues the candidate's notice", "A10_ACCEPT_JOBS", jobs,
    'if (event)\n                await c.query("INSERT INTO recruit_outbox', 'if (false)\n                await c.query("INSERT INTO recruit_outbox'],
  ["any decision is allowed", "shortlisting a rejected application: refused", "A10_ACCEPT_JOBS", jobRules,
    'return (from === "interested" && (to === "shortlisted" || to === "rejected")) || (from === "shortlisted" && to === "rejected");', "return true;"],
  ["a refusal on the matches has a page of its own", "denied: owner matches gets the unknown-path bytes", "A10_ACCEPT_DENIED", matchPages,
    "byte for byte.\n        if (r.status === 404)\n            writeNotFound(req, res);", 'byte for byte.\n        if (r.status === 404)\n            write(404, "Matches", "<main>Not yours</main>");'],
  ["recruiters manage jobs", "denied: recruiter /recruit/staff/jobs status", "A10_ACCEPT_DENIED", jobRules,
    '(row.role === "staff" || row.role === "admin") && row.scope === "subtree"', '(row.role === "staff" || row.role === "admin" || row.role === "recruiter") && row.scope === "subtree"'],
  ["a self-scoped staff grant manages jobs", "denied: staffSelf /recruit/staff/jobs status", "A10_ACCEPT_DENIED", jobRules,
    '(row.role === "staff" || row.role === "admin") && row.scope === "subtree" && operators.includes(row.org_id)', '(row.role === "staff" || row.role === "admin") && operators.includes(row.org_id)'],
  ["a cross-site decision is taken", "cross-site shortlist status", "A10_ACCEPT_DENIED", jobPages,
    "if (!sameOrigin(req, origin)) {", "if (false) {"],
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
const control = await mutate(suite, "sessions.unknown = token();", 'throw new Error("control: setup fails");', () => run("A10_ACCEPT_JOBS"));
assert.notEqual(control.status, 0, "the broken setup fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken setup is reported as a hook failure");
assert.notEqual(verdict(control, "A10_ACCEPT_JOBS", "staff jobs: status"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing setup is not counted: ${verdict(control, "A10_ACCEPT_JOBS", "staff jobs: status").split("\n")[0]}\n`);

for (const [name, expected, pattern, file, from, to] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}: ${expected}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
process.stdout.write(`${mutations.length}/${mutations.length} recruit A-10 acceptance mutations killed\n`);

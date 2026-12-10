import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Recruit C-08 synthetic acceptance: a person's invitations, on the real gateway over PostgreSQL. Each mutation rewrites
// one built module in place, the named acceptance test must fail by its own assertion with the pinned message (the
// assertion this mutant targets, not any other), and the module is restored before the next.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the recruit C-08 acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const rules = built("packages/recruit/src/invitations.js");
const pipeline = built("packages/recruit/src/pipeline.js");
const pages = built("apps/gateway/src/recruit/invitations-http.js");
// What @studenthub/db resolves to.
const store = new URL("../dist/recruit/postgres-recruit-invitations-store.js", import.meta.url);
const suite = fileURLToPath(built("packages/db/test/postgres-recruit-invitations-acceptance.test.js"));
const mutations = [
  ["accepting adds the card at suggested", "accept: the person is on the pipeline at contacted", "C08_ACCEPT_ACCEPT", store,
    "VALUES($1::uuid, $2::uuid, $3::text, 'contacted')", "VALUES($1::uuid, $2::uuid, $3::text, 'suggested')"],
  ["the request does not start filling", "accept: the request is filling", "C08_ACCEPT_ACCEPT", pipeline,
    'return status === "open" ? "filling" : null;', "return null;"],
  ["the accept notice goes to the person", "accept: the inviter's notice is queued", "C08_ACCEPT_ACCEPT", rules,
    "recipient: recruiter ?? inviter", "recipient: person"],
  ["an accepted invitation can be declined", "after accepting: declining is refused", "C08_ACCEPT_ACCEPT", rules,
    '["seen", "accepted"], ["seen", "declined"],', '["seen", "accepted"], ["seen", "declined"], ["accepted", "declined"],'],
  ["declining adds a card", "decline: no pipeline card", "C08_ACCEPT_DECLINE", store,
    'if (to === "accepted") {', 'if (to === "accepted" || to === "declined") {'],
  ["a withdrawn invitation can be accepted", "withdrawn: accepting is refused", "C08_ACCEPT_DECLINE", rules,
    '["seen", "accepted"], ["seen", "declined"],', '["seen", "accepted"], ["seen", "declined"], ["withdrawn", "accepted"],'],
  ["anyone sees every invitation", "denied: other invitation page status", "C08_ACCEPT_DENIED", store,
    "WHERE i.person_principal_id = $1::text ORDER BY", "WHERE $1::text IS NOT NULL ORDER BY"],
  ["anyone answers another person's invitation", "denied: other seen status", "C08_ACCEPT_DENIED", store,
    'if (actor === "person" && invitation.person_principal_id !== principalId)', "if (false)"],
  ["anyone withdraws an invitation", "the company cannot withdraw it", "C08_ACCEPT_DENIED", store,
    'if (actor === "staff") {', "if (false) {"],
  ["a person without the candidate role is invited", "inviting a person without the candidate role: refused", "C08_ACCEPT_DENIED", store,
    "if (!this.options.candidateDecision(await this.#grants(c, personId, true)))", "if (false)"],
  ["a cross-site answer is taken", "cross-site accept status", "C08_ACCEPT_DENIED", pages,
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
const control = await mutate(suite, "sessions.unknown = token();", 'throw new Error("control: setup fails");', () => run("C08_ACCEPT_ACCEPT"));
assert.notEqual(control.status, 0, "the broken setup fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken setup is reported as a hook failure");
assert.notEqual(verdict(control, "C08_ACCEPT_ACCEPT", "accept: status"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing setup is not counted: ${verdict(control, "C08_ACCEPT_ACCEPT", "accept: status").split("\n")[0]}\n`);

for (const [name, expected, pattern, file, from, to] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}: ${expected}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
process.stdout.write(`${mutations.length}/${mutations.length} recruit C-08 acceptance mutations killed\n`);

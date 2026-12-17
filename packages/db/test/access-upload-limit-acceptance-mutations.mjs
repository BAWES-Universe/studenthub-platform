import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Access lane A8 synthetic acceptance, the upload limit (30 uploads per person per hour, counted apart from writes), on
// the real gateway over PostgreSQL. Each mutation rewrites one built module in place, the named acceptance test must fail
// by its own assertion with the pinned message (the assertion this mutant targets, not any other), and the module is
// restored before the next.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the access upload limit acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const gate = built("apps/gateway/src/access/abuse-gate.js");
const rules = built("packages/access/src/abuse.js");
const suite = fileURLToPath(built("packages/db/test/postgres-access-upload-limit-acceptance.test.js"));
const JOURNEYS = ["UPLOAD_ACCEPT_LIMIT", "UPLOAD_ACCEPT_LAST", "UPLOAD_ACCEPT_SEPARATE", "UPLOAD_ACCEPT_BEARER"];
const mutations = [
  ["the upload limit is 31", "this browser, a multipart form: status", "UPLOAD_ACCEPT_LIMIT", rules,
    "upload: Object.freeze({ max: 30, windowSeconds: 3600 }),", "upload: Object.freeze({ max: 31, windowSeconds: 3600 }),"],
  ["the upload limit is 29", "the 30th upload this hour: not limited", "UPLOAD_ACCEPT_LAST", rules,
    "upload: Object.freeze({ max: 30, windowSeconds: 3600 }),", "upload: Object.freeze({ max: 29, windowSeconds: 3600 }),"],
  ["a multipart form is not an upload", "this browser, a multipart form: status", "UPLOAD_ACCEPT_LIMIT", rules,
    '"multipart/form-data", ', ""],
  ["an image is not an upload", "this browser, an image: status", "UPLOAD_ACCEPT_LIMIT", rules,
    '|| type.startsWith("image/")', "|| false"],
  ["a PDF is not an upload", "this browser, a PDF: status", "UPLOAD_ACCEPT_LIMIT", rules,
    '"application/pdf"]', "]"],
  ["the JSON document upload is not an upload", "this browser, the JSON document upload: status", "UPLOAD_ACCEPT_LIMIT", rules,
    '"/organization-documents/upload", ', ""],
  ["uploads are charged to the write counter", "this browser, a multipart form: status", "UPLOAD_ACCEPT_LIMIT", gate,
    "ports.store.hit(charged, kind,", 'ports.store.hit(charged, "write",'],
  ["every write counts as an upload", "upload-limited: a form write is not limited (the route itself refuses the bad reason)", "UPLOAD_ACCEPT_SEPARATE", rules,
    '? "upload" : "write";', '? "upload" : "upload";'],
  ["the bearer session is not charged", "bearer alone: status", "UPLOAD_ACCEPT_BEARER", gate,
    "[bearerSession(req.headers.authorization), cookie]", "[cookie]"],
  ["only the cookie's person is charged", "limited bearer beside another's cookie: status", "UPLOAD_ACCEPT_BEARER", gate,
    "for (const charged of people)", "for (const charged of people.slice(-1))"],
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
assert.match(baseline.stdout, /^# pass 4$/m);
// Each journey passes on its own, unmutated, so no mutant is counted as killed for state an earlier journey left behind.
for (const journey of JOURNEYS) {
  const alone = run(journey);
  assert.deepEqual([alone.error, alone.signal, alone.status], [undefined, null, 0], `${journey} passes alone\n${alone.stdout}${alone.stderr}`);
  assert.match(alone.stdout, /^# pass 1$/m, `${journey} runs exactly one test alone`);
  process.stdout.write(`ALONE ${journey} passes on its own\n`);
}
// Harness check: a suite whose setup fails (before() throws) fails the named test as a hook failure. That must not
// count as a kill.
const control = await mutate(suite, 'await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));', 'throw new Error("control: setup fails");', () => run("UPLOAD_ACCEPT_BEARER"));
assert.notEqual(control.status, 0, "the broken setup fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken setup is reported as a hook failure");
assert.notEqual(verdict(control, "UPLOAD_ACCEPT_BEARER", "bearer alone: status"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing setup is not counted: ${verdict(control, "UPLOAD_ACCEPT_BEARER", "bearer alone: status").split("\n")[0]}\n`);

for (const [name, expected, pattern, file, from, to] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}: ${expected}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
process.stdout.write(`${mutations.length}/${mutations.length} access upload limit acceptance mutations killed\n`);

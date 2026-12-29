import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// U-02 synthetic acceptance: Universe sign-in on StudentHub's side, on the real gateway over PostgreSQL with the issuer
// answered in-process. Each mutation rewrites one built module in place, the named acceptance test must fail by its own
// assertion with the pinned message (the assertion this mutant targets, not any other), and the module is restored before
// the next.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the U-02 acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const application = built("apps/gateway/src/login-application.js");
const store = new URL("../dist/postgres-login-store.js", import.meta.url);
const suite = fileURLToPath(built("packages/db/test/postgres-access-sign-in-acceptance.test.js"));
// A returning subject is found twice: by the callback's lookup and again inside the store's identity creation (under an
// advisory lock), so no single mutant gives a returning subject a new person; the suite pins that outcome.
const mutations = [
  ["the code challenge is not the S256 hash of the verifier", "callback: status", "U02_ACCEPT_FIRST", application,
    'createHash("sha256").update(codeVerifier).digest("base64url")', 'createHash("sha256").update(codeVerifier).digest("hex")'],
  ["the session cookie is readable by scripts", "callback: a host-only, HttpOnly, Secure, Lax session cookie", "U02_ACCEPT_FIRST", application,
    "__Host-studenthub_session=${sessionId}; Path=/; HttpOnly; Secure; SameSite=Lax", "__Host-studenthub_session=${sessionId}; Path=/; Secure; SameSite=Lax"],
  ["any return URL is taken", "an unlisted return URL: status", "U02_ACCEPT_REJECTED", application,
    "if (!config.allowedReturnUrls.includes(request.returnTo) && !(request.maxAge !== undefined && (config.freshReturnUrls ?? []).includes(request.returnTo)))", "if (false)"],
  ["a callback from another browser is taken", "another browser: status", "U02_ACCEPT_REJECTED", application,
    "loginState.browserSessionId !== request.browserSessionId", "false"],
  ["the nonce is not checked", "a wrong nonce: status", "U02_ACCEPT_REJECTED", application,
    "if (claims.nonce !== expectedNonce)", "if (false)"],
  ["the audience is not checked", "a wrong audience: status", "U02_ACCEPT_REJECTED", application,
    "if (!audienceValid)", "if (false)"],
  ["an ES256 signature is not checked", "a token signed by another key: status", "U02_ACCEPT_REJECTED", application,
    'if (algorithm === "ES256") {', 'if (algorithm === "ES256") { return true;'],
  ["an expired token is taken", "an expired token: status", "U02_ACCEPT_REJECTED", application,
    "claims.exp < now - config.clockSkewSeconds", "false"],
  ["any subject is taken", "a subject that is not an email: status", "U02_ACCEPT_REJECTED", application,
    "if (!config.subjectPolicy(claims.sub))", "if (false)"],
  ["a login state can be used twice", "a replayed callback: status", "U02_ACCEPT_REPLAY", store,
    "DELETE FROM login_states WHERE state = $1", "UPDATE login_states SET state = state WHERE state = $1"],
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
// Harness check: a suite whose setup fails (before() throws) fails the named test as a hook failure. That must not
// count as a kill.
const control = await mutate(suite, "await pool.query(\"INSERT INTO principals(id,display_name,email) VALUES($1,'Existing Person',$2)\", [existing, `noor.${TAG}@universe.test.invalid`]);", 'throw new Error("control: setup fails");', () => run("U02_ACCEPT_FIRST"));
assert.notEqual(control.status, 0, "the broken setup fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken setup is reported as a hook failure");
assert.notEqual(verdict(control, "U02_ACCEPT_FIRST", "start: status"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing setup is not counted: ${verdict(control, "U02_ACCEPT_FIRST", "start: status").split("\n")[0]}\n`);

for (const [name, expected, pattern, file, from, to] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}: ${expected}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
process.stdout.write(`${mutations.length}/${mutations.length} U-02 acceptance mutations killed\n`);

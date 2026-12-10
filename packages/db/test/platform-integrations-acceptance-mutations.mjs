import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Mutation check for the A-27 platform integrations acceptance journey (postgres-platform-integrations-acceptance).
// Each mutation rewrites one built module in place, the named journey test must fail by its own assertion, and the
// module is restored before the next. This shows the journey would notice each fault; it is not release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the platform integrations acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const page = built("apps/gateway/src/platform/integrations-page.js");
const register = built("apps/gateway/src/platform/integration-register.js");
const suiteFile = built("packages/db/test/postgres-platform-integrations-acceptance.test.js");
const suite = fileURLToPath(suiteFile);
const OPERATOR_ADMIN = 'g.role === "admin" && DEFAULT_OPERATOR_ORG_IDS.includes(g.orgId)';
const mutations = [
  ["count waiting integrations as kept", "INTEGRATIONS_ACCEPT_NORMAL", page, "counts[entry.disposition]++;", 'counts[entry.disposition === "pending" ? "keep" : entry.disposition]++;'],
  ["drop the waiting warning from the register", "INTEGRATIONS_ACCEPT_NORMAL", page, 'const pending = c.pending === 0 ? "" :', 'const pending = true ? "" :'],
  ["show a waiting entry like any other plan", "INTEGRATIONS_ACCEPT_NORMAL", page, 'i.disposition === "pending" ? `<strong>', "false ? `<strong>"],
  ["show the wrong credential state", "INTEGRATIONS_ACCEPT_NORMAL", page, '"operator-check": "An operator checks it",', '"operator-check": "Rotate or revoke before the move",'],
  ["link every entry to the register instead of its page", "INTEGRATIONS_ACCEPT_NORMAL", page, 'href="${PLATFORM_INTEGRATIONS_PATH}/${encodeURIComponent(i.id)}"', 'href="${PLATFORM_INTEGRATIONS_PATH}"'],
  ["drift the shown register from the deploy register", "INTEGRATIONS_ACCEPT_NORMAL", register, '{ id: "INT-05", name: "AWS SQS event leg", rotationState: "operator-check", disposition: "pending",', '{ id: "INT-05", name: "AWS SQS event leg", rotationState: "operator-check", disposition: "keep",'],
  ["offer a form to change an entry", "INTEGRATIONS_ACCEPT_NORMAL", page, '<p><a class="text-link" href="${PLATFORM_INTEGRATIONS_PATH}">Back to integrations</a></p></main>', '<form method="post"><button>Change the plan</button></form><p><a class="text-link" href="${PLATFORM_INTEGRATIONS_PATH}">Back to integrations</a></p></main>'],
  ["drop the warning from a waiting entry's page", "INTEGRATIONS_ACCEPT_NORMAL", page, 'integration.disposition === "pending"\n        ? ', "false\n        ? "],
  ["let the register JSON be cached", "INTEGRATIONS_ACCEPT_NORMAL", page, 'response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", vary: "Accept" });\n    response.end(request.method === "HEAD" ? undefined : JSON.stringify({ status: "ok", ...view }));', 'response.writeHead(200, { "content-type": "application/json", vary: "Accept" });\n    response.end(request.method === "HEAD" ? undefined : JSON.stringify({ status: "ok", ...view }));'],
  ["send an entry's JSON without its status", "INTEGRATIONS_ACCEPT_NORMAL", page, 'JSON.stringify({ status: "ok", integration })', "JSON.stringify({ integration })"],
  ["let operator staff read the register", "INTEGRATIONS_ACCEPT_DENIED", page, OPERATOR_ADMIN, '(g.role === "admin" || g.role === "staff") && DEFAULT_OPERATOR_ORG_IDS.includes(g.orgId)'],
  ["let any organization's admin read the register", "INTEGRATIONS_ACCEPT_DENIED", page, OPERATOR_ADMIN, 'g.role === "admin"'],
  ["let any signed-in person read the register", "INTEGRATIONS_ACCEPT_DENIED", page, "                return null;\n            const counts", "                void 0;\n            const counts"],
  ["let a visitor with no session read the register", "INTEGRATIONS_ACCEPT_DENIED", page, "if (!session)\n                return null;", "if (!session)\n                return { counts: { keep: 0, replace: 0, drop: 0, pending: 0 }, integrations: [] };"],
  ["answer other methods like GET", "INTEGRATIONS_ACCEPT_DENIED", page, 'if (request.method !== "GET" && request.method !== "HEAD")\n        return false;', "if (false)\n        return false;"],
  ["serve an entry with a query string", "INTEGRATIONS_ACCEPT_DENIED", page, 'if ((request.url ?? "").includes("?"))\n            return false;', "if (false)\n            return false;"],
  ["match entry ids in any case", "INTEGRATIONS_ACCEPT_DENIED", page, "detailId = decodeURIComponent(detailSegment);", "detailId = decodeURIComponent(detailSegment).toUpperCase();"],
  ["show the register for an unknown entry", "INTEGRATIONS_ACCEPT_DENIED", page, "if (detailId !== undefined && !integration)\n        return false;", "if (false)\n        return false;"],
  ["answer a refused caller with 403 instead of not found", "INTEGRATIONS_ACCEPT_DENIED", page, "if (!view)\n        return false;", "if (!view) {\n        response.writeHead(403);\n        response.end();\n        return true;\n    }"],
  ["keep a person's grants after they are taken back", "INTEGRATIONS_ACCEPT_DENIED", page, "const grants = await deps.authz.listGrantsForPrincipal(session.personId);", "const cache = (globalThis.__integrationGrants ??= new Map());\n            const grants = cache.get(session.personId) ?? await deps.authz.listGrantsForPrincipal(session.personId);\n            cache.set(session.personId, grants);"],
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
  if (!new RegExp(`^not ok \\d+ - ${pattern} `).test(failed[0])) return `the failure is not ${pattern}: ${failed[0]}`;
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
// Harness check: a fixture that fails in setup (a session for a person who does not exist is refused, so before()
// throws) fails the named test as a hook failure. That must not count as a kill.
const control = await mutate(suiteFile, "await logins.sessions.put({ id: sessions[key], personId: who[key] });", "await logins.sessions.put({ id: sessions[key], personId: `${who[key]}-missing` });",
  () => run("INTEGRATIONS_ACCEPT_NORMAL"));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, "INTEGRATIONS_ACCEPT_NORMAL"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, "INTEGRATIONS_ACCEPT_NORMAL").split("\n")[0]}\n`);

for (const [name, pattern, file, from, to] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 2$/m, "the restored suite runs both tests");
process.stdout.write(`${mutations.length}/${mutations.length} platform integrations acceptance mutations killed\n`);

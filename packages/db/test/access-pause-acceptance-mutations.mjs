import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Access lane A6 synthetic acceptance: staff pause and resume a person's access, on the real gateway over PostgreSQL.
// Each mutation rewrites one built module in place, the named acceptance test must fail by assertion, and the module
// is restored before the next.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the access A6 acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
// The store as @studenthub/db resolves it.
const store = new URL("../dist/access/postgres-access-pauses-store.js", import.meta.url);
const decision = built("packages/access/src/account-pause.js");
const gateway = built("apps/gateway/src/access/admin-access.js");
const suite = fileURLToPath(built("packages/db/test/postgres-access-pause-acceptance.test.js"));
const mutations = [
  ["a pause leaves the person's sessions", "A6_ACCEPT_PAUSE", store, 'await client.query("DELETE FROM login_sessions WHERE person_id = $1", [target]);', ""],
  ["a pause leaves the person's roles", "A6_ACCEPT_PAUSE", store, 'await client.query("DELETE FROM grants WHERE principal_id = $1", [target]);', ""],
  ["a pause leaves the person's stores", "A6_ACCEPT_PAUSE", store,
    "WHERE principal_id = $1 AND revoked_at IS NULL RETURNING org_id, store_id", "WHERE false AND principal_id = $1 RETURNING org_id, store_id"],
  ["a resume gives no role back", "A6_ACCEPT_PAUSE", store, "suspended.filter((item) => liveOrgs.has(item.orgId))", "suspended.filter(() => false)"],
  ["a paused person can be paused again", "A6_ACCEPT_PAUSE", decision, 'if (request.action === "pause" && snapshot.paused)', "if (false)"],
  ["staff may pause StudentHub staff", "A6_ACCEPT_GUARDS", decision,
    "return !holdsOperatorRole(targetGrants, operatorOrgIds) || isOperatorAdmin(callerGrants, operatorOrgIds);", "return true;"],
  ["anyone signed in may pause", "A6_ACCEPT_DENIED", gateway, "if (!mayOpenAccessAdmin(callerGrants, ports.operatorOrgIds))\n        return false;", ""],
  ["a cross-site pause is accepted", "A6_ACCEPT_DENIED", gateway,
    'if (!origin || req.headers.origin !== origin || req.headers["sec-fetch-site"] === "cross-site") {\n            req.resume();\n            write(403, "Access", renderPauseRefusal(',
    'if (!origin) {\n            req.resume();\n            write(403, "Access", renderPauseRefusal('],
];
const run = (pattern) => spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1",
  ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite], { encoding: "utf8", timeout: 180_000 });
assert.equal(run().status, 0, "the unmutated suite passes");
for (const [name, pattern, file, from, to] of mutations) {
  const original = await readFile(file, "utf8");
  assert.equal(original.split(from).length - 1, 1, `mutation binds exactly once: ${name}`);
  try {
    await writeFile(file, original.replace(from, to));
    const result = run(pattern);
    const output = result.stdout + result.stderr;
    assert.notEqual(result.status, 0, `${name}: mutation survived\n${output}`);
    assert.match(output, new RegExp(`not ok \\d+ - ${pattern} `), `${name}: named test did not fail\n${output}`);
    assert.match(output, /AssertionError|ERR_ASSERTION/, `${name}: did not die by assertion\n${output}`);
    process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
  } finally {
    await writeFile(file, original);
  }
}
assert.equal(run().status, 0, "the restored suite passes");
process.stdout.write(`${mutations.length}/${mutations.length} access A6 acceptance mutations killed\n`);

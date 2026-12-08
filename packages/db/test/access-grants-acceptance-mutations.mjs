import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Access lane A1 synthetic acceptance: admins grant and revoke roles from the app, on the real gateway over
// PostgreSQL. Each mutation rewrites one built module in place, the named acceptance test must fail by assertion, and
// the module is restored before the next.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the access A1 acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const store = new URL("../dist/access/postgres-access-grants-store.js", import.meta.url);
const catalogue = built("packages/access/src/grant-catalogue.js");
const gateway = built("apps/gateway/src/access/admin-access.js");
const suite = fileURLToPath(built("packages/db/test/postgres-access-grants-acceptance.test.js"));
const mutations = [
  ["a revoke leaves the grant in place", "A1_ACCEPT_OPERATOR", store,
    'await client.query("DELETE FROM grants WHERE principal_id = $1 AND org_id = $2 AND role = $3", [request.targetPrincipalId, request.orgId, request.role]);', ""],
  ["the audit row records every change as a grant", "A1_ACCEPT_OPERATOR", store,
    'decision.after === null ? "revoke" : "grant", callerId, request.reason, input.tokenId', '"grant", callerId, request.reason, input.tokenId'],
  ["the audit row names no review token", "A1_ACCEPT_OPERATOR", store,
    'decision.after === null ? "revoke" : "grant", callerId, request.reason, input.tokenId]', 'decision.after === null ? "revoke" : "grant", callerId, request.reason, null]'],
  ["a used review token is accepted again", "A1_ACCEPT_OPERATOR", store,
    'if (used.rowCount) {\n                await client.query("ROLLBACK");\n                return { kind: "refused", reason: "token_already_used" };\n            }\n            const snapshot = await this.#snapshot(client, callerId, request, true);',
    'const snapshot = await this.#snapshot(client, callerId, request, true);'],
  ["staff may give StudentHub roles", "A1_ACCEPT_OPERATOR", catalogue, "if (!admin)\n            return Object.freeze([]);", "if (false)\n            return Object.freeze([]);"],
  ["staff may give a company role over its whole tree", "A1_ACCEPT_COMPANY", catalogue, 'admin ? ["self", "subtree"] : ["self"]', '["self", "subtree"]'],
  ["a person may change their own access", "A1_ACCEPT_COMPANY", built("packages/access/src/grant-change.js"),
    'if (request.targetPrincipalId === callerId)\n        return refuse("self_change");', ""],
  ["a cross-site post reaches the review", "A1_ACCEPT_DENIED", gateway,
    '"/admin/access/confirm"))\n        return false;\n    if (!origin || req.headers.origin !== origin || req.headers["sec-fetch-site"] === "cross-site") {',
    '"/admin/access/confirm"))\n        return false;\n    if (!origin) {'],
  ["anyone signed in may open Access", "A1_ACCEPT_DENIED", gateway, "if (!mayOpenAccessAdmin(callerGrants, ports.operatorOrgIds))\n        return false;", ""],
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
process.stdout.write(`${mutations.length}/${mutations.length} access A1 acceptance mutations killed\n`);

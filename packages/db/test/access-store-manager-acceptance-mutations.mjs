import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Access lane A4 synthetic acceptance: a store manager sees only their store, on the real gateway over PostgreSQL.
// Each mutation rewrites one built module in place, the named acceptance test must fail by assertion with the pinned
// message (the assertion this mutant targets, not any other), and the module is restored before the next.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the access A4 acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const storeAccess = built("packages/access/src/store-access.js");
const invitations = built("packages/access/src/invitations.js");
const suite = fileURLToPath(built("packages/db/test/postgres-access-store-manager-acceptance.test.js"));
const mutations = [
  ["a manager opens a sibling store", "sibling store: manager GET status", "A4_ACCEPT_NO_LEAK", storeAccess,
    ".find((row) => row.storeId === storeId)", ".find(() => true)"],
  ["removed store access still holds", "after removal: store page status", "A4_ACCEPT_ENDS", storeAccess,
    "row.revokedAt === null && row.storeStatus", "row.storeStatus"],
  ["a removed store still holds", "after the store is removed: store page status", "A4_ACCEPT_ENDS", storeAccess,
    'row.storeStatus === "active" && row.orgLive', "row.orgLive"],
  ["a deleted company's store still holds", "after the company is deleted: store page status", "A4_ACCEPT_ENDS", storeAccess,
    " && row.orgLive;", ";"],
  ["anyone signed in may open a company's Team page", "denied: recruiter GET", "A4_ACCEPT_DENIED", invitations,
    'return callerGrants.some((grant) => (grant.role === "staff" || grant.role === "admin") && grantCovers(grant, orgId, ancestors));', "return true;"],
  ["an invitation accepts any address", "wrong person accepting: status", "A4_ACCEPT_DENIED", invitations,
    'if (!emailMatches(snapshot.principalEmail, invitation.email))\n        return { kind: "wrong_address" };', ""],
  ["a cross-site invitation is accepted", "cross-site invite status", "A4_ACCEPT_DENIED", built("apps/gateway/src/access/company-team.js"),
    "if (!sameOrigin(req, web?.origin)) {", "if (false) {"],
];
const run = (pattern) => spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1",
  ...(pattern ? [`--test-name-pattern=^(A4_ACCEPT_INVITE|${pattern}) `] : []), suite], { encoding: "utf8", timeout: 180_000 });
assert.equal(run().status, 0, "the unmutated suite passes");
for (const [name, expected, pattern, file, from, to] of mutations) {
  const original = await readFile(file, "utf8");
  assert.equal(original.split(from).length - 1, 1, `mutation binds exactly once: ${name}`);
  try {
    await writeFile(file, original.replace(from, to));
    const result = run(pattern);
    const output = result.stdout + result.stderr;
    assert.notEqual(result.status, 0, `${name}: mutation survived\n${output}`);
    assert.match(output, new RegExp(`not ok \\d+ - ${pattern} `), `${name}: named test did not fail\n${output}`);
    assert.match(output, /AssertionError|ERR_ASSERTION/, `${name}: did not die by assertion\n${output}`);
    assert.ok(output.includes(expected), `${name}: failed somewhere other than "${expected}"\n${output}`);
    process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
  } finally {
    await writeFile(file, original);
  }
}
assert.equal(run().status, 0, "the restored suite passes");
process.stdout.write(`${mutations.length}/${mutations.length} access A4 acceptance mutations killed\n`);

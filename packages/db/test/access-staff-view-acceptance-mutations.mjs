import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Access lane A9 synthetic acceptance: staff view a person's account read-only, on the real gateway over PostgreSQL.
// Each mutation rewrites one built module in place, the named acceptance test must fail by assertion with the pinned
// message (the assertion this mutant targets, not any other), and the module is restored before the next.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the access A9 acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const handler = built("apps/gateway/src/access/staff-view.js");
const suite = fileURLToPath(built("packages/db/test/postgres-access-staff-view-acceptance.test.js"));
const mutations = [
  ["the view keeps the profile's forms", "nothing on the view can act", "A9_ACCEPT_VIEW", handler, '.replace(/<form\\b[\\s\\S]*?<\\/form>/gi, "")', ""],
  ["the view renders the staff member's own profile", "the view shows the target's own profile values", "A9_ACCEPT_VIEW", handler,
    "await ports.render(targetId)", "await ports.render(caller)"],
  ["the view keeps the profile's links", "the only link is the banner's way back", "A9_ACCEPT_VIEW", handler, '.replace(/<a\\b[^>]*>/gi, "<span>")', ""],
  ["the person is not told of the view", "the person sees the date of the view", "A9_ACCEPT_VIEW", built("apps/gateway/src/access/admin-access.js"),
    "ports.views ? ports.views.viewedOn(caller) : Promise.resolve([])", "Promise.resolve([])"],
  ["staff may view StudentHub staff", "staff are not offered a view of other StudentHub staff", "A9_ACCEPT_GUARDS", built("packages/access/src/staff-view.js"),
    "return mayPauseAccount(callerId, targetPrincipalId, callerGrants, targetGrants, operatorOrgIds);", "return callerId !== targetPrincipalId;"],
  ["anyone signed in may open the view", "denied: caller GET status", "A9_ACCEPT_DENIED", handler,
    "if (!mayOpenAccessAdmin(callerGrants, ports.operatorOrgIds))\n        return false;", ""],
  ["a cross-site start is accepted", "cross-site start status", "A9_ACCEPT_DENIED", handler,
    'if (!origin || req.headers.origin !== origin || req.headers["sec-fetch-site"] === "cross-site") {', "if (!origin) {"],
];
const run = (pattern) => spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1",
  ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite], { encoding: "utf8", timeout: 180_000 });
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
process.stdout.write(`${mutations.length}/${mutations.length} access A9 acceptance mutations killed\n`);

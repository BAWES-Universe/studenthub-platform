import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Access lane A-20: each read-only admin guard in packages/access is load-bearing.
// Each mutation rewrites one built module in place, the named test must fail
// by assertion, and the module is restored before the next.
const built = (name) => new URL(`../../../dist/packages/access/src/${name}`, import.meta.url);
const suites = ["operator-reader.test.js"].map((name) =>
  fileURLToPath(new URL(`../../../dist/packages/access/test/${name}`, import.meta.url)));
const mutations = [
  ["let a paused reader read", "A20_READER_NAMES",
    "return state.live && !state.paused;", "return state.live;"],
  ["allow a self change", "A20_READER_GUARDS",
    "if (request.targetPrincipalId === callerId)", "if (false)"],
  ["let operator staff give it", "A20_READER_GUARDS",
    '.filter((grant) => grant.role === "admin" && isGrantScope(grant.scope) && operatorOrgIds.includes(grant.orgId))',
    '.filter((grant) => (grant.role === "admin" || grant.role === "staff") && isGrantScope(grant.scope) && operatorOrgIds.includes(grant.orgId))'],
  ["let a company admin give it", "A20_READER_GUARDS",
    "&& isGrantScope(grant.scope) && operatorOrgIds.includes(grant.orgId))", "&& isGrantScope(grant.scope))"],
  ["accept any scope string", "A20_READER_GUARDS",
    '.filter((grant) => grant.role === "admin" && isGrantScope(grant.scope) &&', '.filter((grant) => grant.role === "admin" &&'],
  ["record at whichever operator organization came first", "A20_READER_GUARDS",
    ".map((grant) => grant.orgId)\n        .sort()[0];", ".map((grant) => grant.orgId)[0];"],
  ["skip the unknown person check", "A20_READER_GUARDS",
    'if (!snapshot.targetExists)\n        return refuse("unknown_person");', ""],
  ["give while paused", "A20_READER_GUARDS",
    'return snapshot.paused ? refuse("paused")', 'return false ? refuse("paused")'],
  ["give again what is held", "A20_READER_GUARDS",
    'if (snapshot.held)\n            return { kind: "unchanged" };', ""],
  ["revoke what is not held", "A20_READER_GUARDS",
    'return snapshot.held ? { kind: "apply", before: true, after: false, orgId } : refuse("not_held");',
    'return { kind: "apply", before: true, after: false, orgId };'],
  ["accept an altered change", "A20_READER_CONFIRM",
    "if (token.changeDigest !== operatorReaderDigest(input.request))", "if (false)"],
  ["accept another caller's token", "A20_READER_CONFIRM",
    "if (token.callerRef !== accessCallerRef(input.callerId))", "if (false)"],
  ["accept a forged mac", "A20_READER_CONFIRM",
    "if (expected.length !== given.length || !timingSafeEqual(expected, given))", "if (false)"],
  ["accept an expired token", "A20_READER_CONFIRM",
    "input.now.getTime() >= expires", "false"],
  ["accept a control character in the reason", "A20_READER_PARSE",
    "if (/[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f]/.test(trimmed))\n        return undefined;", ""],
  ["accept a short reason", "A20_READER_PARSE",
    "if (length < REASON_MIN || length > REASON_MAX)", "if (length > REASON_MAX)"],
  ["accept any person id", "A20_READER_PARSE",
    'if (typeof targetPrincipalId !== "string" || !ID.test(targetPrincipalId))', 'if (typeof targetPrincipalId !== "string")'],
  ["read the reader while the page is off", "A20_OPTIN_AUTHORITY",
    "const open = readers !== undefined && pages.has(page);", "const open = readers !== undefined;"],
  ["treat staff as read-only", "A20_OPTIN_AUTHORITY",
    "return open && !(await staff.isStaff(principalId)) && await reader(principalId);", "return open && await reader(principalId);"],
  ["accept an unknown page", "A20_OPTIN_PAGES",
    "if (!OPERATOR_READER_PAGES.includes(name))", "if (false)"],
];
const file = "operator-reader.js";
const run = (pattern) => spawnSync(process.execPath, ["--test", "--test-reporter=tap",
  ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), ...suites], { encoding: "utf8", timeout: 120_000 });
const original = await readFile(built(file), "utf8");
try {
  assert.equal(run().status, 0, "the unmutated suite passes");
  for (const [name, pattern, from, to] of mutations) {
    assert.equal(original.split(from).length - 1, 1, `mutation binds exactly once: ${name}`);
    await writeFile(built(file), original.replace(from, to));
    const result = run(pattern);
    const output = result.stdout + result.stderr;
    assert.notEqual(result.status, 0, `${name}: mutation survived\n${output}`);
    assert.match(output, new RegExp(`not ok \\d+ - ${pattern} `), `${name}: named test did not fail\n${output}`);
    assert.match(output, /AssertionError|ERR_ASSERTION/, `${name}: did not die by assertion\n${output}`);
    process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
    await writeFile(built(file), original);
  }
} finally {
  await writeFile(built(file), original);
}
assert.equal(run().status, 0, "the restored suite passes");
process.stdout.write(`${mutations.length}/${mutations.length} access A-20 read-only admin mutations killed\n`);

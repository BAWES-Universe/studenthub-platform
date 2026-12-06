import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Access lane A-20: the read-only admin Postgres change is one transaction that
// decides on what it read inside it, and the reader is live and unpaused only.
// Each mutation rewrites the built store in place, the named test must fail by
// assertion, and the module is restored before the next.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the access A-20 store mutations");
const store = new URL("../dist/access/postgres-access-grants-store.js", import.meta.url);
const suite = fileURLToPath(new URL("../../../dist/packages/db/test/postgres-operator-read-access.test.js", import.meta.url));
const mutations = [
  ["write the row before the event outside a transaction", "A20_STORE_ATOMIC",
    'await client.query("START TRANSACTION ISOLATION LEVEL READ COMMITTED");', 'await client.query("SELECT 1");'],
  ["record a revoke as a grant", "A20_STORE_ATOMIC",
    'reader.after ? "grant" : "revoke"', '"grant"'],
  ["count a revoked row as read-only admin", "A20_STORE_ATOMIC",
    "AND r.revoked_at IS NULL)", ")"],
  ["show a revoked row on the person page", "A20_STORE_ATOMIC",
    "WHERE r.principal_id = $1 AND r.revoked_at IS NULL`", "WHERE r.principal_id = $1`"],
  ["confirm over a change made meanwhile", "A20_STORE_GUARDS",
    "if (input.expectedHeld !== snapshot.held)", "if (false)"],
  ["ignore a pause made meanwhile", "A20_STORE_GUARDS",
    "paused: (paused.rowCount ?? 0) > 0", "paused: false"],
  ["let a paused reader read", "A20_OPENS_NOTHING",
    "\n          AND NOT EXISTS (SELECT 1 FROM account_pauses p WHERE p.principal_id = $1 AND p.resumed_at IS NULL) AS holds", " AS holds"],
];
const original = await readFile(store, "utf8");
const run = (pattern) => spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1",
  ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite], { encoding: "utf8", timeout: 120_000 });
try {
  assert.equal(run().status, 0, "the unmutated suite passes");
  for (const [name, pattern, from, to] of mutations) {
    assert.equal(original.split(from).length - 1, 1, `mutation binds exactly once: ${name}`);
    await writeFile(store, original.replace(from, to));
    const result = run(pattern);
    const output = result.stdout + result.stderr;
    assert.notEqual(result.status, 0, `${name}: mutation survived\n${output}`);
    assert.match(output, new RegExp(`not ok \\d+ - ${pattern} `), `${name}: named test did not fail\n${output}`);
    assert.match(output, /AssertionError|ERR_ASSERTION/, `${name}: did not die by assertion\n${output}`);
    process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
    await writeFile(store, original);
  }
} finally {
  await writeFile(store, original);
}
assert.equal(run().status, 0, "the restored suite passes");
process.stdout.write(`${mutations.length}/${mutations.length} access A-20 store Postgres mutations killed\n`);

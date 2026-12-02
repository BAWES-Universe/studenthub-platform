import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// A-02 slice 2: only operator staff and admin merge and restore; a merge refuses a paused
// destination, a chain, a source with a current or future assignment, and crossing merges;
// it moves no history; the pause hook rolls the pause back on a refusal; restore resumes
// only the pause of the merge the staff member saw.
// Each mutation rewrites the built store in place, the named test must fail by assertion,
// and the store is restored.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the A-02 merge mutations");
const store = new URL("../dist/access/postgres-person-merge-store.js", import.meta.url);
const pauses = new URL("../dist/access/postgres-access-pauses-store.js", import.meta.url);
const suite = fileURLToPath(new URL("../../../dist/packages/db/test/postgres-person-merge.test.js", import.meta.url));
const mutations = [
  ["let anyone read merges", "A02M_REFUSE", "if (this.options.staffDecision(grants) && exists) {", "if (exists) {"],
  ["merge into a paused destination", "A02M_REFUSE", "AND resumed_at IS NULL\", [destinationId])).rowCount)", "AND false\", [destinationId])).rowCount)"],
  ["let an open assignment through", "A02M_REFUSE", "AND (end_date IS NULL OR end_date >=", "AND (end_date >="],
  ["block on an ended assignment", "A02M_REFUSE", "AND (end_date IS NULL OR end_date >= (clock_timestamp() AT TIME ZONE 'Asia/Kuwait')::date)", "AND true"],
  ["merge an account others are merged into", "A02M_CHAIN", "LIMIT 1`, [sourceId])).rowCount)\n                    return \"source_is_destination\"", "LIMIT 1`, [sourceId])).rowCount && false)\n                    return \"source_is_destination\""],
  ["keep a restored merge blocking", "A02M_CHAIN", "WHERE m.destination_principal_id = $1::text AND a.resumed_at IS NULL LIMIT 1", "WHERE m.destination_principal_id = $1::text LIMIT 1"],
  ["move the source's history onto the destination", "A02M_HISTORY", "await c.query(\"INSERT INTO person_merges", "await c.query(\"UPDATE pay_contracts SET candidate_principal_id = $2 WHERE candidate_principal_id = $1\", [sourceId, destinationId]);\n                await c.query(\"INSERT INTO person_merges"],
  ["leave the destination unlocked", "A02M_CROSS", "await c.query(\"SELECT pg_advisory_xact_lock(hashtextextended($1, $2))\", [destinationId, PRINCIPAL_LOCK_KEY]);", ""],
  ["let a deadlock reach the caller as an error", "A02M_CROSS", "?.code === \"40P01\")", "?.code === \"never\")"],
  ["restore whichever merge owns the pause", "A02M_STALE", "if (owner.id !== mergeId)\n                    return \"stale_merge\";", ""],
  ["restore a pause no merge made", "A02M_RESTORE", "if (!owner)\n                    return \"not_merged\";", "if (!owner)\n                    return undefined;"],
  ["read a resumed merge as live", "A02M_RESTORE", "r.resumed ? \"resumed\"", "false ? \"resumed\""],
  ["commit a pause the hook refused", "A02M_REFUSE", "await input.within?.(client, pauseId);\n                if (refusedWithin !== undefined)", "await input.within?.(client, pauseId);\n                if (false)", pauses],
  ["commit a resume the hook refused", "A02M_RESTORE", "await input.within?.(client, pause.id);\n            if (refusedWithin !== undefined)", "await input.within?.(client, pause.id);\n            if (false)", pauses],
];
const originals = new Map([[store.href, await readFile(store, "utf8")], [pauses.href, await readFile(pauses, "utf8")]]);
const run = (pattern) => spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1",
  ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite], { encoding: "utf8", timeout: 120_000 });
const restore = () => Promise.all([...originals].map(([href, text]) => writeFile(new URL(href), text)));
try {
  assert.equal(run().status, 0, "the unmutated suite passes");
  for (const [name, pattern, from, to, file = store] of mutations) {
    const original = originals.get(file.href);
    assert.equal(original.split(from).length - 1, 1, `mutation binds exactly once: ${name}`);
    await writeFile(file, original.replace(from, to));
    const result = run(pattern);
    const output = result.stdout + result.stderr;
    assert.notEqual(result.status, 0, `${name}: mutation survived\n${output}`);
    assert.match(output, new RegExp(`not ok \\d+ - ${pattern} `), `${name}: named test did not fail\n${output}`);
    assert.match(output, /AssertionError|ERR_ASSERTION/, `${name}: did not die by assertion\n${output}`);
    process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
    await restore();
  }
} finally {
  await restore();
}
assert.equal(run().status, 0, "the restored suite passes");
process.stdout.write(`${mutations.length}/${mutations.length} A-02 merge Postgres mutations killed\n`);

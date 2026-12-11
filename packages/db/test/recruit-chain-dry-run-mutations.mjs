import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Recruit import chain dry run (postgres-import-recruit-chain-dry-run). Each mutation rewrites one built module in
// place (the import store or a read-only planner), the named journey must fail by its own assertion with the pinned
// message (the assertion this mutant targets, not any other), and the module is restored before the next.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the recruit chain dry run mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const planner = (slice) => built(`tools/legacy-import/src/recruit-${slice}.js`);
// What @studenthub/db resolves to.
const store = new URL("../dist/recruit/import-store.js", import.meta.url);
const suiteUrl = built("packages/db/test/postgres-import-recruit-chain-dry-run.test.js");
const suite = fileURLToPath(suiteUrl);
const DRY = "RECRUIT_CHAIN_DRY_RUN", HELD = "RECRUIT_CHAIN_HELD";
const CONFLICT_CHECK = (table, key) => [`"SELECT legacy_digest FROM ${table} WHERE ${key} = $1", [row.legacyUuid]);\n                if (held[0]) {\n                    if (held[0].legacy_digest === row.digest)`];
const PARENT_HELD = "the store refuses children on a parent it holds";
// [name, expected assertion message, journey, file, [[from, to], ...]]
const mutations = [
  // The clean run and its replay.
  ["a replay counts an unchanged request as a conflict", "replay: every row unchanged, nothing written", DRY, store,
    [[CONFLICT_CHECK("recruit_requests", "legacy_request_uuid")[0], CONFLICT_CHECK("recruit_requests", "legacy_request_uuid")[0].replace("if (held[0].legacy_digest === row.digest)", "if (false)")]]],
  ["a full-timer suggestion loses its accepted full-timer", "every slice planned whole, with no issue", DRY, planner("suggestions"),
    [["fulltimers: new Map(fulltimers.map((f) => [f.legacyUuid, f.digest]))", "fulltimers: new Map()"]]],
  ["ticks lose their accepted steps", "every slice planned whole, with no issue", DRY, planner("checklist"),
    [["return new Map(steps.map((s) => [s.legacyUuid, s.digest]));", "return new Map();"]]],
  ["an imported invitation is sent", "nothing sent, announced or logged: public.recruit_outbox", DRY, store,
    [["row.createdAt, row.seenAt, row.answeredAt]);", "row.createdAt, row.seenAt, row.answeredAt]);\n                    await client.query(\"INSERT INTO recruit_outbox(kind, recipient_principal_id, request_id, subject_id, dedupe_key) VALUES('invitation.sent', $1, $2, gen_random_uuid(), $3)\", [row.principalId, request.id, `mut:${row.legacyUuid}`]);"]]],
  ["importing suggestions moves native cards", "native request status and native card stage unchanged", DRY, store,
    [["await client.query(`SELECT pg_advisory_xact_lock(k) FROM (SELECT DISTINCT hashtextextended('recruit_pipeline_cards:'",
      "await client.query(\"UPDATE recruit_pipeline_cards SET stage = 'interviewing' WHERE legacy_suggestion_uuid IS NULL\");\n            await client.query(`SELECT pg_advisory_xact_lock(k) FROM (SELECT DISTINCT hashtextextended('recruit_pipeline_cards:'"]]],
  // A changed parent, a changed child, and the store's own line.
  ["a changed request is taken as unchanged", "R1 is held as a conflict carrying both digests", HELD, store,
    [[CONFLICT_CHECK("recruit_requests", "legacy_request_uuid")[0], CONFLICT_CHECK("recruit_requests", "legacy_request_uuid")[0].replace("if (held[0].legacy_digest === row.digest)", "if (true)")]]],
  ["a changed interview is taken as unchanged", "R2's changed interview is held as a conflict", HELD, store,
    [[CONFLICT_CHECK("recruit_interviews", "legacy_interview_uuid")[0], CONFLICT_CHECK("recruit_interviews", "legacy_interview_uuid")[0].replace("if (held[0].legacy_digest === row.digest)", "if (true)")]]],
  ["the suggestion planner plans past an unaccepted request", "every R1 child is held by its planner, down the chain", HELD, planner("suggestions"),
    [["if (!requestUuid || !requestDigest)\n            return \"no_request\";", "if (!requestUuid)\n            return \"no_request\";"]]],
  ["the job planner plans past an unaccepted request", "every R1 child is held by its planner, down the chain", HELD, planner("jobs"),
    [["if (!requestUuid || !requestDigest)\n            return report(ref, \"no_request\");", "if (!requestUuid)\n            return report(ref, \"no_request\");"]]],
  ["the interest planner plans past an unaccepted job", "every R1 child is held by its planner, down the chain", HELD, planner("jobs"),
    [["if (!jobUuid || !jobDigest)\n            return \"no_job\";", "if (!jobUuid)\n            return \"no_job\";"]]],
  ["the tick planner plans past an unaccepted request", "every R1 child is held by its planner, down the chain", HELD, planner("checklist-ticks"),
    [["if (requestDigest === undefined)\n            return report(ref, \"unresolved_request\");", "if (false)\n            return report(ref, \"unresolved_request\");"]]],
  ["suggestion reconciliation forgets reported children", "reported first-run children are kept and held: suggestions", HELD, store,
    [["const held = sorted([...r].filter((u) => stored.has(u)));\n        const extra = sorted([...stored.keys()].filter((u) => !p.has(u) && !r.has(u)));\n        const receipted = [...p.values()].filter((row) => stored.get(row.legacyUuid)?.digest === row.digest);\n        const edited = sorted(receipted.filter((row) => !sameCard(",
      "const held = [];\n        const extra = sorted([...stored.keys()].filter((u) => !p.has(u) && !r.has(u)));\n        const receipted = [...p.values()].filter((row) => stored.get(row.legacyUuid)?.digest === row.digest);\n        const edited = sorted(receipted.filter((row) => !sameCard("]]],
  ["the store takes a suggestion on a held request", PARENT_HELD, HELD, store,
    [["if (request.legacy_digest !== row.requestDigest) {\n                    refused.push({ legacyUuid: row.legacyUuid, code: \"request_not_accepted\" });\n                    continue;\n                }\n                let person = null, fulltimer = null;",
      "if (false) {\n                    refused.push({ legacyUuid: row.legacyUuid, code: \"request_not_accepted\" });\n                    continue;\n                }\n                let person = null, fulltimer = null;"]]],
  ["the store takes a job on a held request", PARENT_HELD, HELD, store,
    [["if (request.legacy_digest !== row.requestDigest)\n                return \"request_not_accepted\";\n            await client.query(`INSERT INTO recruit_jobs(",
      "if (false)\n                return \"request_not_accepted\";\n            await client.query(`INSERT INTO recruit_jobs("]]],
  ["the store takes a tick on a held request", PARENT_HELD, HELD, store,
    [["if (request.legacy_digest !== row.requestDigest)\n                return \"request_not_accepted\";\n            const step =",
      "if (false)\n                return \"request_not_accepted\";\n            const step ="]]],
  ["a suggestion receipt names its refs", "a receipt carries a ref, a name or a text", HELD, planner("suggestions"),
    [["issues[i.code] = (issues[i.code] ?? 0) + 1;", "issues[i.legacyRef] = (issues[i.legacyRef] ?? 0) + 1;"]]],
  // Stories (S1): on the accepted card and its own request only, opaque, never sent.
  ["an imported story is sent", "nothing sent, announced or logged: public.recruit_outbox", DRY, store,
    [["await client.query(`INSERT INTO recruit_legacy_stories(",
      "await client.query(\"INSERT INTO recruit_outbox(kind, recipient_principal_id, request_id, subject_id, dedupe_key) VALUES('invitation.sent', (SELECT id FROM principals ORDER BY id LIMIT 1), $1, gen_random_uuid(), $2)\", [card.request_id, `mut:${row.legacyUuid}`]);\n            await client.query(`INSERT INTO recruit_legacy_stories("]]],
  ["the story planner plans past an unaccepted card", "every R1 child is held by its planner, down the chain", HELD, planner("stories"),
    [["const card = cards.get(cardUuid);\n        if (!card)\n            return report(legacyRef, \"unresolved_card\");",
      "const card = cards.get(cardUuid) ?? { digest: \"0\".repeat(64), requestUuid: String(row.request_uuid), requestDigest: requests.get(String(row.request_uuid)) };\n        if (!card)\n            return report(legacyRef, \"unresolved_card\");"]]],
  ["a changed story is taken as unchanged", "R2's changed story is held as a conflict", HELD, planner("stories"),
    [["digestOf({ revision: RECRUIT_STORY_REVISION, ...base })", "digestOf({ revision: RECRUIT_STORY_REVISION, ...base, legacyStatus: 0 })"]]],
  ["story reconciliation forgets reported stories", "reported first-run children are kept and held: stories", HELD, store,
    [["return this.#reconcile(planned, reported, rows, sameStory);", "return this.#reconcile(planned, [], rows, sameStory);"]]],
  ["the store takes a story on an unaccepted card", PARENT_HELD, HELD, store,
    [["if (card.legacy_digest !== row.cardDigest)\n                return \"card_not_accepted\";", "if (false)\n                return \"card_not_accepted\";"]]],
  ["a story receipt names its refs", "a receipt carries a ref, a name or a text", HELD, planner("stories"),
    [["issues[i.code] = (issues[i.code] ?? 0) + 1;", "issues[i.legacyRef] = (issues[i.legacyRef] ?? 0) + 1;"]]],
];
const run = (pattern) => spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1",
  ...(pattern ? [`--test-name-pattern=^${pattern}:`] : []), suite], { encoding: "utf8", timeout: 300_000 });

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
  if (!new RegExp(`^not ok \\d+ - ${pattern}:`).test(failed[0])) return `the failure is not ${pattern}: ${failed[0]}`;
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
async function mutate(file, edits, work) {
  const original = await readFile(file, "utf8");
  let changed = original;
  for (const [from, to] of edits) {
    assert.equal(changed.split(from).length - 1, 1, `mutation binds exactly once: ${from}`);
    changed = changed.replace(from, () => to);
  }
  try { await writeFile(file, changed); return await work(); } finally { await writeFile(file, original); }
}

const baseline = run();
assert.deepEqual([baseline.error, baseline.signal, baseline.status], [undefined, null, 0], `the unmutated suite passes\n${baseline.stdout}${baseline.stderr}`);
assert.match(baseline.stdout, /^# pass 2$/m);
// Each journey must pass on its own, unmutated, exactly as the mutants run it (filtered by name). Otherwise a journey
// that depends on another test's leftovers would fail by itself and every mutant scored against it would count as a
// kill for the wrong reason.
for (const pattern of [...new Set(mutations.map(([, , p]) => p))]) {
  const alone = run(pattern);
  assert.deepEqual([alone.error, alone.signal, alone.status], [undefined, null, 0], `${pattern} passes alone, unmutated\n${alone.stdout}${alone.stderr}`);
  assert.match(alone.stdout, /^# pass 1$/m, `${pattern} runs alone as exactly one passing test`);
  assert.match(alone.stdout, /^# fail 0$/m, `${pattern} has no failure alone`);
  assert.match(alone.stdout, new RegExp(`^ok \\d+ - ${pattern}:`, "m"), `the passing test is ${pattern}`);
  process.stdout.write(`ALONE ${pattern} passes unmutated\n`);
}
// Harness check: a world that fails to set up (the operator org cannot be made) fails the named journey with a plain
// error, not an assertion. That must not count as a kill.
const control = await mutate(suiteUrl, [['await authz.upsertOrganization(createOrganization({ id: ops, name: "Operator" }));', 'throw new Error("control: setup fails");']],
  () => run(DRY));
assert.notEqual(control.status, 0, "the broken setup fails the run");
assert.match(control.stdout, /control: setup fails/, "the broken setup is what failed");
assert.notEqual(verdict(control, DRY, "every slice planned whole"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing setup is not counted: ${verdict(control, DRY, "every slice planned whole").split("\n")[0]}\n`);

for (const [name, expected, pattern, file, edits] of mutations) {
  const result = await mutate(file, edits, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}: ${expected}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 2$/m, "the restored suite runs both journeys");
process.stdout.write(`${mutations.length}/${mutations.length} recruit chain dry run mutations killed\n`);

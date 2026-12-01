// A-02 slice 2: merging and restoring a person open only for operator staff and admin,
// take same-origin forms only, check the destination id and write as the session's own
// person. Mutants run on a copy.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const root = mkdtempSync(join(process.cwd(), ".person-merge-mutations-"));
try {
  cpSync("dist", join(root, "dist"), { recursive: true });
  cpSync("packages/db/dist", join(root, "packages/db/dist"), { recursive: true });
  const run = (pattern) => spawnSync(process.execPath,
    ["--test", "--experimental-test-isolation=none", "--test-reporter=tap", `--test-name-pattern=^${pattern}`, join(root, "dist/apps/gateway/test/person-merge.test.js")],
    { encoding: "utf8", timeout: 60_000 });
  const page = "dist/apps/gateway/src/person-merge.js";
  const ui = "dist/apps/gateway/src/web-ui.js";
  const mutants = [
    ["skip the People gate for non-staff", page, "if (result.status !== 200)\n        return { kind: \"status\", status: result.status };", "if (result.status === 401)\n        return { kind: \"status\", status: result.status };", "A02M_DENY"],
    ["write as the person instead of the session", page, "actorId: actor.personId", "actorId: person.principalId", "A02M_MERGE"],
    ["accept another origin", page, "ctx.request.headers.origin !== origin ||", "", "A02M_DENY"],
    ["accept a cross-site form", page, " || ctx.request.headers[\"sec-fetch-site\"] === \"cross-site\"", "", "A02M_DENY"],
    ["accept any query on the page", page, "const queryOk = url.search === \"\" ||", "const queryOk = true ||", "A02M_DENY"],
    ["accept a query on a form", page, "if (url.search !== \"\") {", "if (false) {", "A02M_DENY"],
    ["pass any destination to the store", page, "destination && PERSON_ID.test(destination)", "destination !== undefined", "A02M_MERGE"],
    ["keep surrounding spaces", page, "body.destination?.trim()", "body.destination", "A02M_MERGE"],
    ["let restore take other fields", page, "restore ? [\"merge\"] : [\"destination\"]", "[\"merge\", \"destination\", \"x\"]", "A02M_RESTORE"],
    ["restore without a valid merge id", page, "(restore && !UUID.test(body.merge ?? \"\"))", "false", "A02M_RESTORE"],
    ["leave the merge id off the restore form", page, "<input type=\"hidden\" name=\"merge\" value=\"${esc(live.mergeId)}\">", "", "A02M_STALE"],
    ["show a stale restore as unknown", page, "  stale_merge: [409,", "  stale_merge_x: [409,", "A02M_STALE"],
    ["show every refusal as one message", page, "REFUSED[outcome.reason] ??", "undefined ??", "A02M_REFUSED"],
    ["offer a second merge while merged", page, "const live = merges.into.find((m) => m.state === \"live\");", "const live = undefined;", "A02M_MERGE"],
    ["show the name unescaped", page, "<h1>Merge or restore ${esc(person.name)}</h1>", "<h1>Merge or restore ${person.name}</h1>", "A02M_PAGE"],
    ["drop who restored it", page, "m.state === \"undone\" ? `. Restored by", "false ? `. Restored by", "A02M_PAGE"],
    ["leave the page unlinked from the person page", ui, "login.personMerge !== undefined ?", "false ?", "A02M_PAGE"],
  ];
  for (const pattern of new Set(mutants.map((mutant) => mutant[4]))) assert.equal(run(pattern).status, 0, `baseline ${pattern}`);
  for (const [name, relative, from, to, pattern] of mutants) {
    const file = join(root, relative);
    const original = readFileSync(file, "utf8");
    assert.equal(original.split(from).length - 1, 1, `${name}: unique compiled anchor`);
    writeFileSync(file, original.replace(from, to));
    const result = run(pattern);
    assert.equal(result.status, 1, `${name}: mutant survived\n${result.stdout}${result.stderr}`);
    assert.ok(result.stdout.split("\n").some((line) => line.startsWith("not ok ") && line.includes(pattern)),
      `${name}: ${pattern} did not fail\n${result.stdout}${result.stderr}`);
    assert.ok(result.stdout.includes("ERR_ASSERTION"), `${name}: failure was not an assertion\n${result.stdout}${result.stderr}`);
    writeFileSync(file, original);
    console.log(`KILLED: ${name}`);
  }
  console.log(`${mutants.length}/${mutants.length} A-02 person merge mutations killed`);
} finally {
  rmSync(root, { recursive: true, force: true });
}

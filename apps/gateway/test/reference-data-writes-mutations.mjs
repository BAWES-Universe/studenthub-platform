// A-07: reference data changes open only for operator staff and admin, review exactly
// what confirm writes, refuse a stale review, and check the origin first. Mutants run on a copy.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const root = mkdtempSync(join(process.cwd(), ".reference-writes-mutations-"));
try {
  cpSync("dist", join(root, "dist"), { recursive: true });
  cpSync("packages/db/dist", join(root, "packages/db/dist"), { recursive: true });
  const run = (pattern) => spawnSync(process.execPath,
    ["--test", "--experimental-test-isolation=none", "--test-reporter=tap", `--test-name-pattern=^${pattern}`, join(root, "dist/apps/gateway/test/reference-data-writes.test.js")],
    { encoding: "utf8", timeout: 60_000 });
  const page = "dist/apps/gateway/src/reference-data-page.js";
  const mutants = [
    ["write for staff at any organization", "(context.role === \"staff\" || context.role === \"admin\") && DEFAULT_OPERATOR_ORG_IDS.includes(context.orgId)", "(context.role === \"staff\" || context.role === \"admin\")", "REFW_ACCESS"],
    ["write as staff when the person is admin", 'contexts.find((context) => context.role === "admin") ?? contexts[0]', "contexts[0]", "REFW_FLOW"],
    ["write under another reference", 'createHash("sha256").update(record.personId)', 'createHash("sha256").update("someone")', "REFW_FLOW"],
    ["refuse with a page other than the unknown path", "writeNotFound(ctx.request, ctx.response);", "ctx.writeHtml(ctx.response, 404, ctx.renderError(404, ctx.login));", "REFW_ACCESS"],
    ["review an unknown entry", "if (change.id && !current)", "if (false)", "REFW_ACCESS"],
    ["confirm a stale review", "if (!current || current.updatedAt !== change.seen)", "if (!current)", "REFW_CONFLICT"],
    ["accept a repeated field", "if (keys.length !== new Set(keys).size || keys.some", "if (keys.some", "REFW_GUARDS"],
    ["accept another origin", "ctx.request.headers.origin !== origin ||", "", "REFW_GUARDS"],
    ["keep an empty code", "...(code ? { code } : {})", "code", "REFW_FLOW"],
    ["offer forms with no writer", "const forms = !removed && writes", "const forms = !removed", "REFW_PAGES"],
    ["offer forms on a removed entry", "const forms = !removed && writes", "const forms = writes", "REFW_FLOW"],
  ];
  for (const pattern of new Set(mutants.map((mutant) => mutant[3]))) assert.equal(run(pattern).status, 0, `baseline ${pattern}`);
  for (const [name, from, to, pattern] of mutants) {
    const file = join(root, page);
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
  console.log(`${mutants.length}/${mutants.length} A-07 reference data write mutations killed`);
} finally {
  rmSync(root, { recursive: true, force: true });
}

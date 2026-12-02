// A-07: reference data changes open only for operator staff and admin, confirm writes only the
// review the server signed for that person, session and catalogue, the reviewed version is enforced
// in the write, an add is written once, and the origin is checked first. Mutants run on a copy.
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
    ["write under another reference", "sha256(record.personId)", 'sha256("someone")', "REFW_FLOW"],
    ["refuse with a page other than the unknown path", "writeNotFound(ctx.request, ctx.response);", "ctx.writeHtml(ctx.response, 404, ctx.renderError(404, ctx.login));", "REFW_ACCESS"],
    ["review an unknown entry", "if (change.id && !current)", "if (false)", "REFW_ACCESS"],
    ["change without the reviewed version", "await ctx.catalogue.update(who, type, intent.id, input, { expectedUpdatedAt: intent.seen });", "await ctx.catalogue.update(who, type, intent.id, input);", "REFW_RACE"],
    ["remove without the reviewed version", "await ctx.catalogue.remove(who, type, intent.id, { expectedUpdatedAt: intent.seen });", "await ctx.catalogue.remove(who, type, intent.id);", "REFW_RACE"],
    ["add under a fresh id each time", "{ id: intent.addId }", "{}", "REFW_CONFLICT"],
    ["answer a repeated add as a name clash", 'if (intent.action === "add" && await ctx.catalogue.resolveHistorical(type, intent.addId))', "if (false)", "REFW_CONFLICT"],
    ["accept an unsigned or altered review", "if (expected.length !== given.length || !timingSafeEqual(expected, given))", "if (false)", "REFW_BINDING"],
    ["accept another person's review", "intent.actor === who.principalRef && ", "", "REFW_BINDING"],
    ["accept a review from another session", "intent.session === sha256(session) && ", "", "REFW_BINDING"],
    ["accept a review for another catalogue", "intent.type === type && ", "", "REFW_BINDING"],
    ["accept an expired review", "intent.exp > now", "intent.exp > 0", "REFW_BINDING"],
    ["accept client fields beside the review", 'return keys.length === 1 && keys[0] === "intent"', 'return keys[0] === "intent"', "REFW_GUARDS"],
    ["decode each body chunk on its own", 'Buffer.concat(chunks).toString("utf8")', 'chunks.map(String).join("")', "REFW_GUARDS"],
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

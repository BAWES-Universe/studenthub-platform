// Mutation checks for SHU-873. Mutants are sibling copies of the freshly
// built module and are loaded through swap-module; dist itself is untouched.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const dist = new URL("../../../dist/apps/gateway/", import.meta.url);
const source = new URL("src/access/company-team.js", dist);
const suite = fileURLToPath(new URL("test/company-team-member.test.js", dist));
const hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;

// [mutant, test prefix, assertion message, needle, replacement]
const cases = [
  ["serve the first member", "TEAMMEM_INHERITS", "TEAMMEM_INHERITS selects the requested principal",
    "function renderTeamMember(view, principalId) {\n    const held = view.members.filter((member) => member.principalId === principalId);",
    "function renderTeamMember(view, principalId) {\n    const held = view.members.filter(() => true);"],
  ["do not escape the member name", "TEAMMEM_SHOW", "TEAMMEM_SHOW escapes the display name in the heading",
    '<h1>${e(name(first))}<span class="accent">', '<h1>${name(first)}<span class="accent">'],
  ["show a remove link on detail", "TEAMMEM_READONLY", "TEAMMEM_READONLY detail has no remove link or form",
    '<ul>${roles}</ul><p><a class="text-link"', '<ul>${roles}</ul><a href="/remove">Remove from team</a><p><a class="text-link"'],
  ["show only the first role", "TEAMMEM_SHOW", "TEAMMEM_SHOW renders both roles in answer order",
    "const roles = held.map((member) => `<li>", "const roles = held.slice(0, 1).map((member) => `<li>"],
  ["serve when team denies", "TEAMMEM_DENY", "TEAMMEM_DENY recruiter status",
    "const view = await ports.team.team(principalId, orgId);\n        if (!view) {\n            req.resume();\n            return false;\n        }\n        const page = renderTeamMember(view, targetId);",
    "const view = await ports.team.team(principalId, orgId);\n        if (false) {\n            req.resume();\n            return false;\n        }\n        const page = renderTeamMember(view, targetId);"],
];

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function run(prefix, swaps) {
  const register = `import{register}from"node:module";register(${JSON.stringify(hook)},{data:${JSON.stringify(swaps)}});`;
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(register)}`, "--test", "--test-reporter=tap", `--test-name-pattern=^${escape(prefix)} `, suite],
    { encoding: "utf8", timeout: 60000 });
  assert.equal(result.error, undefined, `${prefix} runner must execute`);
  return { ...result, output: result.stdout + result.stderr };
}

function namedFailure(output, prefix) {
  const start = output.search(new RegExp(`\\nnot ok \\d+ - ${escape(prefix)}`));
  assert.notEqual(start, -1, `${prefix}: its named test fails`);
  const next = output.indexOf("\n# Subtest:", start + 1);
  return output.slice(start, next === -1 ? undefined : next);
}

for (const [item, prefix, message, from, to] of cases) {
  const original = await readFile(source, "utf8");
  assert.equal(original.split(from).length - 1, 1, `${item}: the needle binds exactly once in ${fileURLToPath(source)}`);
  const target = new URL(source.href.replace(/\.js$/, `-mutant-${process.pid}.js`));
  try {
    const control = run(prefix, {});
    assert.equal(control.status, 0, `${item}: the unmutated control passes\n${control.output}`);
    assert.match(control.output, new RegExp(`\\nok \\d+ - ${escape(prefix)}`), `${item}: the control ran its named test`);
    await writeFile(target, original.replace(from, to));
    const mutant = run(prefix, { [source.href]: target.href });
    assert.notEqual(mutant.status, 0, `${item}: the mutant survived\n${mutant.output}`);
    const failure = namedFailure(mutant.output, prefix);
    assert.match(failure, /name: ['"]AssertionError['"]/, `${item}: it dies by an assertion\n${failure}`);
    assert.match(failure, new RegExp(escape(message)), `${item}: it dies on its own assertion\n${failure}`);
    assert.doesNotMatch(failure, /SyntaxError|ERR_MODULE_NOT_FOUND/, `${item}: the mutant loads`);
    console.log(`KILLED ${item} -> ${message}`);
  } finally {
    await unlink(target).catch((error) => { if (error.code !== "ENOENT") throw error; });
    assert.equal(await readFile(source, "utf8"), original, `${item}: the compiled file is unchanged`);
  }
}
console.log(`${cases.length}/${cases.length} company team member mutants killed`);

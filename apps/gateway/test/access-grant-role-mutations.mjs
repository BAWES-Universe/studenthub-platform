import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const source = new URL("../../../dist/apps/gateway/src/access/admin-access.js", import.meta.url);
const suite = fileURLToPath(new URL("../../../dist/apps/gateway/test/access-grant-role.test.js", import.meta.url));
const hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;

const cases = [
  ["serve the first role", "GRANTROLE_INHERITS", "GRANTROLE_INHERITS selected rows",
    "const rows = view.rows.filter((row) => row.role === role);",
    "const rows = view.rows.filter((row) => row.role === view.roles[0]);"],
  ["swap StudentHub and company rows", "GRANTROLE_SHOW", "GRANTROLE_SHOW finance company row",
    '${table("operator", `${name} on StudentHub itself`)}</section><section><h2>On a company</h2>${table("company", `${name} on a company`)}',
    '${table("company", `${name} on StudentHub itself`)}</section><section><h2>On a company</h2>${table("operator", `${name} on a company`)}'],
  ["word every giver as administrators", "GRANTROLE_SHOW", "GRANTROLE_SHOW recruiter company row",
    "const rows = view.rows.filter((row) => row.role === role);",
    'const rows = view.rows.filter((row) => row.role === role).map((row) => ({ ...row, givenBy: "operator_admins" }));'],
  ["write an own 404 for an unknown role", "GRANTROLE_INHERITS", "GRANTROLE_INHERITS unknown role body",
    "if (!view.roles.some((role) => role === catalogueRole))\n            return false;",
    'if (!view.roles.some((role) => role === catalogueRole)) { write(404, "Unknown role", "Unknown role"); return true; }'],
  ["serve before the access-admin check", "GRANTROLE_DENY", "GRANTROLE_DENY unauthorized caller status",
    "if (!mayOpenAccessAdmin(callerGrants, ports.operatorOrgIds))",
    "if (catalogueRole === undefined && !mayOpenAccessAdmin(callerGrants, ports.operatorOrgIds))"],
];

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function run(prefix, swaps) {
  const register = `import{register}from"node:module";register(${JSON.stringify(hook)},{data:${JSON.stringify(swaps)}});`;
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(register)}`, "--test", "--test-reporter=tap", `--test-name-pattern=^${escape(prefix)} `, suite],
    { encoding: "utf8", timeout: 60000 });
  assert.equal(result.error, undefined, `${prefix} runner must execute`);
  return { ...result, output: result.stdout + result.stderr };
}

for (const [name, prefix, message, from, to] of cases) {
  const original = await readFile(source, "utf8");
  assert.equal(original.split(from).length - 1, 1, `${name}: the needle binds exactly once in ${fileURLToPath(source)}`);
  const target = new URL(source.href.replace(/\.js$/, `-grant-role-mutant-${process.pid}.js`));
  try {
    const control = run(prefix, {});
    assert.equal(control.status, 0, `${name}: the unmutated control passes\n${control.output}`);
    assert.match(control.output, new RegExp(`\\nok \\d+ - ${escape(prefix)}`), `${name}: the control ran its named test`);
    await writeFile(target, original.replace(from, to));
    const mutant = run(prefix, { [source.href]: target.href });
    assert.notEqual(mutant.status, 0, `${name}: the mutant survived\n${mutant.output}`);
    assert.match(mutant.output, new RegExp(`\\nnot ok \\d+ - ${escape(prefix)}`), `${name}: its named test fails`);
    assert.match(mutant.output, /name: 'AssertionError'/, `${name}: it dies by an assertion\n${mutant.output}`);
    assert.match(mutant.output, new RegExp(`error: (?:'|\\|-\\n\\s+)${escape(message)}`), `${name}: it dies on its own assertion\n${mutant.output}`);
    assert.doesNotMatch(mutant.output, /SyntaxError|ERR_MODULE_NOT_FOUND/, `${name}: the mutant loads`);
    console.log(`KILLED ${name}`);
  } finally {
    await unlink(target).catch((error) => { if (error.code !== "ENOENT") throw error; });
    assert.equal(await readFile(source, "utf8"), original, `${name}: the compiled file is unchanged`);
  }
}
console.log(`${cases.length}/${cases.length} grant role mutants killed by their named assertions`);

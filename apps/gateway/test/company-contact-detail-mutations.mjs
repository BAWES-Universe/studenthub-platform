// Mutation checks for the contact detail handler. Mutants are sibling modules
// loaded in place of the freshly built dist module; dist itself is untouched.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const dist = new URL("../../../dist/apps/gateway/", import.meta.url);
const source = new URL("src/access/company-contacts.js", dist);
const suite = fileURLToPath(new URL("test/company-contact-detail.test.js", dist));
const hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;

const cases = [
  ["serve the first contact", "CONTACTDET_INHERITS selects", "CONTACTDET_INHERITS unknown contact is 404", "view.contacts.find((item) => item.id === contactId)", "view.contacts[0]"],
  ["drop name escaping", "CONTACTDET_SHOW a reader", "CONTACTDET_SHOW the escaped contact name is the heading", "<h1>${e(contact.name)}<span", "<h1>${contact.name}<span"],
  ["show writer controls", "CONTACTDET_READONLY the detail", "CONTACTDET_READONLY detail offers no form, edit link, remove, or add control", "<p><a class=\"text-link\" href=\"${e(contactsHref(view.orgId))}\">Back to the contacts</a></p>", "<p><a href=\"${e(contactsHref(view.orgId, `/${contact.id}/edit`))}\">Edit</a></p><form method=\"post\"></form>"],
  ["ignore a null view", "CONTACTDET_INHERITS selects", "CONTACTDET_INHERITS null view falls through status", "if (!view) {", "if (false && !view) {"],
];

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function run(prefix, swaps) {
  const register = `import{register}from"node:module";register(${JSON.stringify(hook)},{data:${JSON.stringify(swaps)}});`;
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(register)}`, "--test", "--test-reporter=tap", `--test-name-pattern=^${escape(prefix)}`, suite], { encoding: "utf8", timeout: 60000 });
  assert.equal(result.error, undefined, `${prefix} runner must execute`);
  return { ...result, output: result.stdout + result.stderr };
}

const original = await readFile(source, "utf8");
for (const [name, prefix, message, from, to] of cases) {
  assert.equal(original.split(from).length - 1, 1, `${name}: the needle binds exactly once in ${fileURLToPath(source)}`);
  const target = new URL(source.href.replace(/\.js$/, `-mutant-${process.pid}.js`));
  try {
    const control = run(prefix, {});
    assert.equal(control.status, 0, `${name}: the unmutated control passes\n${control.output}`);
    assert.match(control.output, new RegExp(`\\nok \\d+ - ${escape(prefix)}`), `${name}: the control ran its named test`);
    await writeFile(target, original.replace(from, to));
    const mutant = run(prefix, { [source.href]: target.href });
    assert.notEqual(mutant.status, 0, `${name}: the mutant survived\n${mutant.output}`);
    assert.match(mutant.output, new RegExp(`\\nnot ok \\d+ - ${escape(prefix)}`), `${name}: its named test fails`);
    assert.match(mutant.output, /name: 'AssertionError'/, `${name}: it dies by an assertion\n${mutant.output}`);
    assert.match(mutant.output, new RegExp(`error: (?:'|\\|-\\n\\s+)${escape(message)}`), `${name}: it dies on its own assertion message\n${mutant.output}`);
    assert.doesNotMatch(mutant.output, /SyntaxError|ERR_MODULE_NOT_FOUND/, `${name}: the mutant loads`);
    console.log(`KILLED ${name} -> ${message}`);
  } finally {
    await unlink(target).catch((error) => { if (error.code !== "ENOENT") throw error; });
    assert.equal(await readFile(source, "utf8"), original, `${name}: the compiled file is unchanged`);
  }
}
console.log(`${cases.length}/${cases.length} company contact detail mutants killed by their named assertions`);

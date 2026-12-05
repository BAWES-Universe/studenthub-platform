import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const dist = new URL("../../../dist/apps/gateway/", import.meta.url);
const source = new URL("src/access/company-registration.js", dist);
const suite = fileURLToPath(new URL("test/company-registration-detail.test.js", dist));
const hook = new URL("./helpers/swap-module.mjs", import.meta.url).href;
const cases = [
  ["serve the first pending registration", "REGDET_INHERITS selects", "REGDET_INHERITS another registration is not rendered",
    "await ports.registrations.get(review[1]);", 'await ports.registrations.get("10000000-0000-4000-8000-000000000001");'],
  ["read the detail from the bounded queue", "REGDET_OLDER a decided", "REGDET_OLDER a decided sign-up outside the queue opens",
    "await ports.registrations.get(review[1]);", "await ports.registrations.queue().then((queue) => [...queue.pending, ...queue.decided].find((row) => row.id === review[1]));"],
  ["drop company-name escaping", "REGDET_SHOW a reviewer", "REGDET_SHOW company heading is escaped",
    '<h1>${e(row.companyName)}<span class="accent">.</span></h1>', '<h1>${row.companyName}<span class="accent">.</span></h1>'],
  ["render review controls", "REGDET_READONLY a pending", "REGDET_READONLY no form or review control is rendered",
    '${row.status !== "pending" && row.reviewReason ? `<dt>Reason</dt><dd>${e(row.reviewReason)}</dd>` : ""}</dl>`, true);', '${row.status !== "pending" && row.reviewReason ? `<dt>Reason</dt><dd>${e(row.reviewReason)}</dd>` : ""}</dl><form><input name="reason"><button>Approve</button><button>Reject</button></form>`, true);'],
  ["serve a caller without review rights", "REGDET_DENY detail", "REGDET_DENY detail is the unknown-path response",
    "if (!caller || !mayReviewRegistrations(await ports.reads.callerGrants(caller), ports.operatorOrgIds))", "if (!caller || false)"],
  ["turn an unavailable detail into not found", "REGDET_UNAVAILABLE a failed", "REGDET_UNAVAILABLE a thrown read is a 503",
    'unavailable: [503, "Company sign-ups are unavailable right now. Please try again in a moment."],', 'unavailable: [404, "Company sign-ups are unavailable right now. Please try again in a moment."],'],
  ["drop the queue's detail link", "REGDET_LINK the queue", "REGDET_LINK each queued row links to its detail page",
    '<th scope="row">${e(row.companyName)}${detailLink(row)}</th>', '<th scope="row">${e(row.companyName)}</th>'],
  ["link an id the detail route refuses", "REGDET_LINK the queue", "REGDET_LINK no link for an id the detail route refuses",
    "const detailLink = (row) => REVIEW.test(`${QUEUE}/${row.id}`) ?", "const detailLink = (row) => true ?"],
  ["give every Details link the same name", "REGDET_LINK the queue", "REGDET_LINK each Details link names its company",
    ' aria-label="Details for ${e(row.companyName)}">Details</a>', '>Details</a>'],
];

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function run(prefix, swaps) {
  const register = `import{register}from"node:module";register(${JSON.stringify(hook)},{data:${JSON.stringify(swaps)}});`;
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(register)}`, "--test", "--test-reporter=tap", `--test-name-pattern=^${escape(prefix)} `, suite],
    { encoding: "utf8", timeout: 60000 });
  assert.equal(result.error, undefined, `${prefix}: runner must execute`);
  return { ...result, output: result.stdout + result.stderr };
}

const original = await readFile(source, "utf8");
for (const [name, prefix, message, from, to] of cases) {
  // Refuse source-only mutation checks: every needle is bound against the fresh compiled file imported by the gateway.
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
    assert.match(mutant.output, /name: 'AssertionError'/, `${name}: it dies by AssertionError\n${mutant.output}`);
    assert.match(mutant.output, new RegExp(`error: (?:'|\\|-\\n\\s+)${escape(message)}`), `${name}: it dies on its own assertion message\n${mutant.output}`);
    assert.doesNotMatch(mutant.output, /SyntaxError|ERR_MODULE_NOT_FOUND/, `${name}: the mutant loads`);
    console.log(`KILLED ${name} -> ${message}`);
  } finally {
    await unlink(target).catch((error) => { if (error.code !== "ENOENT") throw error; });
    assert.equal(await readFile(source, "utf8"), original, `${name}: the compiled file is byte-identical`);
  }
}
console.log(`${cases.length}/${cases.length} company registration detail mutants killed`);

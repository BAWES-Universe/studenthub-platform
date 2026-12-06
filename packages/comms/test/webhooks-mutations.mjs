import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Webhooks (A-23): each mutant breaks one rule of the service or the page and dies on its own named test.
const dist = new URL("../../../dist/", import.meta.url), hook = new URL("../../../apps/gateway/test/helpers/swap-module.mjs", import.meta.url).href;
const service = new URL("packages/comms/src/webhooks.js", dist), http = new URL("apps/gateway/src/comms/webhooks-http.js", dist);
const address = new URL("packages/comms/src/webhook-address.js", dist), delivery = new URL("packages/comms/src/webhook-delivery.js", dist);
const unit = fileURLToPath(new URL("packages/comms/test/webhooks.test.js", dist)), route = fileURLToPath(new URL("apps/gateway/test/webhooks-http.test.js", dist));
const sending = fileURLToPath(new URL("packages/comms/test/webhook-delivery.test.js", dist));
const cases = [
  [service, unit, "let anyone manage webhooks", "WEBHOOKS_SERVICE", "async mayManage(viewer) { return this.#authority.isAdmin(viewer); }", "async mayManage(viewer) { return true; }"],
  // The endpoint is checked twice: the parsed URL, then the typed text against what the parser understood. Each mutant takes one check away.
  [service, unit, "skip the parsed-URL check", "WEBHOOK_ENDPOINT refuses plain http", 'if (url.protocol !== "https:" || url.username || url.password || url.hash || value.includes("#") || !url.hostname)', "if (false)"],
  [service, unit, "skip the typed-text check", "WEBHOOK_ENDPOINT refuses plain http", "if (!/^https:", "if (false && !/^https:"],
  [address, unit, "call the cloud metadata address", "WEBHOOK_ENDPOINT refuses local and private", "(a === 169 && b === 254)", "false"],
  [address, unit, "accept IPv6 below 2000::/3", "WEBHOOK_ENDPOINT refuses local and private", "parseInt(first, 16) >= 0x2000 &&", ""],
  [address, unit, "call a documentation address", "WEBHOOK_ENDPOINT refuses local and private", "(a === 203 && b === 0 && c === 113)", "false"],
  [service, unit, "take any event name", "WEBHOOK_VALUES", "if (!WEBHOOK_EVENTS.includes(event))", "if (false)"],
  [service, unit, "show a removed webhook's signing key", "WEBHOOKS_SERVICE with a signing key", "webhooks.filter(w => !w.removed).map(", "webhooks.map("],
  [service, unit, "queue a test call that will never be sent", "WEBHOOKS_SERVICE only operator admins", 'if (!this.#master)\n            return { refused: "not_sending" };', 'if (false)\n            return { refused: "not_sending" };'],
  [delivery, sending, "sign the body without its timestamp", "WEBHOOK_SIGN", "update(`${timestamp}.${body}`)", "update(body)"],
  [delivery, sending, "send without a signing key", "WEBHOOK_DELIVER without a signing key", "if (!master || signal?.aborted)\n        return 0;", "if (!master || signal?.aborted)\n        master = Buffer.alloc(32);"],
  [delivery, sending, "send a changed webhook's call as removed", "WEBHOOK_DELIVER a call whose webhook changed", 'call.gone === "webhook_changed" ? "webhook_changed" : "webhook_removed"', '"webhook_removed"'],
  [delivery, sending, "start calls past the run's budget", "WEBHOOK_DELIVER a call whose webhook changed", "if (signal?.aborted || now().getTime() - started >= budgetMs)", "if (signal?.aborted)"],
  [delivery, sending, "keep starting calls once the step is cancelled", "WEBHOOK_STEP_LIMIT", "if (signal?.aborted || now().getTime() - started >= budgetMs)", "if (now().getTime() - started >= budgetMs)"],
  [delivery, sending, "keep waiting for the webhook step past its limit", "WEBHOOK_STEP_LIMIT", "timer = setTimeout(() => stop(`webhook step passed its", "timer = setTimeout(() => controller.abort(`webhook step passed its"],
  [delivery, sending, "keep waiting after the job cancels the step", "WEBHOOK_STEP_LIMIT", 'const cancelled = () => stop("webhook step cancelled with its job");', "const cancelled = () => controller.abort();"],
  [delivery, sending, "drop the outcome of the call in flight at the cancel", "WEBHOOK_STEP_LIMIT", "await store.finish(call.id, attemptOutcome(", "if (!signal?.aborted) await store.finish(call.id, attemptOutcome("],
  [delivery, sending, "skip the first retry wait", "WEBHOOK_RETRY", "WEBHOOK_RETRY_SECONDS[attemptsBefore]", "WEBHOOK_RETRY_SECONDS[attemptsBefore + 1]"],
  [delivery, sending, "count a redirect as delivered", "WEBHOOK_RETRY", "result.status <= 299", "result.status <= 399"],
  [delivery, sending, "check only the first DNS answer", "WEBHOOK_TRANSPORT", "if (!addresses.every(a => isPublicAddress(a.address)))", "if (!isPublicAddress(addresses[0].address))"],
  [http, route, "let staff who are not admins in", "WEBHOOKS_HTTP everyone but operator admins", "allowed = await isStaff(person) && await service.mayManage(person);", "allowed = await isStaff(person);"],
  [http, route, "accept a cross-origin post", "WEBHOOKS_HTTP an admin creates", "|| req.headers.origin !== origin ||", "||"],
  [http, route, "accept an edit without its version", "WEBHOOKS_HTTP an edit or removal carries its version", 'if ((action === "update" || action === "remove") && !/^[1-9]\\d{0,9}$/.test(versionText))', "if (false)"],
  [http, route, "write a stale edit as a plain refusal", "WEBHOOKS_HTTP an edit or removal carries its version", 'const status = result.refused === "stale" ? 409 : 400;', "const status = 400;"],
];
const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function run(file, prefix, swaps) {
  const register = `import{register}from"node:module";register(${JSON.stringify(hook)},{data:${JSON.stringify(swaps)}});`;
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(register)}`, "--test", "--test-reporter=tap", `--test-name-pattern=^${escape(prefix)}`, file], { encoding: "utf8", timeout: 60000 });
  assert.equal(result.error, undefined, `${prefix} runner must execute`);
  return { ...result, output: result.stdout + result.stderr };
}
for (const [file, suite, name, prefix, from, to] of cases) {
  const original = await readFile(file, "utf8");
  assert.equal(original.split(from).length - 1, 1, `${name}: needle binds exactly once in ${fileURLToPath(file)}`);
  const target = new URL(file.href.replace(/\.js$/, `-mutant-${process.pid}.js`));
  try {
    const control = run(suite, prefix, {});
    assert.equal(control.status, 0, `${name}: unmutated control passes\n${control.output}`);
    assert.match(control.output, new RegExp(`\\nok \\d+ - ${escape(prefix)}`), `${name}: control ran the named test`);
    await writeFile(target, original.replace(from, to));
    const mutant = run(suite, prefix, { [file.href]: target.href });
    assert.notEqual(mutant.status, 0, `${name}: mutant survived\n${mutant.output}`);
    assert.match(mutant.output, new RegExp(`\\nnot ok \\d+ - ${escape(prefix)}`), `${name}: the named test fails`);
    assert.match(mutant.output, /name: 'AssertionError'/, `${name}: it fails on an assertion`);
    assert.doesNotMatch(mutant.output, /SyntaxError|ERR_MODULE_NOT_FOUND/);
  } finally {
    await unlink(target).catch((error) => { if (error.code !== "ENOENT") throw error; });
    assert.equal(await readFile(file, "utf8"), original, `${name}: dist is byte-identical`);
  }
  console.log(`KILLED ${name}`);
}
console.log(`${cases.length}/${cases.length} webhook mutants killed`);

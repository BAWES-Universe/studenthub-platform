import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// A-08 My requests (page): input checks, the session check, escaping, a lead's links and paging must be
// load-bearing. Each mutant rewrites the built handler, the named test must fail by assertion, and it is restored.
const handler = new URL("../../../dist/apps/gateway/src/recruit/requests-http.js", import.meta.url);
const suite = fileURLToPath(new URL("../../../dist/apps/gateway/test/recruit-my-requests-http.test.js", import.meta.url));
const web = new URL("../../../dist/apps/gateway/src/web-ui.js", import.meta.url), pipeline = new URL("../../../dist/apps/gateway/src/recruit/pipeline-http.js", import.meta.url);
const mutations = [
  ["accept an unknown query parameter", "MYREQ_REFUSED", '!["state", "recruiter", "cursor"].includes(key) || ', ""],
  ["accept any state", "MYREQ_REFUSED", '(state !== "active" && state !== "past") || ', ""],
  ["read without a session", "MYREQ_REFUSED", "if (!id)\n                return UNAUTHORIZED;\n            if (!p.store.listAssigned)", "if (!p.store.listAssigned)"],
  ["answer a missing read as not found", "MYREQ_UNAVAILABLE", 'return { status: 503, body: { error: "recruit_unavailable" } };\n            for (const key', "return NOT_FOUND;\n            for (const key"],
  ["print a role title unescaped", "MYREQ_OWN", '">${html(r.positionTitle)}</a></td><td>${html(r.organizationName)}</td><td>${html(storeText(r.storeName))}</td><td>${html(statusText', '">${r.positionTitle}</a></td><td>${html(r.organizationName)}</td><td>${html(storeText(r.storeName))}</td><td>${html(statusText'],
  ["drop the recruiter from a lead's links", "MYREQ_LEAD", "...(b.mine ? {} : { recruiter: b.recruiterId })", "...{}"],
  ["show the extra row a page reads ahead", "MYREQ_PAST", "const shown = assigned.rows.slice(0, REQUEST_PAGE_SIZE), last = shown[shown.length - 1];\n            return { status: 200, body: {\n                    recruiterId", "const shown = assigned.rows, last = assigned.rows[REQUEST_PAGE_SIZE - 1];\n            return { status: 200, body: {\n                    recruiterId"],
  ["check the caller's own id against the query grammar", "MYREQ_IDS", '(params.has("recruiter") && !PRINCIPAL.test(recruiterId))', "!PRINCIPAL.test(recruiterId)"],
  ["refuse a + in a named recruiter", "MYREQ_IDS", "PRINCIPAL = /^[A-Za-z0-9@._:+-]{1,256}$/", "PRINCIPAL = /^[A-Za-z0-9@._:-]{1,256}$/"],
  ["send a recruiter-only caller to the all-staff queue", "MYREQ_OWN", "${b.seesAllRequests ? ` · <a", "${true ? ` · <a"],
  ["drop My requests from the workspace", "MYREQ_PATH", "return \"\"; return `<a class=\"nav-item\" href=\"/recruit/staff/my-requests\">My requests</a>`;", "return \"\"; return \"\";", web],
  ["show My requests in a company's workspace", "MYREQ_PATH", "|| !DEFAULT_OPERATOR_ORG_IDS.includes(active.orgId))\n    return \"\"; return `<a class=\"nav-item\" href=\"/recruit/staff/my-requests\"", ")\n    return \"\"; return `<a class=\"nav-item\" href=\"/recruit/staff/my-requests\"", web],
  ["drop the way back from a pipeline", "MYREQ_PATH", " · <a class=\"text-link\" href=\"/recruit/staff/my-requests\">My requests</a></p></main>`;", "</p></main>`;", pipeline],
];
const originals = new Map(await Promise.all([handler, web, pipeline].map(async (file) => [file.href, await readFile(file, "utf8")])));
const restore = () => Promise.all([...originals].map(([href, text]) => writeFile(new URL(href), text)));
const run = (pattern) => spawnSync(process.execPath, ["--test", "--test-reporter=tap",
  ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite], { encoding: "utf8", timeout: 120_000 });
try {
  assert.equal(run().status, 0, "the unmutated suite passes");
  for (const [name, pattern, from, to, file = handler] of mutations) {
    const original = originals.get(file.href);
    assert.equal(original.split(from).length - 1, 1, `mutation binds exactly once: ${name}`);
    await writeFile(file, original.replace(from, () => to));
    const result = run(pattern);
    const output = result.stdout + result.stderr;
    assert.equal(result.error, undefined, `${name}: runner error`);
    assert.notEqual(result.status, 0, `${name}: mutation survived\n${output}`);
    assert.match(output, new RegExp(`not ok \\d+ - ${pattern} `), `${name}: named test did not fail\n${output}`);
    assert.doesNotMatch(output, /SyntaxError|ERR_MODULE_NOT_FOUND/, `${name}: infrastructure failure\n${output}`);
    assert.match(output, /AssertionError|ERR_ASSERTION/, `${name}: did not die by assertion\n${output}`);
    process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
    await restore();
  }
} finally { await restore(); }
assert.equal(run().status, 0, "the restored suite passes");
process.stdout.write(`${mutations.length}/${mutations.length} A-08 My requests page mutations killed\n`);

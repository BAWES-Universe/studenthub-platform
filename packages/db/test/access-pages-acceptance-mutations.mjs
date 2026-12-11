import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Access lane operator read pages synthetic acceptance (G-01 catalogue, A-15 search, G-03 audit, G-02 store preview,
// U-03 account), on the real gateway over PostgreSQL. Each mutation rewrites one built module in place, the named
// acceptance test must fail by its own assertion with the pinned message (the assertion this mutant targets, not any
// other), and the module is restored before the next.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the access pages acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const pages = built("apps/gateway/src/access/admin-access.js");
// What @studenthub/db resolves to.
const grants = new URL("../dist/access/postgres-access-grants-store.js", import.meta.url);
const accounts = new URL("../dist/access/postgres-access-sessions-store.js", import.meta.url);
const suite = fileURLToPath(built("packages/db/test/postgres-access-pages-acceptance.test.js"));
const mutations = [
  ["the catalogue misnames who gives a role", "owner at this organization only is given by staff and administrators", "PAGES_ACCEPT_CATALOGUE", pages,
    'operator_staff_and_admins: "StudentHub staff and administrators",', 'operator_staff_and_admins: "StudentHub administrators",'],
  ["the catalogue opens for a company admin", "/admin/access/catalogue is the unknown-path 404 for coadmin", "PAGES_ACCEPT_CATALOGUE", pages,
    "if (!mayOpenAccessAdmin(callerGrants, ports.operatorOrgIds))", "if (false)"],
  ["a role outside the catalogue gets a page", "/admin/access/catalogue/store-manager: a role outside the catalogue has no page", "PAGES_ACCEPT_CATALOGUE", pages,
    "if (!view.roles.some((role) => role === catalogueRole))", "if (!catalogueRole)"],
  ["an email address matches as a prefix", "an email address matches whole, not as a prefix", "PAGES_ACCEPT_SEARCH", grants,
    "WHERE lower(email) = lower($1)", "WHERE lower(email) LIKE lower($1) || '%'"],
  ["a name matches anywhere, not from its start", "a name matches from its start only", "PAGES_ACCEPT_SEARCH", grants,
    "[likePrefix(query.value), LOOKUP_LIMIT]", "[`%${likePrefix(query.value)}`, LOOKUP_LIMIT]"],
  ["a capped list does not say so", 'a table captioned "People (25, first 25)"', "PAGES_ACCEPT_SEARCH", pages,
    'people.length === 25 ? ", first 25" : ""', '""'],
  ["the audit leaves out the companies below", 'a table captioned "In the companies below Company ', "PAGES_ACCEPT_AUDIT", pages,
    'const below = place.below.length === 0 ? "" :', 'const below = true ? "" :'],
  ["the audit does not say a person holds no roles", "a person with no role", "PAGES_ACCEPT_AUDIT", pages,
    "const none = input.grantCount === 0 && !input.pause ?", "const none = false ?"],
  ["the store review leaves out the company", "person, store, company, access and reason", "PAGES_ACCEPT_STORE_PREVIEW", pages,
    "<div><dt>Company</dt><dd>${e(store.orgName)}</dd></div>", ""],
  ["a cross-site store review is answered", "a cross-site post", "PAGES_ACCEPT_STORE_PREVIEW", pages,
    'if (!origin || req.headers.origin !== origin || req.headers["sec-fetch-site"] === "cross-site") {\n        req.resume();\n        write(403, "Access", renderStoreGrantRefusal("invalid_request", "/admin/access"));',
    'if (false) {\n        req.resume();\n        write(403, "Access", renderStoreGrantRefusal("invalid_request", "/admin/access"));'],
  ["the account page counts other people's sign-ins", "three of their sessions, no one else's", "PAGES_ACCEPT_ACCOUNT", accounts,
    "WHERE person_id = $1 AND expires_at > now()", "WHERE $1::text IS NOT NULL AND expires_at > now()"],
  ["the account page does not list this browser first", "this browser first", "PAGES_ACCEPT_ACCOUNT", accounts,
    "ORDER BY id = $2 DESC, created_at DESC NULLS LAST, expires_at DESC", "ORDER BY created_at DESC NULLS LAST, expires_at DESC"],
  ["the account page does not say who is signed in", "name and email", "PAGES_ACCEPT_ACCOUNT", pages,
    'renderAccount(list, "", person)', 'renderAccount(list, "")'],
  ["the account page hides the cap", "the cap is said", "PAGES_ACCEPT_ACCOUNT", pages,
    "list.live > sessions.length", "false"],
];
const run = (pattern) => spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1",
  ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite], { encoding: "utf8", timeout: 180_000 });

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
  if (!new RegExp(`^not ok \\d+ - ${pattern} `).test(failed[0])) return `the failure is not ${pattern}: ${failed[0]}`;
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
async function mutate(file, from, to, work) {
  const original = await readFile(file, "utf8");
  assert.equal(original.split(from).length - 1, 1, `mutation binds exactly once: ${from}`);
  try { await writeFile(file, original.replace(from, () => to)); return await work(); } finally { await writeFile(file, original); }
}

const baseline = run();
assert.deepEqual([baseline.error, baseline.signal, baseline.status], [undefined, null, 0], `the unmutated suite passes\n${baseline.stdout}${baseline.stderr}`);
assert.match(baseline.stdout, /^# pass 5$/m);
// Each journey passes on its own, unmutated, so a kill below is never a journey that only fails when run alone.
for (const pattern of [...new Set(mutations.map((m) => m[2]))]) {
  const alone = run(pattern);
  assert.deepEqual([alone.error, alone.signal, alone.status], [undefined, null, 0], `${pattern} passes alone\n${alone.stdout}${alone.stderr}`);
  assert.match(alone.stdout, /^# pass 1$/m, `${pattern} runs exactly one test`);
}
// Harness check: a suite whose setup fails (before() throws) fails the named test as a hook failure. That must not
// count as a kill.
const control = await mutate(suite, 'who[persona] = await principal(persona, name);', 'throw new Error("control: setup fails");', () => run("PAGES_ACCEPT_ACCOUNT"));
assert.notEqual(control.status, 0, "the broken setup fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken setup is reported as a hook failure");
assert.notEqual(verdict(control, "PAGES_ACCEPT_ACCOUNT", "the cap is said"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing setup is not counted: ${verdict(control, "PAGES_ACCEPT_ACCOUNT", "the cap is said").split("\n")[0]}\n`);

for (const [name, expected, pattern, file, from, to] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}: ${expected}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
process.stdout.write(`${mutations.length}/${mutations.length} access pages acceptance mutations killed\n`);

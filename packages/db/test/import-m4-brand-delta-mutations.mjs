import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import pg from "pg";

// M-7 brand link deltas (characterization of today's CLI): after a complete first write, legacy moves, clears,
// hard-deletes or adds a brand, and the second and third `m4 write` are pinned in a database of each journey's own.
// Each mutation rewrites one built module in place (the store import store, the brand link mapper, the M-4 run or the
// CLI, in the build only); the named journey must fail by its own assertion with the pinned message, and the module is
// restored before the next. Before any mutant, every journey runs alone, unmutated, and must pass.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the brand delta mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
// @studenthub/db/import resolves to the db package's own build.
const storeImport = new URL("../dist/import/store-import.js", import.meta.url);
const mapper = built("tools/legacy-import/src/m4-stores.js");
const m4run = built("tools/legacy-import/src/m4-run.js");
const cli = built("tools/legacy-import/src/m4-cli.js");
const suiteUrl = built("packages/db/test/postgres-import-m4-brand-delta.test.js");
const suite = fileURLToPath(suiteUrl);
const JOURNEYS = ["BRAND_DELTA_MOVED", "BRAND_DELTA_CLEARED", "BRAND_DELTA_DELETED", "BRAND_DELTA_ADDED"];
const MOVED_STATUS = "the moved brand ends the write as refused_rows (exit 3)";
const DELETED_STATUS = "the deleted brand leaves the write incomplete (exit 3)";
const mutations = [
  ["a changed link digest counts as unchanged", MOVED_STATUS, "BRAND_DELTA_MOVED", storeImport,
    'return held.digest === digest ? "unchanged" : { existing: held.digest };', 'return "unchanged";'],
  ["a changed link is not held as a conflict", "the moved brand's link is a conflict, named by brand id, and the other is unchanged", "BRAND_DELTA_MOVED", storeImport,
    "const held = await this.#held(client, LINK_TABLE, row.brandLegacyId, row.digest);\n        if (held)\n            return held;",
    'const held = await this.#held(client, LINK_TABLE, row.brandLegacyId, row.digest);\n        if (held === "unchanged")\n            return held;'],
  ["the link digest leaves out the company", MOVED_STATUS, "BRAND_DELTA_MOVED", mapper,
    "links.push(Object.freeze({ ...draft, digest: digestOf(draft) }));", "links.push(Object.freeze({ ...draft, digest: digestOf({ brandLegacyId: id }) }));"],
  ["a write with conflicts counts as ok", MOVED_STATUS, "BRAND_DELTA_MOVED", m4run,
    "(s.write.conflicts.length === 0 && Object.keys(s.write.refused).length === 0)", "(Object.keys(s.write.refused).length === 0)"],
  ["write exits 0 whatever its status", MOVED_STATUS, "BRAND_DELTA_MOVED", cli,
    "deps.log(`m4 write ${status} ok=${status === \"ok\"} invocation=${invocation} plan=${identity}`);\n        return status === \"ok\" ? 0 : 3;",
    "deps.log(`m4 write ${status} ok=${status === \"ok\"} invocation=${invocation} plan=${identity}`);\n        return 0;"],
  ["a brand with no company is still linked", "the cleared brand is set aside under brand.noCompany and not written", "BRAND_DELTA_CLEARED", mapper,
    'issues.push({ rule: "brand.noCompany", legacyTable: "brand", legacyId: id, field: "company_id" });\n            continue;',
    'issues.push({ rule: "brand.noCompany", legacyTable: "brand", legacyId: id, field: "company_id" });'],
  ["no mapped id is ever vanished", "the deleted brand vanished from the catalogue and its link is stale", "BRAND_DELTA_DELETED", m4run,
    "out[step] = [...new Set(mapped.filter(", "out[step] = [...new Set([].filter("],
  ["a write with vanished or stale rows counts as ok", DELETED_STATUS, "BRAND_DELTA_DELETED", cli,
    ': gone > 0 || left > 0 ? "incomplete" : "ok";', ': "ok";'],
  ["a stale link does not hold the write", "the stale link leaves the write incomplete (exit 3)", "BRAND_DELTA_CLEARED", cli,
    ': gone > 0 || left > 0 ? "incomplete" : "ok";', ': gone > 0 ? "incomplete" : "ok";'],
  ["no brand link is ever stale", "the cleared brand's link is stale, and nothing has vanished", "BRAND_DELTA_CLEARED", cli,
    'brand_company: [...new Set(mapped.filter((m) => m.legacyTable === "brand_company"', 'brand_company: [...new Set([].filter((m) => m.legacyTable === "brand_company"'],
  ["a new link is reported as unchanged", "the new brand's link is inserted", "BRAND_DELTA_ADDED", storeImport,
    'await this.#map(client, LINK_TABLE, row.brandLegacyId, brandId, "imported", row.digest);\n        return "inserted";',
    'await this.#map(client, LINK_TABLE, row.brandLegacyId, brandId, "imported", row.digest);\n        return "unchanged";'],
];

const client = (extra = {}) => {
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 10_000, query_timeout: 30_000, ...extra });
  c.on("error", () => undefined);
  return c;
};
/** A run token of this harness: `r` and ten hex digits. The suite names its databases bdlt_<token>_… and its temp dirs bdlt-<token>-…. */
const newRun = () => `r${randomBytes(5).toString("hex")}`;
const pending = { restore: undefined, tokens: new Set() };
/**
 * Ends the backends of and drops every database under a run token, and removes its temporary directories, and nothing
 * else: a child killed at its timeout never reaches its own after hook.
 */
async function sweep(token) {
  assert.match(token, /^r[0-9a-f]{10}$/, "a harness run token");
  for (const name of readdirSync(tmpdir())) if (name.startsWith(`bdlt-${token}-`)) rmSync(`${tmpdir()}/${name}`, { recursive: true, force: true });
  const c = client({ application_name: "bdlt_sweep" });
  await c.connect();
  try {
    const { rows } = await c.query("SELECT datname FROM pg_database WHERE datname LIKE $1", [`bdlt\\_${token}\\_%`]);
    for (const { datname } of rows) await c.query(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`);
    const { rowCount } = await c.query("SELECT 1 FROM pg_database WHERE datname LIKE $1", [`bdlt\\_${token}\\_%`]);
    assert.equal(rowCount, 0, `no database is left under run ${token}`);
  } finally { await c.end(); }
}
/** The suite file itself as the child (not under --test, so nothing outlives it), killed with SIGKILL at its timeout, then swept. */
async function run(pattern) {
  const token = newRun();
  pending.tokens.add(token);
  try {
    return spawnSync(process.execPath, ["--test-reporter=tap", ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite],
      { encoding: "utf8", timeout: 180_000, killSignal: "SIGKILL", env: { ...process.env, BRAND_DELTA_RUN: token } });
  } finally {
    await sweep(token);
    pending.tokens.delete(token);
  }
}
// An interrupted harness puts the mutated module back and sweeps every run it started before it exits.
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => {
  try { pending.restore?.(); } catch { /* reported by the exit status */ }
  void Promise.allSettled([...pending.tokens].map(sweep)).then(() => process.exit(signal === "SIGINT" ? 130 : 143));
});

/**
 * The #934 classifier, with the expected message pinned: status 1, exactly one failing test and it is the named one,
 * its TAP record is a testCodeFailure with code ERR_ASSERTION, and its error line holds the pinned message. A hook or
 * setup failure, a timeout, a signal, another test's failure or another assertion is not a kill.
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
  const original = readFileSync(file, "utf8");
  assert.equal(original.split(from).length - 1, 1, `mutation binds exactly once in ${file.pathname}: ${from}`);
  pending.restore = () => writeFileSync(file, original);
  try {
    writeFileSync(file, original.replace(from, () => to));
    return await work();
  } finally { writeFileSync(file, original); pending.restore = undefined; }
}
const passedAlone = (result) => result.status === 0 && /^# pass 1$/m.test(result.stdout) && /^# fail 0$/m.test(result.stdout);

// Every journey passes alone, unmutated: a kill below is then the mutant's, not a journey leaning on another's state.
for (const journey of JOURNEYS) {
  const result = await run(journey);
  assert.ok(passedAlone(result), `${journey} passes alone, unmutated:\n${result.stdout}\n${result.stderr}`);
}
// Control: a failing before() hook is not a kill, even for a pinned message it happens to contain.
const control = await mutate(suiteUrl, 'assert.ok(URL, "DATABASE_URL is required for the brand delta journeys");',
  'assert.ok(false, "control: the hook fails");', () => run("BRAND_DELTA_MOVED"));
assert.notEqual(verdict(control, "BRAND_DELTA_MOVED", "control: the hook fails"), "killed", "a hook failure is never counted as a kill");

let killed = 0;
const survivors = [];
for (const [name, expected, journey, file, from, to] of mutations) {
  const result = await mutate(file, from, to, () => run(journey));
  const v = verdict(result, journey, expected);
  if (v === "killed") killed++;
  else survivors.push(`${name} (${journey}): ${v}`);
  process.stdout.write(`${v === "killed" ? "KILLED" : "SURVIVED"} ${name}\n`);
}
// The modules are back as they were: a whole unmutated run passes.
const clean = await run();
assert.equal(clean.status, 0, `the unmutated suite passes after the mutants:\n${clean.stdout}`);
process.stdout.write(`brand delta mutations: ${killed}/${mutations.length} killed\n`);
if (survivors.length) { process.stdout.write(`${survivors.join("\n")}\n`); process.exit(1); }

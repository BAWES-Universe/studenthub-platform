import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// A-19 bank file manifests: every rule of the store and the migration must be load-bearing. Each mutant
// rewrites the built store or the migration, the named test must fail by assertion, and the file is restored
// before the next. PostgreSQL is required.
assert.ok(process.env.DATABASE_URL, "DATABASE_URL is required for the bank file manifest mutations (scratch PostgreSQL)");
const root = fileURLToPath(new URL("../../../", import.meta.url));
const postgres = "dist/packages/db/test/postgres-billing-bank-file-batches.test.js";
const store = "packages/db/dist/billing/postgres-bank-file-batch-store.js";
const migration = "packages/db/migrations/0702_pay_bank_file_batches.sql";
const mutations = [
  ["let any reader past A-18's gate and company rule", "BANK_FILE_BATCH_GATE", store,
    "return companies !== null && companies.includes(companyId);", "return true;"],
  ["prepare at a version the reader did not expect", "BANK_FILE_BATCH_REFUSE", store,
    "if (t.version !== expectedVersion)", "if (false)"],
  ["replay a command for another version", "BANK_FILE_BATCH_REFUSE", store,
    "replay.transfer_version === expectedVersion", "true"],
  // Line order is held by the migration (positions must follow byte order of line id), so a store that
  // read the lines in another order is refused by the database before any assertion: see the order mutant below.
  // Voiding a manifest in use is refused by the migration as well, so that store check is pinned by the database mutants below.
  ["miss an unlock after the manifest", "BANK_FILE_BATCH_VOID", store,
    "to_status = 'draft' AND source_version >= $2", "to_status = 'draft' AND source_version < $2"],
  ["take another void command as a replay", "BANK_FILE_BATCH_VOID", store,
    "batch.void_command_id === commandId && ", ""],
  ["list the oldest manifest first", "BANK_FILE_BATCH_VOID", store,
    "ORDER BY prepared_at DESC, id DESC", "ORDER BY prepared_at ASC, id ASC"],
  ["prepare from a transfer that is not locked", "BANK_FILE_BATCH_DB", migration,
    "IF t.status <> 'locked' OR t.deleted", "IF t.deleted"],
  ["accept a manifest bound to another version", "BANK_FILE_BATCH_DB", migration,
    " OR t.version <> NEW.transfer_version", ""],
  ["accept an amount that is not the line's", "BANK_FILE_BATCH_DB", migration,
    " OR l.candidate_total IS DISTINCT FROM NEW.candidate_total", ""],
  ["accept a person who is not the line's", "BANK_FILE_BATCH_DB", migration,
    "   OR l.person_id IS DISTINCT FROM NEW.person_id", "  "],
  ["accept a line of another transfer", "BANK_FILE_BATCH_DB", migration,
    " OR l.transfer_id IS DISTINCT FROM b.transfer_id", ""],
  ["accept a manifest missing a line", "BANK_FILE_BATCH_DB", migration,
    " OR listed <> transfer_lines", ""],
  ["accept lines out of byte order or with gaps", "BANK_FILE_BATCH_DB", migration,
    " OR misplaced <> 0", ""],
  ["let a line join a manifest after it was prepared", "BANK_FILE_BATCH_DB", migration,
    "CREATE CONSTRAINT TRIGGER pay_bank_file_batch_lines_complete AFTER INSERT ON pay_bank_file_batch_lines DEFERRABLE INITIALLY DEFERRED\n FOR EACH ROW EXECUTE FUNCTION pay_bank_file_batch_line_complete();", ""],
  ["void a manifest in use from the database", "BANK_FILE_BATCH_DB", migration,
    "   OR (NEW.void_reason = 'prepared_in_error' AND NOT unlocked AND t.status = 'locked' AND t.version = OLD.transfer_version)", "   OR NEW.void_reason = 'prepared_in_error'"],
  ["void as changed while unchanged", "BANK_FILE_BATCH_DB", migration,
    "(NEW.void_reason = 'transfer_changed' AND unlocked)", "(NEW.void_reason = 'transfer_changed')"],
  ["read back a manifest whose digest is not its content", "BANK_FILE_BATCH_DB", store,
    "lines }) !== b.manifest_sha256)", "lines }) === null)"],
  ["drop the version from the digest", "BANK_FILE_BATCH_PREPARE", store,
    "transferVersion: input.transferVersion, ", ""],
  ["take a void's command id as a prepare", "BANK_FILE_BATCH_VOID", store,
    "replay.command_id === commandId && ", ""],
  ["accept a total that is not the lines'", "BANK_FILE_BATCH_DB", migration,
    " OR listed_total <> b.candidate_total", ""],
  ["allow edits to a prepared manifest", "BANK_FILE_BATCH_DB", migration,
    "\n   OR (to_jsonb(NEW)-'void_command_id'-'void_reason'-'voided_by'-'voided_at') IS DISTINCT FROM (to_jsonb(OLD)-'void_command_id'-'void_reason'-'voided_by'-'voided_at')", ""],
  ["allow a second void", "BANK_FILE_BATCH_DB", migration,
    "IF OLD.voided_at IS NOT NULL OR NEW.voided_at IS NULL", "IF NEW.voided_at IS NULL"],
  ["allow two live manifests per transfer", "BANK_FILE_BATCH_DB", migration,
    "CREATE UNIQUE INDEX pay_bank_file_batches_active", "CREATE INDEX pay_bank_file_batches_active"],
  // The manifest table is referenced by its lines, so it can only be truncated with them: the lines' trigger is the one that holds.
  ["allow truncate", "BANK_FILE_BATCH_DB", migration,
    "CREATE TRIGGER pay_bank_file_batch_lines_no_truncate BEFORE TRUNCATE ON pay_bank_file_batch_lines FOR EACH STATEMENT EXECUTE FUNCTION pay_bank_file_rows_retained();", ""],
];

function run(files, pattern) {
  const result = spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1",
    ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), ...files],
  { cwd: root, env: process.env, encoding: "utf8", timeout: 180_000 });
  return { ...result, output: result.stdout + result.stderr };
}
function green(label) {
  const result = run([postgres]);
  assert.equal(result.error, undefined, `${label}: runner error`);
  assert.equal(result.status, 0, `${label} must pass\n${result.output}`);
  assert.match(result.output, /# skipped 0\b/);
  console.log(`${label}: suite green`);
}
green("baseline");
let killed = 0;
for (const [name, title, path, from, to] of mutations) {
  const target = `${root}${path}`;
  const original = readFileSync(target, "utf8");
  assert.equal(original.split(from).length - 1, 1, `mutation binds exactly once: ${name}`);
  try {
    writeFileSync(target, original.replace(from, () => to));
    const result = run([postgres], title);
    assert.equal(result.error, undefined, `${name}: runner error`);
    assert.notEqual(result.status, 0, `${name}: survived\n${result.output}`);
    assert.match(result.output, new RegExp(`not ok \\d+ - ${title} `), `${name}: named test did not fail\n${result.output}`);
    assert.doesNotMatch(result.output, /SyntaxError|ERR_MODULE_NOT_FOUND|hookFailed|ECONNREFUSED/, `${name}: infrastructure failure\n${result.output}`);
    assert.match(result.output, /code: 'ERR_ASSERTION'/, `${name}: must fail by assertion\n${result.output}`);
    killed++;
    console.log(`KILLED ${name} -> ${title}`);
  } finally { writeFileSync(target, original); }
}
green("restored");
console.log(`${killed}/${mutations.length} bank file manifest mutations killed`);

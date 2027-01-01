import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// A-19 bank file manifests, their frozen payees and the render boundary: every rule of the store and the migration must be load-bearing. Each mutant
// rewrites the built store or the migration, the named test must fail by assertion, and the file is restored
// before the next. PostgreSQL is required.
assert.ok(process.env.DATABASE_URL, "DATABASE_URL is required for the bank file manifest mutations (scratch PostgreSQL)");
const root = fileURLToPath(new URL("../../../", import.meta.url));
const postgres = "dist/packages/db/test/postgres-billing-bank-file-batches.test.js";
const store = "packages/db/dist/billing/postgres-bank-file-batch-store.js";
const migration = "packages/db/migrations/0702_pay_bank_file_batches.sql";
// 0703 replaces 0702's line guard and adds the payee snapshot, so the line rules are mutated there.
const payeeMigration = "packages/db/migrations/0703_pay_bank_file_payees.sql";
const format = "packages/pay-contracts/dist/bank-file-format.js";
const factsMigration = "packages/db/migrations/0704_pay_bank_file_batch_facts.sql";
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
  ["accept an amount that is not the line's", "BANK_FILE_BATCH_DB", payeeMigration,
    " OR l.candidate_total IS DISTINCT FROM NEW.candidate_total", ""],
  ["accept a person who is not the line's", "BANK_FILE_BATCH_DB", payeeMigration,
    "   OR l.person_id IS DISTINCT FROM NEW.person_id", "  "],
  ["accept a line of another transfer", "BANK_FILE_BATCH_DB", payeeMigration,
    " OR l.transfer_id IS DISTINCT FROM b.transfer_id", ""],
  ["accept a manifest missing a line", "BANK_FILE_BATCH_DB", migration,
    " OR listed <> transfer_lines", ""],
  ["accept lines out of byte order or with gaps", "BANK_FILE_BATCH_DB", migration,
    " OR misplaced <> 0", ""],
  ["let a line join a manifest after it was prepared", "BANK_FILE_BATCH_DB", payeeMigration, " OR NEW.position > b.line_count", ""],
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
  // Manifests, their lines and freezes are referenced by other tables, so each truncates only with a cascade that
  // reaches the payees, whose trigger refuses it: the payees' own trigger is the one a mutant can remove alone.
  ["allow truncate", "BANK_FILE_PAYEES_DB", payeeMigration,
    "CREATE TRIGGER pay_bank_file_payees_no_truncate BEFORE TRUNCATE ON pay_bank_file_payees FOR EACH STATEMENT EXECUTE FUNCTION pay_bank_file_rows_retained();", ""],
  // Frozen payees.
  // A freeze replayed for another manifest fails that manifest's payee digest check before any assertion, so the
  // store's own manifest check for a replay has no mutant here.
  ["take a prepare's command id as a freeze", "BANK_FILE_PAYEES_FREEZE", store,
    "pay_bank_file_batches WHERE command_id = $1 OR void_command_id = $1\", [commandId])).rowCount\n                || (await client.query(\"SELECT 1 FROM pay_bank_file_batch_facts",
    "pay_bank_file_batches WHERE $1::uuid IS NULL\", [commandId])).rowCount\n                || (await client.query(\"SELECT 1 FROM pay_bank_file_batch_facts"],
  ["take a freeze's command id as a void", "BANK_FILE_PAYEES_FREEZE", store, "|| await frozenWith(client, commandId)", "|| false"],
  ["take a freeze's command id as a prepare", "BANK_FILE_PAYEES_FREEZE", store,
    "if (await frozenWith(client, commandId))", "if (false)"],
  ["drop the manifest from the payee digest", "BANK_FILE_PAYEES_FREEZE", store, "batchId: input.batchId, manifestSha256: input.manifestSha256,", "batchId: input.batchId,"],
  ["freeze without waiting for an edit to a payee's bank name", "BANK_FILE_PAYEES_RACE", store,
    "SELECT 1 FROM catalogue_items WHERE id IN (${PAYEE_BANKS}) ORDER BY id FOR SHARE", "SELECT 1 FROM catalogue_items WHERE id IN (${PAYEE_BANKS}) ORDER BY id"],
  ["freeze without waiting for an edit to a payee's bank payment details", "BANK_FILE_PAYEES_RACE", store,
    "SELECT 1 FROM catalogue_bank_payment_details WHERE bank_id IN (${PAYEE_BANKS}) ORDER BY bank_id FOR SHARE", "SELECT 1 FROM catalogue_bank_payment_details WHERE bank_id IN (${PAYEE_BANKS}) ORDER BY bank_id"],
  ["freeze a voided manifest's payees", "BANK_FILE_PAYEES_REFUSE", store,
    "if (batch.voided_at)\n                return { kind: \"refused\", code: \"voided\" };\n            if (!this.#current(batch, transfer))\n                return { kind: \"refused\", code: \"transfer_changed\" };\n            // Each person's",
    "if (!this.#current(batch, transfer))\n                return { kind: \"refused\", code: \"transfer_changed\" };\n            // Each person's"],
  ["render a voided manifest", "BANK_FILE_PAYEES_REFUSE", store,
    "if (batch.voided_at)\n                return { kind: \"refused\", code: \"voided\" };\n            if (!this.#current(batch, transfer))\n                return { kind: \"refused\", code: \"transfer_changed\" };\n            const freeze",
    "if (!this.#current(batch, transfer))\n                return { kind: \"refused\", code: \"transfer_changed\" };\n            const freeze"],
  ["render a transfer that has gone to the bank", "BANK_FILE_PAYEES_REFUSE", store,
    "!transfer.deleted && transfer.status === \"locked\" && transfer.version === batch.transfer_version", "!transfer.deleted"],
  ["read back payees whose digest is not their content", "BANK_FILE_PAYEES_DB", store, "payees }) !== f.payees_sha256)", "payees }) === null)"],
  // 0704 replaces 0703's freeze guard with the common lock order, so the freeze rules are mutated there.
  ["freeze for a voided manifest from the database", "BANK_FILE_PAYEES_DB", factsMigration,
    "FOR SHARE;\n IF b.voided_at IS NOT NULL OR t.deleted", "FOR SHARE;\n IF t.deleted"],
  ["freeze for a transfer gone to the bank from the database", "BANK_FILE_PAYEES_DB", factsMigration,
    " OR t.status <> 'locked' OR t.version <> b.transfer_version\n   OR NEW.payee_count", "\n   OR NEW.payee_count"],
  ["accept a freeze whose count is not the manifest's", "BANK_FILE_PAYEES_DB", factsMigration, "\n   OR NEW.payee_count <> b.line_count", ""],
  ["accept a freeze missing a payee", "BANK_FILE_PAYEES_DB", payeeMigration,
    "CREATE CONSTRAINT TRIGGER pay_bank_file_payee_freezes_complete AFTER INSERT ON pay_bank_file_payee_freezes DEFERRABLE INITIALLY DEFERRED\n FOR EACH ROW EXECUTE FUNCTION pay_bank_file_payee_freeze_complete();", ""],
  ["accept an account or name that is not the person's", "BANK_FILE_PAYEES_DB", payeeMigration, "s.transfer_type, s.iban, s.beneficiary_name)", "s.transfer_type, NEW.iban, NEW.beneficiary_name)"],
  ["accept a bank that is not the catalogue's", "BANK_FILE_PAYEES_DB", payeeMigration, "IF (s.bank_id, s.bank_name, s.swift_code,", "IF (s.bank_id, NEW.bank_name, NEW.swift_code,"],
  ["let a frozen payee be deleted", "BANK_FILE_PAYEES_DB", payeeMigration,
    "IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'a frozen payee is immutable'", "IF TG_OP = 'TRUNCATE' THEN RAISE EXCEPTION 'a frozen payee is immutable'"],
  ["let a freeze be deleted", "BANK_FILE_PAYEES_DB", factsMigration,
    "IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'a payee snapshot is frozen once'", "IF TG_OP = 'TRUNCATE' THEN RAISE EXCEPTION 'a payee snapshot is frozen once'"],
  // The render boundary.
  ["render any version of a format", "BANK_FILE_RENDER", format, "f.id === input.facts.formatId && f.version === input.facts.formatVersion", "f.id === input.facts.formatId"],
  ["render payees that are not the manifest's", "BANK_FILE_RENDER", format, "if (!consistent(input))", "if (false)"],
  ["accept a format's total", "BANK_FILE_RENDER", format, "result.candidateTotal !== input.candidateTotal || ", ""],
  ["accept a format's count", "BANK_FILE_RENDER", format, "result.lineCount !== input.lineCount || ", ""],
  ["accept two files of one name", "BANK_FILE_RENDER", format, " || names.size !== result.files.length", ""],
  ["accept any file name", "BANK_FILE_RENDER", format, "FILE_NAME.test(f.name) && ", ""],
  ["accept an empty file", "BANK_FILE_RENDER", format, " && f.bytes.length > 0", ""],
  ["pass a format's hold reason through unchecked", "BANK_FILE_RENDER", format, "REASON.test(result.reason) ?", "true ?"],
  // Frozen facts. The payee lock (0704) keeps a concurrent edit to bank details from turning a freeze into an error
  // instead of a result; it is a timing rule with no deterministic test, so it has no mutant.
  ["freeze facts in a format that is not approved", "BANK_FILE_FACTS", store,
    "const format = this.#formats.find((f) => f.id === chosen.formatId && f.version === chosen.formatVersion);",
    "const format = this.#formats.find((f) => f.id === chosen.formatId && f.version === chosen.formatVersion) ?? { id: chosen.formatId, version: chosen.formatVersion };"],
  ["replay a facts command with another date", "BANK_FILE_FACTS", store, " && replay.effective_date === chosen.effectiveDate", ""],
  ["take a freeze's command id as facts", "BANK_FILE_FACTS", store,
    "\n                || (await client.query(\"SELECT 1 FROM pay_bank_file_payee_freezes WHERE command_id = $1\", [commandId])).rowCount) {", ") {"],
  ["take a facts command id as a freeze", "BANK_FILE_FACTS", store,
    "\n                || (await client.query(\"SELECT 1 FROM pay_bank_file_batch_facts WHERE command_id = $1\", [commandId])).rowCount) {", ") {"],
  ["take a facts command id as a void", "BANK_FILE_FACTS", store, " UNION ALL SELECT 1 FROM pay_bank_file_batch_facts WHERE command_id = $1", ""],
  ["accept a serial that skips or repeats", "BANK_FILE_FACTS_DB", factsMigration, "\n   OR NEW.serial <> next_serial OR", "\n   OR"],
  ["accept an effective date already past", "BANK_FILE_FACTS_DB", factsMigration, " OR NEW.effective_date < (clock_timestamp() AT TIME ZONE 'Asia/Kuwait')::date", ""],
  ["freeze facts for a voided manifest from the database", "BANK_FILE_FACTS_DB", factsMigration,
    "FROM pay_bank_file_batch_facts;\n IF b.voided_at IS NOT NULL OR t.deleted", "FROM pay_bank_file_batch_facts;\n IF t.deleted"],
  ["freeze facts for a transfer gone to the bank from the database", "BANK_FILE_FACTS_DB", factsMigration,
    " OR t.status <> 'locked' OR t.version <> b.transfer_version\n   OR NEW.serial", "\n   OR NEW.serial"],
  ["read the manifest for facts without its lock", "BANK_FILE_FACTS_RACE", factsMigration,
    "WHERE id=NEW.batch_id FOR SHARE;\n SELECT COALESCE", "WHERE id=NEW.batch_id;\n SELECT COALESCE"],
  ["read the manifest for a payee freeze without its lock", "BANK_FILE_FACTS_RACE", factsMigration,
    "WHERE id=NEW.batch_id FOR SHARE;\n IF b.voided_at", "WHERE id=NEW.batch_id;\n IF b.voided_at"],
  ["allocate a direct writer's serial without the mutex", "BANK_FILE_FACTS_RACE", factsMigration, " PERFORM pay_bank_file_serial_mutex();\n", ""],
  ["allocate the store's serial without the mutex", "BANK_FILE_FACTS_RACE", store, "await client.query(\"SELECT pay_bank_file_serial_mutex()\");", ""],
  // Checking the date after the serial wait (not before) has no mutant: only a wait across Kuwait midnight shows it.
  ["show summaries to anyone", "BANK_FILE_SUMMARIES", store, "if (!t || !(await this.#sees(client, principalId, t.company_id)))", "if (!t)"],
  ["summarise the oldest manifest first", "BANK_FILE_SUMMARIES", store, "WHERE b.transfer_id = $1 ORDER BY b.prepared_at DESC, b.id DESC", "WHERE b.transfer_id = $1 ORDER BY b.prepared_at, b.id"],
  ["continue with the oldest manifests first", "BANK_FILE_SUMMARIES_PLAN", store, "$3::uuid)\n  ORDER BY b.prepared_at DESC, b.id DESC", "$3::uuid)\n  ORDER BY b.prepared_at, b.id"],
  ["hide a void", "BANK_FILE_SUMMARIES", store, "voided: r.voided_at ? {", "voided: null && r.voided_at ? {"],
  ["hide a payee freeze", "BANK_FILE_SUMMARIES", store, "payees: r.payees_frozen_at ? {", "payees: null && r.payees_frozen_at ? {"],
  ["hide a file's facts", "BANK_FILE_SUMMARIES", store, "facts: r.format_id ? {", "facts: null && r.format_id ? {"],
  ["hide that a transfer was deleted", "BANK_FILE_SUMMARIES", store, "transferDeleted: t.deleted", "transferDeleted: false"],
  ["never offer another page", "BANK_FILE_SUMMARIES", store, "next: rows.length > BANK_FILE_SUMMARY_PAGE_SIZE ?", "next: false ?"],
  ["continue the wrong way from the cursor", "BANK_FILE_SUMMARIES", store, "(b.prepared_at, b.id) < ((SELECT c.prepared_at", "(b.prepared_at, b.id) > ((SELECT c.prepared_at"],
  ["continue including the cursor", "BANK_FILE_SUMMARIES", store, "(b.prepared_at, b.id) < ((SELECT c.prepared_at", "(b.prepared_at, b.id) <= ((SELECT c.prepared_at"],
  // Bounding by a row subquery, (SELECT c.prepared_at, c.id ...), has no mutant: PostgreSQL 17 also plans it as the same index range scan.
  ["page from one statement with a nullable cursor", "BANK_FILE_SUMMARIES_PLAN", store,
    "AND (b.prepared_at, b.id) < ((SELECT c.prepared_at FROM pay_bank_file_batches c WHERE c.id = $3 AND c.transfer_id = $1), $3::uuid)", "AND ($3::uuid IS NULL OR (b.prepared_at, b.id) < ((SELECT c.prepared_at FROM pay_bank_file_batches c WHERE c.id = $3 AND c.transfer_id = $1), $3::uuid))"],
  ["take another transfer's manifest as a cursor", "BANK_FILE_SUMMARIES", store, "WHERE id = $1 AND transfer_id = $2\", [after, transferId])).rowCount)", "WHERE id = $1 OR transfer_id = $2\", [after, transferId])).rowCount)"],
  // The repeatable-read snapshot has no mutant: the page is one statement, and only a concurrent writer
  // between the transfer read and the page read could show the difference.
  ["let facts be deleted", "BANK_FILE_FACTS_DB", factsMigration,
    "IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'bank file batch facts are frozen once'", "IF TG_OP = 'TRUNCATE' THEN RAISE EXCEPTION 'bank file batch facts are frozen once'"],
  ["allow truncating facts", "BANK_FILE_FACTS_DB", factsMigration,
    "CREATE TRIGGER pay_bank_file_batch_facts_no_truncate BEFORE TRUNCATE ON pay_bank_file_batch_facts FOR EACH STATEMENT EXECUTE FUNCTION pay_bank_file_rows_retained();", ""],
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

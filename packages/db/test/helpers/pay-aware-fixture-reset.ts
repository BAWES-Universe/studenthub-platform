import type pg from "pg";

/** Test-owner administration only. Never import from product code.
 * Require the exact attested local binding, or the hosted Platform CI scratch service.
 * PostgreSQL transactional DDL restores the guard on rollback, including failed
 * TRUNCATE/ENABLE. No session_replication_role or broad trigger disable is used.
 */
export function assertDisposableFixturePool(
  pool: { readonly options: { readonly connectionString?: string | undefined } },
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): void {
  const connectionString = pool.options.connectionString;
  if (!connectionString || env.DATABASE_URL !== connectionString) {
    throw new Error("Fixture reset requires the pool to use the exact DATABASE_URL binding");
  }
  const url = new URL(connectionString);
  if (!["postgres:", "postgresql:"].includes(url.protocol) ||
      !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      !/^\/[a-zA-Z0-9_]+$/.test(url.pathname) || ["/postgres", "/template0", "/template1"].includes(url.pathname) || url.search || url.hash) {
    throw new Error("Fixture reset requires an explicit local disposable database");
  }
  // The application-checks and db-mutation-checks jobs each provision this
  // service for their own job. A matching database name or loopback address
  // alone is not a CI attestation.
  const hostedScratch =
    env.GITHUB_ACTIONS === "true" &&
    env.RUNNER_ENVIRONMENT === "github-hosted" &&
    env.GITHUB_REPOSITORY?.toLowerCase() === "bawes-universe/studenthub-platform" &&
    env.GITHUB_WORKFLOW === "Platform CI" &&
    (env.GITHUB_JOB === "application-checks" || env.GITHUB_JOB === "db-mutation-checks") &&
    /^(pull_request|push)$/.test(env.GITHUB_EVENT_NAME ?? "") &&
    /^[1-9][0-9]*$/.test(env.GITHUB_RUN_ID ?? "") &&
    url.hostname === "localhost" && url.port === "55432" &&
    url.pathname === "/studenthub_authz" && url.username === "postgres";
  if (!hostedScratch && env.TEST_DISPOSABLE_DATABASE_URL !== connectionString) {
    throw new Error("Fixture reset requires the hosted scratch service or explicit TEST_DISPOSABLE_DATABASE_URL attestation");
  }
}

const guards = [
  ["pay_transfers", "pay_transfers_no_truncate"],
  ["pay_transfer_lines", "pay_transfer_lines_no_truncate"],
  ["pay_line_audit", "pay_line_audit_no_truncate"],
  ["pay_generation_claims", "pay_generation_claims_no_truncate"],
  ["pay_generation_roots", "pay_generation_roots_no_truncate"],
  ["pay_generation_receipts", "pay_generation_receipts_no_truncate"],
  ["id_cards", "id_cards_no_truncate"],
  ["id_card_events", "id_card_events_no_truncate"],
  ["id_card_public_views", "id_card_public_views_no_truncate"],
  // A principals or organizations reset cascades into the work lane's history.
  ["work_standup_answers", "work_standup_answers_no_truncate"],
  ["work_standup_questions", "work_standup_questions_no_truncate"],
  ["work_assignments", "work_assignments_no_truncate"],
  ["work_events", "work_events_no_truncate"],
  ["work_sessions", "work_sessions_no_truncate"],
  ["work_decisions", "work_decisions_no_truncate"],
  ["work_appeals", "work_appeals_no_truncate"],
  ["work_appeal_updates", "work_appeal_updates_no_truncate"],
  ["work_staff_sessions", "work_staff_sessions_no_truncate"],
  ["work_staff_leave", "work_staff_leave_no_truncate"],
  ["work_staff_expenses", "work_staff_expenses_no_truncate"],
  // The lifecycle audit has a statement-level retention guard as well.
  ["pay_transfer_lifecycle_history", "pay_transfer_lifecycle_history_no_truncate"],
  // Transfer invoices (invoices lane) cascade from pay_transfers and organizations.
  ["transfer_invoice", "transfer_invoice_no_truncate"],
  ["transfer_invoice_credit", "transfer_invoice_credit_no_truncate"],
  // Bank result files (invoices lane) cascade from principals and pay_transfer_lines.
  ["bank_result_files", "bank_result_files_no_truncate"],
  ["bank_result_rows", "bank_result_rows_no_truncate"],
  ["bank_result_confirmations", "bank_result_confirmations_no_truncate"],
  // Bank file manifests (invoices lane, A-19) cascade from principals, pay_transfers and pay_transfer_lines.
  ["pay_bank_file_batches", "pay_bank_file_batches_no_truncate"],
  ["pay_bank_file_batch_lines", "pay_bank_file_batch_lines_no_truncate"],
  ["pay_bank_file_payee_freezes", "pay_bank_file_payee_freezes_no_truncate"],
  ["pay_bank_file_payees", "pay_bank_file_payees_no_truncate"],
  ["pay_bank_file_batch_facts", "pay_bank_file_batch_facts_no_truncate"],
  // Legacy pay history (cutover lane, M-5) cascades from principals, organizations and stores.
  ["legacy_pay_history_transfers", "legacy_pay_history_transfers_no_truncate"],
  ["legacy_pay_history_children", "legacy_pay_history_children_no_truncate"],
  ["legacy_pay_history_lines", "legacy_pay_history_lines_no_truncate"],
  // Legacy checklist ticks (cutover lane, recruit C2) cascade from organizations through imported requests.
  ["recruit_legacy_checklist_ticks", "recruit_legacy_checklist_ticks_no_truncate"],
  // Legacy stories (cutover lane, recruit S1) cascade from principals and organizations through imported cards and requests.
  ["recruit_legacy_stories", "recruit_legacy_stories_no_truncate"],
] as const;

export async function resetPayAwareFixture(pool: pg.Pool, statement: string): Promise<void> {
  assertDisposableFixturePool(pool);
  if (!/^TRUNCATE [a-z_, ]+(?: RESTART IDENTITY)? CASCADE$/.test(statement)) {
    throw new Error("Fixture reset accepts only a static TRUNCATE table list");
  }
  const client = await pool.connect();
  let destroy = false;
  try {
    await client.query("BEGIN");
    for (const [table, trigger] of guards) await client.query(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`);
    await client.query(statement);
    for (const [table, trigger] of guards) await client.query(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`);
    await client.query("COMMIT");
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { destroy = true; }
    throw error;
  } finally {
    client.release(destroy);
  }
}

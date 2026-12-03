-- Cutover lane, M-5 finance history (GPT desk verdict, #393 comment 7364941808): legacy transfers and
-- their candidate lines as a separate, tagged, immutable legacy-history read model. These tables are
-- not pay: nothing in the pay lane (pay_transfers, pay_transfer_lines, generation, lifecycle, export,
-- settlement, invoices) references them, and they reference nothing in pay. Rows come only from the
-- importer (`tools/legacy-import/src/m5-pay.ts` plans them), keyed by legacy ref with the plan's
-- digest: a replay with the same digest is unchanged; another digest is a conflict, reported and
-- never overwritten. Once written a row is never updated or removed. Ids, dates, statuses, amounts
-- and flags only: no beneficiary name, IBAN, email, confirmation id or note text.

CREATE TABLE legacy_pay_history_transfers (
  legacy_ref text PRIMARY KEY CHECK (legacy_ref = 'lht:' || legacy_transfer_id),
  legacy_transfer_id text NOT NULL UNIQUE CHECK (legacy_transfer_id ~ '^[1-9][0-9]{0,18}$'),
  source text NOT NULL DEFAULT 'legacy' CHECK (source = 'legacy'),
  org_id text NOT NULL REFERENCES organizations(id),
  period_start date NOT NULL,
  period_end date NOT NULL,
  currency_code text NOT NULL CHECK (currency_code = 'KWD'),
  legacy_status text NOT NULL CHECK (legacy_status IN ('locked', 'payment_sent', 'distributing', 'complete')),
  candidate_total numeric(12, 3) NOT NULL CHECK (candidate_total >= 0),
  company_total numeric(12, 3) NOT NULL CHECK (company_total >= 0),
  digest char(64) NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
  imported_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX legacy_pay_history_transfers_org ON legacy_pay_history_transfers (org_id, period_start);

-- A child transfer is one sub-company's share of its parent: status and ownership only, no amounts.
CREATE TABLE legacy_pay_history_children (
  legacy_transfer_id text PRIMARY KEY CHECK (legacy_transfer_id ~ '^[1-9][0-9]{0,18}$'),
  transfer_ref text NOT NULL REFERENCES legacy_pay_history_transfers(legacy_ref),
  org_id text NOT NULL REFERENCES organizations(id),
  legacy_status text NOT NULL CHECK (legacy_status IN ('locked', 'payment_sent', 'distributing', 'complete')),
  UNIQUE (transfer_ref, org_id)
);

CREATE TABLE legacy_pay_history_lines (
  legacy_ref text PRIMARY KEY CHECK (legacy_ref = 'lhl:' || legacy_line_id),
  legacy_line_id text NOT NULL UNIQUE CHECK (legacy_line_id ~ '^[1-9][0-9]{0,18}$'),
  transfer_ref text NOT NULL REFERENCES legacy_pay_history_transfers(legacy_ref),
  source text NOT NULL DEFAULT 'legacy' CHECK (source = 'legacy'),
  person_id text NOT NULL REFERENCES principals(id),
  store_id uuid NOT NULL REFERENCES organization_stores(id),
  org_id text NOT NULL REFERENCES organizations(id),
  currency_code text NOT NULL CHECK (currency_code = 'KWD'),
  candidate_total numeric(12, 3) NOT NULL CHECK (candidate_total >= 0),
  company_total numeric(12, 3) NOT NULL CHECK (company_total >= 0),
  contract_type text NOT NULL CHECK (contract_type IN ('HOURLY', 'MONTHLY_SALARY', 'FIXED_PRICE', 'none', 'unknown')),
  paid boolean NOT NULL,
  -- Settled only when legacy marked it paid and every governing transfer was complete.
  settled boolean NOT NULL CHECK (NOT settled OR paid),
  arithmetic text NOT NULL CHECK (arithmetic IN ('formula', 'commission_rounding', 'differs', 'not_checked')),
  digest char(64) NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
  imported_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX legacy_pay_history_lines_transfer ON legacy_pay_history_lines (transfer_ref);
CREATE INDEX legacy_pay_history_lines_person ON legacy_pay_history_lines (person_id);

-- Immutable: an imported row is history. A changed legacy row is a conflict for staff, never an update.
CREATE FUNCTION legacy_pay_history_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'legacy pay history is immutable' USING ERRCODE = '23514';
END;
$$;
CREATE TRIGGER legacy_pay_history_transfers_frozen BEFORE UPDATE OR DELETE ON legacy_pay_history_transfers
  FOR EACH ROW EXECUTE FUNCTION legacy_pay_history_frozen();
CREATE TRIGGER legacy_pay_history_transfers_no_truncate BEFORE TRUNCATE ON legacy_pay_history_transfers
  FOR EACH STATEMENT EXECUTE FUNCTION legacy_pay_history_frozen();
CREATE TRIGGER legacy_pay_history_children_frozen BEFORE UPDATE OR DELETE ON legacy_pay_history_children
  FOR EACH ROW EXECUTE FUNCTION legacy_pay_history_frozen();
CREATE TRIGGER legacy_pay_history_children_no_truncate BEFORE TRUNCATE ON legacy_pay_history_children
  FOR EACH STATEMENT EXECUTE FUNCTION legacy_pay_history_frozen();
CREATE TRIGGER legacy_pay_history_lines_frozen BEFORE UPDATE OR DELETE ON legacy_pay_history_lines
  FOR EACH ROW EXECUTE FUNCTION legacy_pay_history_frozen();
CREATE TRIGGER legacy_pay_history_lines_no_truncate BEFORE TRUNCATE ON legacy_pay_history_lines
  FOR EACH STATEMENT EXECUTE FUNCTION legacy_pay_history_frozen();

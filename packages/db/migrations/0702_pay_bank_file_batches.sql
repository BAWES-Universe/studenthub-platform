-- A-19 bank files, the prepare half of the bank file contract (docs/parity/bank-file-contract, section 6,
-- "Prepare/export local artifact"): a prepared-once manifest of exactly the lines of one locked transfer.
-- Depends on 0550 pay lines and 0562 lifecycle. No bank format, no file bytes, no payee bank details,
-- no transfer status change and no provider effect: rendering a file from a manifest is a later step.
CREATE TABLE pay_bank_file_batches (
 id uuid PRIMARY KEY,
 command_id uuid NOT NULL UNIQUE,
 transfer_id text NOT NULL,
 transfer_version integer NOT NULL CHECK (transfer_version >= 0),
 currency_code text NOT NULL,
 line_count integer NOT NULL CHECK (line_count > 0),
 candidate_total numeric(14,3) NOT NULL CHECK (candidate_total >= 0),
 manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
 prepared_by text NOT NULL REFERENCES principals(id),
 prepared_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 void_command_id uuid UNIQUE,
 void_reason text CHECK (void_reason IN ('transfer_changed','prepared_in_error')),
 voided_by text REFERENCES principals(id),
 voided_at timestamptz,
 FOREIGN KEY (transfer_id,currency_code) REFERENCES pay_transfers(id,currency_code),
 CHECK ((voided_at IS NULL) = (voided_by IS NULL) AND (voided_at IS NULL) = (void_reason IS NULL) AND (voided_at IS NULL) = (void_command_id IS NULL))
);
-- One live manifest per transfer; a line belongs to one transfer, so also one live membership per line.
CREATE UNIQUE INDEX pay_bank_file_batches_active ON pay_bank_file_batches(transfer_id) WHERE voided_at IS NULL;
CREATE TABLE pay_bank_file_batch_lines (
 batch_id uuid NOT NULL REFERENCES pay_bank_file_batches(id),
 position integer NOT NULL CHECK (position > 0),
 line_id text NOT NULL REFERENCES pay_transfer_lines(id),
 person_id text NOT NULL,
 candidate_total numeric(12,3) NOT NULL,
 PRIMARY KEY (batch_id,position),
 UNIQUE (batch_id,line_id)
);

-- A manifest is made only from a live locked transfer at exactly its current version.
CREATE FUNCTION pay_bank_file_batch_insert_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE t pay_transfers;
BEGIN
 SELECT * INTO t FROM pay_transfers WHERE id=NEW.transfer_id FOR SHARE;
 IF t.status <> 'locked' OR t.deleted OR t.version <> NEW.transfer_version OR NEW.voided_at IS NOT NULL THEN
  RAISE EXCEPTION 'a bank file manifest needs a locked transfer at its current version' USING ERRCODE='55000';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER pay_bank_file_batches_insert_guard BEFORE INSERT ON pay_bank_file_batches FOR EACH ROW EXECUTE FUNCTION pay_bank_file_batch_insert_guard();

-- Prepared once: only the single void may change a manifest, and nothing is ever deleted.
CREATE FUNCTION pay_bank_file_batch_update_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'bank file manifests are retained' USING ERRCODE='55000'; END IF;
 IF OLD.voided_at IS NOT NULL OR NEW.voided_at IS NULL
   OR (to_jsonb(NEW)-'void_command_id'-'void_reason'-'voided_by'-'voided_at') IS DISTINCT FROM (to_jsonb(OLD)-'void_command_id'-'void_reason'-'voided_by'-'voided_at') THEN
  RAISE EXCEPTION 'a bank file manifest is prepared once and voided at most once' USING ERRCODE='55000';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER pay_bank_file_batches_update_guard BEFORE UPDATE OR DELETE ON pay_bank_file_batches FOR EACH ROW EXECUTE FUNCTION pay_bank_file_batch_update_guard();

-- Each listed line is a line of the manifest's transfer, with that line's person and amount, added
-- only while the manifest is live.
CREATE FUNCTION pay_bank_file_batch_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE b pay_bank_file_batches; l pay_transfer_lines;
BEGIN
 IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'bank file manifest lines are immutable' USING ERRCODE='55000'; END IF;
 SELECT * INTO b FROM pay_bank_file_batches WHERE id=NEW.batch_id;
 SELECT * INTO l FROM pay_transfer_lines WHERE id=NEW.line_id;
 IF b.voided_at IS NOT NULL OR l.transfer_id IS DISTINCT FROM b.transfer_id
   OR l.person_id IS DISTINCT FROM NEW.person_id OR l.candidate_total IS DISTINCT FROM NEW.candidate_total THEN
  RAISE EXCEPTION 'a manifest line must be its transfer''s line as it stands' USING ERRCODE='55000';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER pay_bank_file_batch_lines_guard BEFORE INSERT OR UPDATE OR DELETE ON pay_bank_file_batch_lines FOR EACH ROW EXECUTE FUNCTION pay_bank_file_batch_line_guard();

-- At commit, a manifest lists every line of its transfer once, in positions 1..n, and its count and
-- total are exactly those lines'.
CREATE FUNCTION pay_bank_file_batch_complete() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE listed integer; positions integer; listed_total numeric; transfer_lines integer;
BEGIN
 SELECT count(*), COALESCE(max(position), 0), COALESCE(sum(candidate_total), 0) INTO listed, positions, listed_total
   FROM pay_bank_file_batch_lines WHERE batch_id=NEW.id;
 SELECT count(*) INTO transfer_lines FROM pay_transfer_lines WHERE transfer_id=NEW.transfer_id;
 IF listed <> NEW.line_count OR positions <> listed OR listed <> transfer_lines OR listed_total <> NEW.candidate_total THEN
  RAISE EXCEPTION 'a bank file manifest must list exactly its transfer''s lines' USING ERRCODE='55000';
 END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER pay_bank_file_batches_complete AFTER INSERT ON pay_bank_file_batches DEFERRABLE INITIALLY DEFERRED
 FOR EACH ROW EXECUTE FUNCTION pay_bank_file_batch_complete();

CREATE FUNCTION pay_bank_file_rows_retained() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'bank file manifests are retained' USING ERRCODE='55000'; END $$;
CREATE TRIGGER pay_bank_file_batches_no_truncate BEFORE TRUNCATE ON pay_bank_file_batches FOR EACH STATEMENT EXECUTE FUNCTION pay_bank_file_rows_retained();
CREATE TRIGGER pay_bank_file_batch_lines_no_truncate BEFORE TRUNCATE ON pay_bank_file_batch_lines FOR EACH STATEMENT EXECUTE FUNCTION pay_bank_file_rows_retained();

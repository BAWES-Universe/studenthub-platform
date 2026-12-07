-- A-19 bank files, step two of the prepare half (docs/parity/bank-file-contract, section 6): the payee snapshot.
-- A live manifest's payees are frozen once, all together, from each line's person's own bank details as they stand
-- (0183) and the bank's catalogue entry (0146, 0197), so a file rendered later never reads a mutable profile.
-- Depends on 0702. No bank format, no file bytes, no transfer status change and no provider effect.

-- 0702 follow-up: one completeness check per manifest instead of one per line. A line can still never join a
-- prepared manifest: its position must be within the manifest's count, and positions 1..n are already taken.
DROP TRIGGER pay_bank_file_batch_lines_complete ON pay_bank_file_batch_lines;
DROP FUNCTION pay_bank_file_batch_line_complete();
CREATE OR REPLACE FUNCTION pay_bank_file_batch_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE b pay_bank_file_batches; l pay_transfer_lines;
BEGIN
 IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'bank file manifest lines are immutable' USING ERRCODE='55000'; END IF;
 SELECT * INTO b FROM pay_bank_file_batches WHERE id=NEW.batch_id;
 SELECT * INTO l FROM pay_transfer_lines WHERE id=NEW.line_id;
 IF b.voided_at IS NOT NULL OR NEW.position > b.line_count OR l.transfer_id IS DISTINCT FROM b.transfer_id
   OR l.person_id IS DISTINCT FROM NEW.person_id OR l.candidate_total IS DISTINCT FROM NEW.candidate_total THEN
  RAISE EXCEPTION 'a manifest line must be its transfer''s line as it stands' USING ERRCODE='55000';
 END IF;
 RETURN NEW;
END $$;

CREATE TABLE pay_bank_file_payee_freezes (
 batch_id uuid PRIMARY KEY REFERENCES pay_bank_file_batches(id),
 command_id uuid NOT NULL UNIQUE,
 payee_count integer NOT NULL CHECK (payee_count > 0),
 payees_sha256 text NOT NULL CHECK (payees_sha256 ~ '^[0-9a-f]{64}$'),
 frozen_by text NOT NULL REFERENCES principals(id),
 frozen_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
-- One row per manifest line. The bank's routing fields are copied from its payment details when it has them,
-- all four or none; whether a format needs them is the format's question, not this table's.
CREATE TABLE pay_bank_file_payees (
 batch_id uuid NOT NULL REFERENCES pay_bank_file_payee_freezes(batch_id),
 position integer NOT NULL,
 bank_id uuid NOT NULL,
 bank_name text NOT NULL,
 swift_code text,
 iban_bank_code text,
 abk_code text,
 transfer_type text,
 iban text NOT NULL CHECK (candidate_iban_valid(iban)),
 beneficiary_name text NOT NULL CHECK (candidate_beneficiary_name_valid(beneficiary_name)),
 PRIMARY KEY (batch_id, position),
 FOREIGN KEY (batch_id, position) REFERENCES pay_bank_file_batch_lines(batch_id, position),
 CHECK ((swift_code IS NULL) = (iban_bank_code IS NULL) AND (swift_code IS NULL) = (abk_code IS NULL) AND (swift_code IS NULL) = (transfer_type IS NULL))
);

-- The payee source a freeze copies: for each line of a manifest, in position order, its person's bank details and
-- the bank's catalogue entry, or nulls where the person has none. The only reader of 0183's table outside the
-- bank-details store, for Finance's bank file alone.
CREATE FUNCTION pay_bank_file_payee_source(batch uuid)
RETURNS TABLE("position" integer, bank_id uuid, bank_name text, swift_code text, iban_bank_code text, abk_code text, transfer_type text,
  iban text, beneficiary_name text)
LANGUAGE sql STABLE AS $$
 SELECT l.position, d.bank_id, c.name, p.swift_code, p.iban_bank_code, p.abk_code, p.transfer_type, d.iban, d.beneficiary_name
 FROM pay_bank_file_batch_lines l
 LEFT JOIN candidate_bank_details d ON d.principal_id = l.person_id
 LEFT JOIN catalogue_items c ON c.id = d.bank_id
 LEFT JOIN catalogue_bank_payment_details p ON p.bank_id = d.bank_id
 WHERE l.batch_id = batch ORDER BY l.position
$$;

-- A freeze is made only for a live manifest whose transfer is still locked at the manifest's version. Every
-- transition bumps the version, so a transfer unlocked and locked again since is at another version.
CREATE FUNCTION pay_bank_file_payee_freeze_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE b pay_bank_file_batches; t pay_transfers;
BEGIN
 IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'a payee snapshot is frozen once' USING ERRCODE='55000'; END IF;
 SELECT * INTO b FROM pay_bank_file_batches WHERE id=NEW.batch_id;
 SELECT * INTO t FROM pay_transfers WHERE id=b.transfer_id FOR SHARE;
 IF b.voided_at IS NOT NULL OR t.deleted OR t.status <> 'locked' OR t.version <> b.transfer_version
   OR NEW.payee_count <> b.line_count THEN
  RAISE EXCEPTION 'payees are frozen only for a live manifest of a locked transfer at its version' USING ERRCODE='55000';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER pay_bank_file_payee_freezes_guard BEFORE INSERT OR UPDATE OR DELETE ON pay_bank_file_payee_freezes
 FOR EACH ROW EXECUTE FUNCTION pay_bank_file_payee_freeze_guard();

-- Each payee row is exactly what the source gives for its line at that moment: no other account, name or bank.
CREATE FUNCTION pay_bank_file_payee_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s record;
BEGIN
 IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'a frozen payee is immutable' USING ERRCODE='55000'; END IF;
 SELECT * INTO s FROM pay_bank_file_payee_source(NEW.batch_id) src WHERE src.position = NEW.position;
 IF (s.bank_id, s.bank_name, s.swift_code, s.iban_bank_code, s.abk_code, s.transfer_type, s.iban, s.beneficiary_name)
   IS DISTINCT FROM (NEW.bank_id, NEW.bank_name, NEW.swift_code, NEW.iban_bank_code, NEW.abk_code, NEW.transfer_type, NEW.iban, NEW.beneficiary_name) THEN
  RAISE EXCEPTION 'a frozen payee must be its line''s person''s bank details as they stand' USING ERRCODE='55000';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER pay_bank_file_payees_guard BEFORE INSERT OR UPDATE OR DELETE ON pay_bank_file_payees
 FOR EACH ROW EXECUTE FUNCTION pay_bank_file_payee_guard();

-- At commit, a freeze has one payee for every line of its manifest. Positions are bounded by the manifest's lines
-- (foreign key) and unique, so a payee can never be added after the freeze committed.
CREATE FUNCTION pay_bank_file_payee_freeze_complete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF (SELECT count(*) FROM pay_bank_file_payees WHERE batch_id=NEW.batch_id) <> NEW.payee_count THEN
  RAISE EXCEPTION 'a payee snapshot must cover every line of its manifest' USING ERRCODE='55000';
 END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER pay_bank_file_payee_freezes_complete AFTER INSERT ON pay_bank_file_payee_freezes DEFERRABLE INITIALLY DEFERRED
 FOR EACH ROW EXECUTE FUNCTION pay_bank_file_payee_freeze_complete();

CREATE TRIGGER pay_bank_file_payee_freezes_no_truncate BEFORE TRUNCATE ON pay_bank_file_payee_freezes FOR EACH STATEMENT EXECUTE FUNCTION pay_bank_file_rows_retained();
CREATE TRIGGER pay_bank_file_payees_no_truncate BEFORE TRUNCATE ON pay_bank_file_payees FOR EACH STATEMENT EXECUTE FUNCTION pay_bank_file_rows_retained();

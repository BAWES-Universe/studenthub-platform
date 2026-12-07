-- A-19 bank files, step three of the prepare half (docs/parity/bank-file-contract, section 6): the batch facts.
-- Once a manifest's payees are frozen, its file's own facts are frozen once too, bound to the manifest and to the
-- approved format and version it will be rendered in: a serial, unique across all bank files and never reused, and
-- the effective date Finance chose. A render reads these, never a clock, a counter or configuration.
-- The debit account context is not here: no StudentHub source holds it, and section 7 holds it until an authorized
-- operator attests it. Depends on 0703. No file bytes, no transfer status change and no provider effect.

-- 0703 follow-up: a freeze reads each person's bank details and the database then checks every row against them.
-- Locking those rows first keeps a concurrent edit from landing between the two, so the freeze sees one state.
CREATE FUNCTION pay_bank_file_lock_payees(batch uuid) RETURNS void LANGUAGE plpgsql VOLATILE AS $$
BEGIN
 PERFORM 1 FROM candidate_bank_details d JOIN pay_bank_file_batch_lines l ON l.person_id = d.principal_id
 WHERE l.batch_id = batch ORDER BY d.principal_id FOR SHARE OF d;
END $$;

CREATE TABLE pay_bank_file_batch_facts (
 batch_id uuid PRIMARY KEY REFERENCES pay_bank_file_payee_freezes(batch_id),
 command_id uuid NOT NULL UNIQUE,
 format_id text NOT NULL CHECK (format_id ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
 format_version text NOT NULL CHECK (format_version ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$'),
 serial integer NOT NULL UNIQUE CHECK (serial > 0),
 effective_date date NOT NULL,
 frozen_by text NOT NULL REFERENCES principals(id),
 frozen_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- One lock order for every writer of a manifest's freeze or facts: the transfer row, then (for facts) the serial
-- mutex, then the manifest row itself, read again under its own lock. The store takes the transfer first for every
-- prepare, void, freeze and facts command; a void written straight to the table holds the manifest row, so a freeze
-- or facts insert racing it waits for that void and then sees it.
--
-- Facts are frozen only for a live manifest whose transfer is still locked at the manifest's version, with the next
-- serial and an effective date no earlier than the Kuwait date of the freeze. Serials are allocated one at a time
-- under one transaction mutex that the store takes too, before its INSERT. A table lock here would be an upgrade
-- from the INSERT's own lock and could deadlock two direct writers; an advisory lock conflicts with nothing else.
-- So serials run 1, 2, 3 with no gap and none is ever used twice. Never changed, never deleted.
CREATE FUNCTION pay_bank_file_serial_mutex() RETURNS void LANGUAGE sql VOLATILE AS $$
 SELECT pg_advisory_xact_lock(hashtextextended('pay_bank_file_batch_facts.serial', 704))
$$;
CREATE FUNCTION pay_bank_file_batch_facts_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE b pay_bank_file_batches; t pay_transfers; next_serial integer;
BEGIN
 IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'bank file batch facts are frozen once' USING ERRCODE='55000'; END IF;
 SELECT * INTO t FROM pay_transfers WHERE id=(SELECT transfer_id FROM pay_bank_file_batches WHERE id=NEW.batch_id) FOR SHARE;
 PERFORM pay_bank_file_serial_mutex();
 SELECT * INTO b FROM pay_bank_file_batches WHERE id=NEW.batch_id FOR SHARE;
 SELECT COALESCE(max(serial), 0) + 1 INTO next_serial FROM pay_bank_file_batch_facts;
 IF b.voided_at IS NOT NULL OR t.deleted OR t.status <> 'locked' OR t.version <> b.transfer_version
   OR NEW.serial <> next_serial OR NEW.effective_date < (clock_timestamp() AT TIME ZONE 'Asia/Kuwait')::date THEN
  RAISE EXCEPTION 'batch facts are frozen only for a live manifest of a locked transfer, with the next serial' USING ERRCODE='55000';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER pay_bank_file_batch_facts_guard BEFORE INSERT OR UPDATE OR DELETE ON pay_bank_file_batch_facts
 FOR EACH ROW EXECUTE FUNCTION pay_bank_file_batch_facts_guard();
CREATE TRIGGER pay_bank_file_batch_facts_no_truncate BEFORE TRUNCATE ON pay_bank_file_batch_facts FOR EACH STATEMENT EXECUTE FUNCTION pay_bank_file_rows_retained();

-- 0703 follow-up, the same lock order for a payee freeze: the transfer, then the manifest row read under its lock, so a
-- void written straight to the table and racing the freeze is seen.
CREATE OR REPLACE FUNCTION pay_bank_file_payee_freeze_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE b pay_bank_file_batches; t pay_transfers;
BEGIN
 IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'a payee snapshot is frozen once' USING ERRCODE='55000'; END IF;
 SELECT * INTO t FROM pay_transfers WHERE id=(SELECT transfer_id FROM pay_bank_file_batches WHERE id=NEW.batch_id) FOR SHARE;
 SELECT * INTO b FROM pay_bank_file_batches WHERE id=NEW.batch_id FOR SHARE;
 IF b.voided_at IS NOT NULL OR t.deleted OR t.status <> 'locked' OR t.version <> b.transfer_version
   OR NEW.payee_count <> b.line_count THEN
  RAISE EXCEPTION 'payees are frozen only for a live manifest of a locked transfer at its version' USING ERRCODE='55000';
 END IF;
 RETURN NEW;
END $$;

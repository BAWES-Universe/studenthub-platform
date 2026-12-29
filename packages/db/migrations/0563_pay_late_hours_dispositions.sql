-- F2 late hours. A generation claim covers a person's contract for a whole period. Hours approved
-- in that period after it was generated (a session created or approved later) are paid by no line,
-- and the claim keeps any later generation of the period from paying them. Every later generation
-- of the company shows them as late hours and holds until Finance records what became of each
-- one, once: paid by a line Finance added, or waived with a reason. Depends on 0556.
CREATE TABLE pay_late_hours_dispositions (
 root_id text PRIMARY KEY,
 claim_line_id text NOT NULL REFERENCES pay_generation_claims(line_id),
 kind text NOT NULL CHECK (kind IN ('paid','waived')),
 paid_line_id text REFERENCES pay_transfer_lines(id),
 reason text CHECK (reason IS NULL OR (reason = btrim(reason) AND char_length(reason) BETWEEN 1 AND 500)),
 command_id uuid NOT NULL UNIQUE,
 decided_by text NOT NULL REFERENCES principals(id),
 decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK ((kind = 'paid') = (paid_line_id IS NOT NULL)),
 CHECK ((kind = 'waived') = (reason IS NOT NULL)),
 CHECK (root_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
);
CREATE INDEX pay_late_hours_dispositions_claim ON pay_late_hours_dispositions(claim_line_id);
CREATE FUNCTION pay_late_hours_disposition_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'late hours dispositions are append-only' USING ERRCODE = '23514'; END $$;
CREATE TRIGGER pay_late_hours_dispositions_append_only BEFORE UPDATE OR DELETE ON pay_late_hours_dispositions
 FOR EACH ROW EXECUTE FUNCTION pay_late_hours_disposition_immutable();
-- One lock per session lineage, shared by every writer of the two sides: a disposition (here and in
-- PostgresLateHoursDispositions.decide) and a generated root (pay_generation_roots, below). Each side checks the
-- other only after taking it, on a fresh snapshot, so a lineage is either paid by generation or settled by
-- Finance, never both, whichever commits first.
CREATE FUNCTION pay_late_hours_lineage_lock(root text) RETURNS void LANGUAGE sql AS $$ SELECT pg_advisory_xact_lock(hashtextextended(root, 563)) $$;
CREATE FUNCTION pay_late_hours_disposition_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 PERFORM pay_late_hours_lineage_lock(NEW.root_id);
 IF EXISTS (SELECT 1 FROM pay_generation_roots r WHERE r.root_id = NEW.root_id) THEN
  RAISE EXCEPTION 'a generated line pays these hours' USING ERRCODE = '23514';
 END IF;
 IF NEW.paid_line_id IS NOT NULL AND (
   EXISTS (SELECT 1 FROM pay_generation_claims c WHERE c.line_id = NEW.paid_line_id)
   OR NOT EXISTS (SELECT 1 FROM pay_transfer_lines l JOIN pay_generation_claims c ON c.line_id = NEW.claim_line_id
     JOIN pay_transfers lt ON lt.id = l.transfer_id JOIN pay_transfers ct ON ct.id = c.transfer_id
     WHERE l.id = NEW.paid_line_id AND l.person_id = c.person_id AND lt.company_id = ct.company_id
       AND l.candidate_total > 0 AND NOT lt.deleted AND lt.status <> 'cancelled')) THEN
  RAISE EXCEPTION 'late hours are paid by a standing line Finance added for the same person and company' USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER pay_late_hours_dispositions_check BEFORE INSERT ON pay_late_hours_dispositions
 FOR EACH ROW EXECUTE FUNCTION pay_late_hours_disposition_check();
-- The other side: generation never reserves a lineage Finance has settled.
CREATE FUNCTION pay_generation_root_settled_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 PERFORM pay_late_hours_lineage_lock(NEW.root_id);
 IF EXISTS (SELECT 1 FROM pay_late_hours_dispositions d WHERE d.root_id = NEW.root_id) THEN
  RAISE EXCEPTION 'Finance has settled these hours as late hours' USING ERRCODE = '23505';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER pay_generation_roots_settled_check BEFORE INSERT ON pay_generation_roots
 FOR EACH ROW EXECUTE FUNCTION pay_generation_root_settled_check();
-- A line that pays late hours keeps paying them: its person, transfer, currency and amounts can't change, and its
-- transfer can't be deleted or cancelled, while a paid disposition names it. (The foreign key keeps the row.) Every
-- edit locks the line or transfer row first, and decide holds both FOR SHARE, so an edit and a decision serialize.
CREATE FUNCTION pay_late_hours_paid_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF (NEW.person_id, NEW.transfer_id, NEW.currency_code, NEW.candidate_total, NEW.company_total)
     IS DISTINCT FROM (OLD.person_id, OLD.transfer_id, OLD.currency_code, OLD.candidate_total, OLD.company_total)
   AND EXISTS (SELECT 1 FROM pay_late_hours_dispositions d WHERE d.paid_line_id = OLD.id) THEN
  RAISE EXCEPTION 'this line pays late hours, so its amounts are kept' USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER pay_transfer_lines_late_hours_guard BEFORE UPDATE ON pay_transfer_lines
 FOR EACH ROW EXECUTE FUNCTION pay_late_hours_paid_line_guard();
CREATE FUNCTION pay_late_hours_paid_transfer_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF ((NEW.deleted AND NOT OLD.deleted) OR (NEW.status = 'cancelled' AND OLD.status <> 'cancelled'))
   AND EXISTS (SELECT 1 FROM pay_transfer_lines l JOIN pay_late_hours_dispositions d ON d.paid_line_id = l.id WHERE l.transfer_id = OLD.id) THEN
  RAISE EXCEPTION 'this transfer pays late hours, so it is kept' USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER pay_transfers_late_hours_guard BEFORE UPDATE ON pay_transfers
 FOR EACH ROW EXECUTE FUNCTION pay_late_hours_paid_transfer_guard();

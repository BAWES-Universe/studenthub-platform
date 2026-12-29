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
CREATE FUNCTION pay_late_hours_disposition_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS (SELECT 1 FROM pay_generation_roots r WHERE r.root_id = NEW.root_id) THEN
  RAISE EXCEPTION 'a generated line pays these hours' USING ERRCODE = '23514';
 END IF;
 IF NEW.paid_line_id IS NOT NULL AND (
   EXISTS (SELECT 1 FROM pay_generation_claims c WHERE c.line_id = NEW.paid_line_id)
   OR NOT EXISTS (SELECT 1 FROM pay_transfer_lines l JOIN pay_generation_claims c ON c.line_id = NEW.claim_line_id
     JOIN pay_transfers lt ON lt.id = l.transfer_id JOIN pay_transfers ct ON ct.id = c.transfer_id
     WHERE l.id = NEW.paid_line_id AND l.person_id = c.person_id AND lt.company_id = ct.company_id)) THEN
  RAISE EXCEPTION 'late hours are paid by a line Finance added for the same person and company' USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER pay_late_hours_dispositions_check BEFORE INSERT ON pay_late_hours_dispositions
 FOR EACH ROW EXECUTE FUNCTION pay_late_hours_disposition_check();

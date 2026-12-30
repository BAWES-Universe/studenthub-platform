-- F2 late hours. A generation claim covers a person's contract for a whole period. Hours approved
-- in that period after it was generated (a session created or approved later) are paid by no line,
-- and the claim keeps any later generation of the period from paying them. Every later generation
-- of the company shows them as late hours and holds until Finance records what became of each
-- lineage: paid by an amount of a line Finance added, or waived with a reason. Depends on 0556.
-- Late hours are paid in KWD only: the paying line, its transfer and the claimed transfer are all KWD. No conversion.
--
-- A decision is bound to the exact Work it reviewed (pay_late_hours_work_version: the whole session
-- chain from the root, every session's state). It is immutable. If the Work changes afterwards
-- (corrected, re-decided, rejected, moved), the decision no longer matches, the lineage is listed and
-- holds again as changed after settlement, and Finance records a new decision for the new version.
-- A lineage with any decision is never generated: generation leaves it out, and its root is refused.

-- The version of a lineage's Work: every session of the chain from the root, with its state.
-- The version hashes timestamptz values as text, so it is pinned to UTC: the same work gives the same version whatever
-- the session's TimeZone, and a settled lineage never stops matching after a config change.
CREATE FUNCTION pay_late_hours_work_version(root uuid) RETURNS text LANGUAGE sql STABLE SET timezone = 'UTC' AS $$
 WITH RECURSIVE chain(id, depth) AS (
   SELECT s.id, 0 FROM work_sessions s WHERE s.id = root
   UNION ALL SELECT n.id, c.depth + 1 FROM work_sessions n JOIN chain c ON n.corrects_session_id = c.id)
 SELECT 'lhv1:' || md5(COALESCE((SELECT jsonb_agg(jsonb_build_array(s.id, s.corrects_session_id, s.assignment_id, s.org_id, s.work_date,
     s.started_at, s.ended_at, s.duration_seconds, s.status, s.decision_id, s.status_changed_at, s.deleted_at) ORDER BY c.depth, s.id)
   FROM chain c JOIN work_sessions s ON s.id = c.id), '[]'::jsonb)::text)
$$;

CREATE TABLE pay_late_hours_dispositions (
 command_id uuid PRIMARY KEY,
 root_id text NOT NULL,
 work_version text NOT NULL CHECK (work_version ~ '^lhv1:[0-9a-f]{32}$'),
 claim_line_id text NOT NULL REFERENCES pay_generation_claims(line_id),
 kind text NOT NULL CHECK (kind IN ('paid','waived')),
 paid_line_id text REFERENCES pay_transfer_lines(id),
 amount numeric(12,3) CHECK (amount IS NULL OR amount > 0),
 reason text CHECK (reason IS NULL OR (reason = btrim(reason) AND char_length(reason) BETWEEN 1 AND 500)),
 decided_by text NOT NULL REFERENCES principals(id),
 decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE (root_id, work_version),
 CHECK ((kind = 'paid') = (paid_line_id IS NOT NULL)),
 CHECK ((kind = 'paid') = (amount IS NOT NULL)),
 CHECK ((kind = 'waived') = (reason IS NOT NULL)),
 CHECK (root_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
);
CREATE INDEX pay_late_hours_dispositions_claim ON pay_late_hours_dispositions(claim_line_id);
CREATE INDEX pay_late_hours_dispositions_line ON pay_late_hours_dispositions(paid_line_id) WHERE paid_line_id IS NOT NULL;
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
DECLARE line record; allocated numeric;
BEGIN
 PERFORM pay_late_hours_lineage_lock(NEW.root_id);
 IF EXISTS (SELECT 1 FROM pay_generation_roots r WHERE r.root_id = NEW.root_id) THEN
  RAISE EXCEPTION 'a generated line pays these hours' USING ERRCODE = '23514', CONSTRAINT = 'pay_late_hours_generated';
 END IF;
 IF NEW.work_version IS DISTINCT FROM pay_late_hours_work_version(NEW.root_id::uuid) THEN
  RAISE EXCEPTION 'the hours changed since they were reviewed' USING ERRCODE = '23514', CONSTRAINT = 'pay_late_hours_stale';
 END IF;
 IF NEW.paid_line_id IS NOT NULL THEN
  -- The paying transfer FOR SHARE, then the line FOR UPDATE: the order a line edit takes them in, so the two wait for
  -- each other and never deadlock. The line is locked, so two decisions on one line are allocated one after the other,
  -- and what it has left is read afterwards, in its own statement.
  PERFORM 1 FROM pay_transfers lt WHERE lt.id = (SELECT l.transfer_id FROM pay_transfer_lines l WHERE l.id = NEW.paid_line_id) FOR SHARE;
  SELECT l.candidate_total INTO line FROM pay_transfer_lines l JOIN pay_generation_claims c ON c.line_id = NEW.claim_line_id
    JOIN pay_transfers lt ON lt.id = l.transfer_id JOIN pay_transfers ct ON ct.id = c.transfer_id
   WHERE l.id = NEW.paid_line_id AND l.person_id = c.person_id AND lt.company_id = ct.company_id AND l.candidate_total > 0
     AND l.currency_code = 'KWD' AND lt.currency_code = 'KWD' AND ct.currency_code = 'KWD'
     AND NOT lt.deleted AND lt.status <> 'cancelled' AND NOT EXISTS (SELECT 1 FROM pay_generation_claims g WHERE g.line_id = l.id)
   FOR UPDATE OF l;
  IF NOT FOUND THEN
   RAISE EXCEPTION 'late hours are paid in KWD by a standing KWD line Finance added for the same person and company' USING ERRCODE = '23514', CONSTRAINT = 'pay_late_hours_invalid_line';
  END IF;
  SELECT COALESCE(sum(d.amount), 0) INTO allocated FROM pay_late_hours_dispositions d WHERE d.paid_line_id = NEW.paid_line_id;
  IF allocated + NEW.amount > line.candidate_total THEN
   RAISE EXCEPTION 'the line does not pay that much more' USING ERRCODE = '23514', CONSTRAINT = 'pay_late_hours_over_allocated';
  END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER pay_late_hours_dispositions_check BEFORE INSERT ON pay_late_hours_dispositions
 FOR EACH ROW EXECUTE FUNCTION pay_late_hours_disposition_check();
-- The other side: generation never reserves a lineage Finance has decided.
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
-- edit locks the line or transfer row first, and decide holds both until COMMIT, so an edit and a decision serialize.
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

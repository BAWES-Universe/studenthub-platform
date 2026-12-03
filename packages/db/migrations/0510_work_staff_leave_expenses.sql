-- Work lane: internal staff leave and expenses (legacy `staff_leave` and
-- `staff_expenses`, the staff app's leave and expense forms and lists, and the
-- admin app's lists, create and change-status). Like staff time, these are
-- StudentHub's own staff, not candidates working at companies.
--
-- Differences from legacy, on purpose:
-- - legacy let any signed-in staff member view, update or delete anyone's
--   request (no ownership check): a staff member reads and withdraws only
--   their own, and an operator admin decides;
-- - legacy deleted rows: a request is never removed. A staff member withdraws
--   a pending leave request (status `withdrawn`) or cancels a pending expense
--   (status `cancelled`), and the row stays;
-- - legacy set any status from any status: leave goes pending -> approved,
--   declined or withdrawn once; an expense goes pending -> approved or
--   cancelled, then approved -> reimbursed or cancelled, and reimbursed and
--   cancelled are final. Only a reimbursable expense is reimbursed;
-- - legacy edited an expense at any status: its content changes only while
--   pending, each edit adds one to `revision`, and a decision names the
--   revision it read, so an admin never approves an amount they didn't see;
-- - legacy kept the amount and VAT as floats: here numeric(12,3) with a
--   three-letter currency (legacy's default KWD);
-- - attachments (legacy `file`, pdf/doc/docx) come with the pages, not here.
--
-- `legacy_ref` and source 'import' are for the importer, as in 0505 and 0506.

CREATE TABLE work_staff_leave (
 id uuid PRIMARY KEY,
 staff_principal_id text NOT NULL REFERENCES principals(id),
 -- Legacy category 1 Vacation, 2 Sick Leave, anything else Casual Leave.
 kind text NOT NULL CHECK (kind IN ('vacation','sick','casual')),
 from_date date NOT NULL,
 to_date date NOT NULL,
 note text CHECK (note IS NULL OR char_length(note) BETWEEN 1 AND 2000),
 status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','declined','withdrawn')),
 -- Who filed it: the staff member, or an operator admin on their behalf (legacy admin create). Null on import.
 filed_by text REFERENCES principals(id),
 decided_by text REFERENCES principals(id),
 decided_at timestamptz,
 source text NOT NULL CHECK (source IN ('app','import')),
 legacy_ref text UNIQUE CHECK (legacy_ref IS NULL OR legacy_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$'),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK (from_date <= to_date),
 CHECK ((source = 'import') = (legacy_ref IS NOT NULL)),
 CHECK (source = 'import' OR filed_by IS NOT NULL),
 CHECK (status <> 'pending' OR (decided_by IS NULL AND decided_at IS NULL)),
 CHECK (status = 'pending' OR source = 'import' OR (decided_by IS NOT NULL AND decided_at IS NOT NULL))
);
CREATE INDEX work_staff_leave_staff_idx ON work_staff_leave(staff_principal_id, from_date DESC, id);
CREATE INDEX work_staff_leave_list_idx ON work_staff_leave(from_date DESC, id);

CREATE TABLE work_staff_expenses (
 id uuid PRIMARY KEY,
 staff_principal_id text NOT NULL REFERENCES principals(id),
 supplier text NOT NULL CHECK (char_length(supplier) BETWEEN 1 AND 225),
 category text NOT NULL CHECK (category IN ('accommodations','company_resources','education_training','meals','miscellaneous','rent_utilities','software_license','travel')),
 purchase_date date NOT NULL,
 amount numeric(12,3) NOT NULL CHECK (amount > 0),
 currency_code text NOT NULL CHECK (currency_code ~ '^[A-Z]{3}$'),
 vat numeric(12,3) CHECK (vat IS NULL OR (vat >= 0 AND vat <= amount)),
 reimbursable boolean NOT NULL,
 description text CHECK (description IS NULL OR char_length(description) BETWEEN 1 AND 4000),
 status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','reimbursed','cancelled')),
 revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
 filed_by text REFERENCES principals(id),
 decided_by text REFERENCES principals(id),
 decided_at timestamptz,
 -- The second step after an approval (reimbursed, or cancelled after all) keeps the approval in decided_*.
 closed_by text REFERENCES principals(id),
 closed_at timestamptz,
 source text NOT NULL CHECK (source IN ('app','import')),
 legacy_ref text UNIQUE CHECK (legacy_ref IS NULL OR legacy_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$'),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK ((source = 'import') = (legacy_ref IS NOT NULL)),
 CHECK (source = 'import' OR filed_by IS NOT NULL),
 CHECK (status <> 'pending' OR (decided_by IS NULL AND decided_at IS NULL)),
 CHECK (status = 'pending' OR source = 'import' OR (decided_by IS NOT NULL AND decided_at IS NOT NULL)),
 CHECK (status IN ('reimbursed','cancelled') OR (closed_by IS NULL AND closed_at IS NULL)),
 CHECK (status <> 'reimbursed' OR source = 'import' OR (closed_by IS NOT NULL AND closed_at IS NOT NULL)),
 -- Only a reimbursable expense is ever reimbursed, on insert (imports included) as on update.
 CHECK (status <> 'reimbursed' OR reimbursable)
);
CREATE INDEX work_staff_expenses_staff_idx ON work_staff_expenses(staff_principal_id, purchase_date DESC, id);
CREATE INDEX work_staff_expenses_list_idx ON work_staff_expenses(purchase_date DESC, id);

CREATE FUNCTION enforce_work_staff_leave() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.id <> OLD.id OR NEW.staff_principal_id <> OLD.staff_principal_id OR NEW.kind <> OLD.kind OR NEW.from_date <> OLD.from_date
     OR NEW.to_date <> OLD.to_date OR NEW.note IS DISTINCT FROM OLD.note OR NEW.filed_by IS DISTINCT FROM OLD.filed_by
     OR NEW.source <> OLD.source OR NEW.legacy_ref IS DISTINCT FROM OLD.legacy_ref OR NEW.created_at <> OLD.created_at THEN
  RAISE EXCEPTION 'staff leave: only the decision is written' USING ERRCODE = '23514';
 END IF;
 IF OLD.status <> 'pending' OR NEW.status = 'pending' THEN
  RAISE EXCEPTION 'staff leave: a request is decided once, from pending' USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER work_staff_leave_enforce BEFORE UPDATE ON work_staff_leave FOR EACH ROW EXECUTE FUNCTION enforce_work_staff_leave();

CREATE FUNCTION enforce_work_staff_expense() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.id <> OLD.id OR NEW.staff_principal_id <> OLD.staff_principal_id OR NEW.filed_by IS DISTINCT FROM OLD.filed_by
     OR NEW.source <> OLD.source OR NEW.legacy_ref IS DISTINCT FROM OLD.legacy_ref OR NEW.created_at <> OLD.created_at THEN
  RAISE EXCEPTION 'staff expense: who and where it came from never change' USING ERRCODE = '23514';
 END IF;
 IF NEW.status = OLD.status THEN
  -- An edit: content only, while pending, one revision up.
  IF OLD.status <> 'pending' OR NEW.revision <> OLD.revision + 1 OR NEW.decided_by IS NOT NULL OR NEW.decided_at IS NOT NULL THEN
   RAISE EXCEPTION 'staff expense: only a pending expense is edited, one revision at a time' USING ERRCODE = '23514';
  END IF;
 ELSE
  -- A decision: status and its who and when only.
  IF NEW.revision <> OLD.revision OR NEW.supplier <> OLD.supplier OR NEW.category <> OLD.category OR NEW.purchase_date <> OLD.purchase_date
      OR NEW.amount <> OLD.amount OR NEW.currency_code <> OLD.currency_code OR NEW.vat IS DISTINCT FROM OLD.vat
      OR NEW.reimbursable <> OLD.reimbursable OR NEW.description IS DISTINCT FROM OLD.description THEN
   RAISE EXCEPTION 'staff expense: a decision changes the status only' USING ERRCODE = '23514';
  END IF;
  IF OLD.status = 'pending' AND NEW.status IN ('approved','cancelled') THEN
   IF NEW.decided_by IS NULL OR NEW.decided_at IS NULL OR NEW.closed_by IS NOT NULL OR NEW.closed_at IS NOT NULL THEN
    RAISE EXCEPTION 'staff expense: a decision from pending names who decided, and closes nothing' USING ERRCODE = '23514';
   END IF;
  ELSIF OLD.status = 'approved' AND (NEW.status = 'cancelled' OR (NEW.status = 'reimbursed' AND OLD.reimbursable)) THEN
   IF NEW.decided_by IS DISTINCT FROM OLD.decided_by OR NEW.decided_at IS DISTINCT FROM OLD.decided_at OR NEW.closed_by IS NULL OR NEW.closed_at IS NULL THEN
    RAISE EXCEPTION 'staff expense: closing an approved expense keeps the approval and names who closed it' USING ERRCODE = '23514';
   END IF;
  ELSE
   RAISE EXCEPTION 'staff expense: % to % is not a step', OLD.status, NEW.status USING ERRCODE = '23514';
  END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER work_staff_expenses_enforce BEFORE UPDATE ON work_staff_expenses FOR EACH ROW EXECUTE FUNCTION enforce_work_staff_expense();

CREATE FUNCTION refuse_work_staff_request_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'staff leave and expenses are never removed (%)', TG_TABLE_NAME USING ERRCODE = '23514'; END $$;
CREATE TRIGGER work_staff_leave_no_delete BEFORE DELETE ON work_staff_leave FOR EACH ROW EXECUTE FUNCTION refuse_work_staff_request_delete();
CREATE TRIGGER work_staff_expenses_no_delete BEFORE DELETE ON work_staff_expenses FOR EACH ROW EXECUTE FUNCTION refuse_work_staff_request_delete();

-- Row triggers don't fire on TRUNCATE (or a CASCADE from principals): refuse it per statement (0507).
CREATE TRIGGER work_staff_leave_no_truncate BEFORE TRUNCATE ON work_staff_leave FOR EACH STATEMENT EXECUTE FUNCTION refuse_work_truncate();
CREATE TRIGGER work_staff_expenses_no_truncate BEFORE TRUNCATE ON work_staff_expenses FOR EACH STATEMENT EXECUTE FUNCTION refuse_work_truncate();

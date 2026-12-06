-- Work lane: staff leave and expenses (0510), checks found in review.
--
-- - An expense amount is a number: numeric accepts 'NaN', and NaN passes
--   `amount > 0`, so it is refused by name (VAT is then held to a finite
--   amount by the existing `vat <= amount`).
-- - A request filed in the app starts pending. The update triggers already
--   allow only the decision steps; an insert of an already decided app row
--   would skip them. Imports keep their legacy status.

ALTER TABLE work_staff_expenses ADD CONSTRAINT work_staff_expenses_amount_number CHECK (amount <> 'NaN'::numeric);

CREATE FUNCTION enforce_work_staff_request_entry() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.source = 'app' AND NEW.status <> 'pending' THEN
  RAISE EXCEPTION 'staff % filed in the app starts pending', CASE TG_TABLE_NAME WHEN 'work_staff_leave' THEN 'leave' ELSE 'expense' END USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER work_staff_leave_entry BEFORE INSERT ON work_staff_leave FOR EACH ROW EXECUTE FUNCTION enforce_work_staff_request_entry();
CREATE TRIGGER work_staff_expenses_entry BEFORE INSERT ON work_staff_expenses FOR EACH ROW EXECUTE FUNCTION enforce_work_staff_request_entry();

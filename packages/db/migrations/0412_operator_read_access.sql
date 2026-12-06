-- Access lane A-20: read-only admin, the legacy admin_limited_access flag.
--
-- A read-only admin is a row here, never a row of grants: it adds no role and
-- no scope to the closed unions, so resolveActiveContext, every operator
-- write route and every company page cannot be satisfied by it. It opens
-- nothing by itself. Each read-only page (reports, people, organizations)
-- opts in separately and reads it through packages/access operatorReadAccess.
--
-- Only operator admins give and take it away, on the Access pages, through
-- the same preview and single-use confirm as a role change. Taking it away
-- sets revoked_at; a row is never deleted except with its principal.

CREATE TABLE operator_read_access (
  id             UUID PRIMARY KEY,
  principal_id   TEXT NOT NULL REFERENCES principals (id) ON DELETE CASCADE,
  granted_by     TEXT NOT NULL CHECK (char_length(granted_by) BETWEEN 1 AND 256),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  revoked_at     TIMESTAMPTZ,
  revoked_by     TEXT CHECK (revoked_by IS NULL OR char_length(revoked_by) BETWEEN 1 AND 256),
  CHECK ((revoked_at IS NULL) = (revoked_by IS NULL))
);

-- One live row per person.
CREATE UNIQUE INDEX operator_read_access_live_idx ON operator_read_access (principal_id) WHERE revoked_at IS NULL;
CREATE INDEX operator_read_access_principal_idx ON operator_read_access (principal_id, created_at DESC);

-- A live row can only be revoked, once; nothing else about a row changes.
CREATE FUNCTION operator_read_access_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'read-only admin access is revoked with revoked_at, never deleted' USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'INSERT' AND NEW.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'read-only admin access starts live' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' AND (OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL OR NEW.id IS DISTINCT FROM OLD.id
      OR NEW.principal_id <> OLD.principal_id OR NEW.granted_by IS DISTINCT FROM OLD.granted_by
      OR NEW.created_at IS DISTINCT FROM OLD.created_at) THEN
    RAISE EXCEPTION 'read-only admin access can only be revoked' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER operator_read_access_guard BEFORE INSERT OR UPDATE ON operator_read_access
  FOR EACH ROW EXECUTE FUNCTION operator_read_access_guard();
-- A principal's deletion cascades (ON DELETE CASCADE above); a direct DELETE is refused.
CREATE TRIGGER operator_read_access_no_delete BEFORE DELETE ON operator_read_access
  FOR EACH ROW WHEN (pg_trigger_depth() = 0) EXECUTE FUNCTION operator_read_access_guard();

-- Giving and taking it away is recorded with its own role value, at the
-- operator organization of the admin grant that allowed it, scope 'self'.
ALTER TABLE access_grant_events
  DROP CONSTRAINT access_grant_events_role_check,
  ADD CONSTRAINT access_grant_events_role_check CHECK (role IN ('candidate', 'staff', 'admin', 'org-owner', 'recruiter', 'finance', 'store-manager', 'operator-reader')),
  ADD CONSTRAINT access_grant_events_operator_reader_scope CHECK (role <> 'operator-reader' OR (scope = 'self' AND store_id IS NULL));

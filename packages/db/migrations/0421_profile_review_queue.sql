-- PD-04: the admin profile review queue (legacy candidate.approved).
--
-- Legacy benchmark (BAWES-Universe/studenthub@55119d3): m170303_134250_admin_approve_candidate.php
-- adds candidate.approved. candidate AuthController sets it to 0 for an email and password
-- sign-up and to 1 for a Google or Auth0 sign-up. The admin app lists approved = 0
-- (CandidateController search by=review, total-to-review for the menu badge) and its candidate
-- page approves (actionApprove). The staff app shows the same list and count; its approve and
-- unapprove calls exist in the API but no page calls them. Approval gates nothing else.
--
-- Here every sign-in is OIDC, the legacy Google/Auth0 path, so a new person is approved from the
-- start and never enters the queue. The queue holds only legacy candidates that were not yet
-- approved when the import read them, keyed by legacy candidate id because a candidate becomes a
-- platform person only when they sign in and link (legacy_account_links). A queued candidate
-- leaves the queue once, by a platform approval or because a later sync read it approved in legacy,
-- which is kept and never undone or deleted (legacy admin had no unapprove page).

CREATE TABLE profile_review_queue (
  legacy_candidate_id TEXT PRIMARY KEY CHECK (legacy_candidate_id ~ '^[1-9][0-9]{0,17}$'),
  -- The run that read approved = 0, for the import report.
  queued_by_run       TEXT NOT NULL CHECK (char_length(queued_by_run) BETWEEN 1 AND 200),
  queued_at           TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE profile_review_approvals (
  legacy_candidate_id TEXT PRIMARY KEY REFERENCES profile_review_queue (legacy_candidate_id),
  approved_by         TEXT NOT NULL,
  approved_at         TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX profile_review_approvals_at_idx ON profile_review_approvals (approved_at);

-- A queued candidate that legacy itself approved before a later sync read it again (approved = 1) leaves the queue
-- through this row: the evidence is that sync's own read of that candidate, named by its run. It is not a platform
-- approval, credits no actor and is never counted as one. Missing or partial input never writes one: only a row read
-- with approved = 1 does. A candidate leaves the queue once, by a platform approval or by this, never both.
CREATE TABLE profile_review_source_resolutions (
  legacy_candidate_id TEXT PRIMARY KEY REFERENCES profile_review_queue (legacy_candidate_id),
  resolution          TEXT NOT NULL CHECK (resolution IN ('approved_in_legacy')),
  resolved_by_run     TEXT NOT NULL CHECK (char_length(resolved_by_run) BETWEEN 1 AND 200),
  resolved_at         TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE FUNCTION profile_review_one_exit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'profile_review_approvals'
     AND EXISTS (SELECT 1 FROM profile_review_source_resolutions WHERE legacy_candidate_id = NEW.legacy_candidate_id) THEN
    RAISE EXCEPTION 'this candidate was already approved in legacy' USING ERRCODE = '23514';
  END IF;
  IF TG_TABLE_NAME = 'profile_review_source_resolutions'
     AND EXISTS (SELECT 1 FROM profile_review_approvals WHERE legacy_candidate_id = NEW.legacy_candidate_id) THEN
    RAISE EXCEPTION 'this candidate was already approved here' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER profile_review_approvals_one_exit BEFORE INSERT ON profile_review_approvals
  FOR EACH ROW EXECUTE FUNCTION profile_review_one_exit();
CREATE TRIGGER profile_review_source_resolutions_one_exit BEFORE INSERT ON profile_review_source_resolutions
  FOR EACH ROW EXECUTE FUNCTION profile_review_one_exit();

CREATE FUNCTION profile_review_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'the profile review queue and its approvals are kept as written' USING ERRCODE = '55000';
END;
$$;
CREATE TRIGGER profile_review_queue_guard BEFORE UPDATE OR DELETE ON profile_review_queue
  FOR EACH ROW EXECUTE FUNCTION profile_review_guard();
CREATE TRIGGER profile_review_approvals_guard BEFORE UPDATE OR DELETE ON profile_review_approvals
  FOR EACH ROW EXECUTE FUNCTION profile_review_guard();
CREATE TRIGGER profile_review_source_resolutions_guard BEFORE UPDATE OR DELETE ON profile_review_source_resolutions
  FOR EACH ROW EXECUTE FUNCTION profile_review_guard();

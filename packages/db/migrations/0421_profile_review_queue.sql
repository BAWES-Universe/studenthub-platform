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
-- leaves the queue once, by an approval, which is kept and never undone or deleted (legacy admin
-- had no unapprove page).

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

CREATE FUNCTION profile_review_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'the profile review queue and its approvals are kept as written' USING ERRCODE = '55000';
END;
$$;
CREATE TRIGGER profile_review_queue_guard BEFORE UPDATE OR DELETE ON profile_review_queue
  FOR EACH ROW EXECUTE FUNCTION profile_review_guard();
CREATE TRIGGER profile_review_approvals_guard BEFORE UPDATE OR DELETE ON profile_review_approvals
  FOR EACH ROW EXECUTE FUNCTION profile_review_guard();

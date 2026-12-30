-- Access lane, recorder build (GPT review 6546363445 on #1299): desk PR #393 is full, and issue #1293 is its
-- canonical successor. A decision's evidence link may now be a comment on either: #1293 for new decisions, #393 for
-- every decision and authorization recorded before the move, which stay valid as they are. No other link is
-- accepted. 0413 and 0416 are not edited; this replaces their two desk CHECKs in place.
ALTER TABLE legacy_access_decisions DROP CONSTRAINT legacy_access_decisions_desk_url_check;
ALTER TABLE legacy_access_decisions ADD CONSTRAINT legacy_access_decisions_desk_url_check
  CHECK (desk_url ~ '^https://github[.]com/BAWES-Universe/studenthub-platform/(pull/393|issues/1293)#issuecomment-[1-9][0-9]*$');
ALTER TABLE legacy_access_decision_authorizations DROP CONSTRAINT legacy_access_decision_authorizations_desk_url_check;
ALTER TABLE legacy_access_decision_authorizations ADD CONSTRAINT legacy_access_decision_authorizations_desk_url_check
  CHECK (desk_url ~ '^https://github[.]com/BAWES-Universe/studenthub-platform/(pull/393|issues/1293)#issuecomment-[1-9][0-9]*$');

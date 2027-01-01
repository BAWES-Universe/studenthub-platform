# PD-36: delete and restore a candidate's account

Legacy benchmark: `BAWES-Universe/studenthub@55119d3`, `admin/modules/v1/controllers/CandidateController.php`
`actionDelete` (`deleted = 1`, search entry removed; an already deleted account answers success) and `actionRestore`
(`deleted = 0`); staff `CandidateController::actionMarkNotDeleted` (`Candidate::undoDelete`). A deleted legacy candidate
could not sign in (`AuthController` filters `deleted = false`) and was left out of lists and search. Nothing else was
removed. Approve (the rest of PD-36) is PD-04's profile review queue; password reset belongs to sign-in.

## What the platform does

- `GET /workspace/people/<person>/delete` shows the deletions (who, when, restored by whom) and the delete or restore
  form. The person page links to it ("Delete or restore").
- After a delete or restore, the page's receipt names the deletion that operation committed
  (`?done=deleted|restored&deletion=<id>`) and gives its recorded time. It shows only while that deletion is still as the
  operation left it. Revisited after a later restore or deletion, the page says the account has changed since and shows
  only the current state.
- `POST /workspace/people/<person>/delete` with `confirm=yes` deletes the account: the access pause (grants kept on the
  pause row, sessions ended, sign-in refused, hidden from employers) plus a `person_deletions` row (migration 0424) in one
  transaction. Nothing is erased: profile, pay, work, documents and history stay.
- `POST /workspace/people/<person>/delete/restore` with the deletion id the page showed resumes that same pause and
  marks the deletion restored. A stale form (deleted again since), a merge pause or an Access-page pause is never resumed
  here; the page names those pauses and links to the Access and Merge pages.
- Who: operator staff and admin, through the People gate and the access lane's pause decision (a StudentHub staff account
  only by an admin; never oneself). ADAPT: legacy delete was in the admin app; here it follows the pause and merge rule,
  since legacy admins map to operator staff.
- Stricter than legacy: an account with a current or future work assignment is refused, so a working person is never
  hidden from their store by a delete (the merge rule).

## Tests

- `packages/db/test/postgres-person-deletion.test.ts`: PD36_DELETE, PD36_RESTORE, PD36_REFUSE, PD36_OTHER_PAUSE, PD36_KEPT.
- `apps/gateway/test/person-deletion.test.ts`: PD36_PAGE, PD36_FLOW, PD36_REFUSE, PD36_DENY.

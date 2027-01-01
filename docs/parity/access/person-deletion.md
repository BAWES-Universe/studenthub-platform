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

# PD-29: a person deletes their own account

Legacy benchmark: `candidate/modules/v1/controllers/AccountController.php` `actionDeleteProfile`
(`DELETE /account/remove-candidate-profile`, `:1978-2003`): `deleted = 1`, the email prefixed `deleted_<date>_`, phone
and civil ID cleared, the search entry removed and every token deleted. No password was asked, although the apps had
`validate-user-password`. The parity row asks for re-authentication before a self-delete (ADAPT).

## What the platform does

- The Account page links to `GET /account/delete`. Without a sign-in from the last five minutes the page explains what
  deleting does and offers "Sign in again" (`/login/universe?fresh=1`, OIDC `max_age=300`; the login application now
  allows a fresh return to `/account/delete` as well as the legacy access authorize page). A sign-in up to a minute ahead
  of the server clock waits instead.
- With a fresh sign-in, `POST /account/delete` with `confirm=yes` deletes the session's own account (never an id from
  the request): the PD-36 deletion, made by the person. Sessions end everywhere, sign-in is refused, employers no longer
  see the profile, and the response itself is a deletion receipt (not the sign-out page, no sign-in button) that clears the session cookie. The row records `self_auth_time`, the ID token's auth_time;
  migration 0426 requires it for a deletion by the person, refuses it for a deletion by staff, checks it is from the
  five minutes before (one minute of skew), and keeps it as written.
- Staff see "Deleted by the person themselves" on the person's Delete page and can restore it there.
- Refused, with nothing changed: work access beyond the candidate role (staff, company or store manager; staff remove it
  first, so an operator account is never deleted this way), a current or future work assignment (ask StudentHub to end
  it), an account already paused, merged or deleted.

## ADAPT and open points

- Re-authentication: added (the parity row's ADAPT). It needs the issuer to return `auth_time`; without it the page
  only ever offers "Sign in again" and nothing can be deleted.
- Kept, not cleared: legacy cleared phone and civil ID so the same details could register again. Here a new Universe
  sign-in makes a new principal, and nothing is erased, so a deleted account can be restored whole. Whether files and
  details kept after a self-delete need the retention decision (SHU-202) is asked on the review desk.
- Your Universe account is not changed (Universe boundary). Signing in again with the same Universe account is refused
  while the StudentHub account is deleted; staff restore it on request.

## Tests

- `packages/db/test/postgres-person-deletion.test.ts`: PD29_SELF, PD29_REFUSE.
- `apps/gateway/test/person-deletion.test.ts`: PD29_PAGE, PD29_FLOW, PD29_REFUSE, and PD36_PAGE for a self deletion.

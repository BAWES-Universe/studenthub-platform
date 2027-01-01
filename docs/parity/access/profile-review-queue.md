# PD-04: the admin profile review queue

Legacy benchmark: BAWES-Universe/studenthub@55119d3.

## How the old system uses it

- `candidate.approved` was added by `m170303_134250_admin_approve_candidate.php`.
  - The candidate `AuthController` sets it to 0 for an email-and-password sign-up.
  - It sets it to 1 for a Google or Auth0 sign-up.
- The admin app:
  - lists approved = 0 (`CandidateController::actionSearch`, `by=review&review=0`);
  - shows the count as a menu badge and a dashboard tile (`actionTotalToReview`, KWD candidates);
  - approves from the candidate page (`actionApprove`; the button hides once approved or deleted).
- The staff app shows the same list and count. Its approve and unapprove calls are in the API, but
  no staff page calls them.
- Approval gates nothing else. It only orders some lists (`orderByStatus`) and feeds the
  statistics tiles ("profiles to be reviewed and approved", "candidates not yet approved").

## How the platform does it (migration 0421)

- Every sign-in is OIDC, the legacy Google/Auth0 path, so a new person is approved from the start.
- `profile_review_queue` holds only legacy candidates that were unapproved when the import read
  them.
  - It is keyed by legacy candidate id, because a candidate becomes a person only once they sign
    in and link.
  - The import step is `PostgresProfileReviewStore.syncLegacyApproval(client, run, { rows, complete })`,
    at each sync. Each row is one legacy candidate as the run read it, with `approved` true or false.
    - approved = 0 and never queued: queued, with the run as who queued it.
    - approved = 1 and still open: it leaves the queue as approved in legacy. A kept
      `profile_review_source_resolutions` row names the run as the evidence. It is not a platform
      approval: it names no actor and is not counted in the approvals tile.
    - approved = 0 for a candidate who already left the queue (approved here or in legacy): not
      re-queued, only reported (`unapprovedAgain`). A platform approval never comes back.
    - A candidate the run did not read is never changed, so missing or partial input is never an
      approval. A complete run also reports open candidates it did not read (`unread`).
    - A bad id, a row without an approved status, or one id read both ways refuses the whole sync.
    - Repeating a sync writes nothing. A candidate leaves the queue once: a database trigger
      refuses a platform approval and a legacy resolution for the same candidate.
- `/workspace/profile-reviews` is for operator staff and admin.
  - It lists the open queue, oldest first, searchable by name or legacy id, with a link to the
    person once they are linked.
  - Approve writes one kept row in `profile_review_approvals`, with who approved and when. A
    candidate approved in legacy in the meantime answers "approved in the old StudentHub" and
    writes nothing.
  - There is no unapprove, matching legacy admin. Nothing is emailed, which also matches legacy.
- `PostgresProfileReviewStore.counts(pool, period?)` gives the statistics tiles their numbers:
  `toReview`, and the approvals made in a period.

## Owed

- The importer reads `candidate.approved` for the candidates it syncs and calls `syncLegacyApproval` at each
  sync, with `complete: true` only when it read every legacy candidate.
- The comms and reports lane switches on the two statistics tiles.

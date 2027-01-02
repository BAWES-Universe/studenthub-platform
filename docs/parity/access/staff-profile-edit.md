# PD-31: staff edit a candidate's profile fields

Legacy benchmark: `BAWES-Universe/studenthub@55119d3`, `staff/modules/v1/controllers/CandidateController.php`
`actionUpdate` (`PATCH v1/candidates/<id>`), with the `staffUpdate` scenario in `common/models/Candidate.php`
(26 attributes). Legacy saved the whole form at once and kept no history of a staff change.

## What the platform does

- `GET /workspace/people/<person>/profile` lists the 14 profile fields the person edits on their own profile (name,
  Arabic name, objective, introduction, preferred time, gender, birth date, driving licence, job search status, phone,
  profile handle, nationality, university, Kuwaiti mother), each as the person sees it, and one form per field:
  StudentHub's value ("Cleared on StudentHub" for a held clear), else the imported legacy value, marked as imported
  (the same imported reader the person's own profile uses), else "Not recorded".
  The person page links to it ("Edit profile").
- `POST /workspace/people/<person>/profile/<field>` saves one field. The value goes through the same rules as the
  person's own edit (`validatePersonSelfEditValue`), and the store applies the same column rules (catalogue choices,
  Kuwaiti mother only for a non-Kuwaiti nationality, unique phone and handle) under the same per-person lock.
- The form carries the baseline it was read at: whether StudentHub held the field, its value, and the imported value's
  evidence. If any of them changed since (a staff or person write, or the imported profile), nothing is written and
  the page says so (409).
- Clearing an imported-only value is a real change: StudentHub holds an explicit clear, which hides the import on the
  person's page too. Clearing a field that shows nothing, or clearing again, is "unchanged" and keeps no row.
- An imported nationality or university that matches no catalogue choice shows as a disabled placeholder: staff pick a
  choice or None, so an untouched Save can't submit the first choice. A refused save keeps what staff typed.
- The write takes the person's principal lock (5959) before reading the principal row, the order registration and
  grant changes use. A Kuwaiti nationality's dependent Kuwaiti-mother clear keeps a write time, so it shows as cleared
  by staff. The person's own page reads StudentHub's values even when self-edit writes are off (no
  `SAFE_WRITE_SIGNING_KEY`), so staff edits always show there.
- A saved nationality or university whose catalogue entry was deleted since still shows by its name, in the value, the
  form ("no longer offered") and the history. Only active entries are offered as choices.
- A Kuwaiti-mother answer that was already a held clear keeps its write time when the nationality becomes Kuwaiti, and
  no extra row is kept, so the clear keeps whoever made it: cleared by staff if staff cleared it, or "Updated by you"
  on the person's own page if the person cleared it themselves.
- Operator staff and admin only: the People gate first, then the store re-reads the caller's grants FOR SHARE inside
  its transaction. Anyone else, the person themselves, an unknown person or an unknown field gets the unknown-path 404.
- Every change keeps one row in `person_profile_staff_edits` (migration 0423): field, value before and where it came
  from (`before_source`: StudentHub's, or the imported value shown), value after, who and when. Rows can't be changed or deleted, and go only with the person. When a Kuwaiti nationality clears the
  Kuwaiti-mother answer, that is its own row. The page lists the newest 50.
- On the person's own profile, a field whose latest write was a staff edit reads "Updated by StudentHub staff on
  <date>" instead of "Updated by you on <date>", until the person writes it again.

## PD-33: job search status, civil ID expiry, email

Legacy: staff `CandidateController` `actionJobSearchStatus` (`:395`), `actionUpdateCandidateEmail` (`:431`, also
deleted the candidate's tokens) and `actionUpdateCandidateCivilExpiry` (`:459`).

- Job search status is one of the fields above. As in legacy, "not looking" is refused (409) while the person has a
  current or future work assignment; the other statuses are not.
- Civil ID expiry has its own section on the same page (`POST .../profile/civilExpiry`). The form carries a version:
  the civil ID revision plus how many times the person has written the civil ID (`civil_id_person_writes`, 0425). A
  civil ID released and recorded again starts at revision 1, so the revision alone could match an old form; the write
  count only goes up. A date must be after today in Kuwait (today is refused, as
  legacy's `strtotime($date) < time()`), or empty to clear it. Only a recorded,
  unreleased civil ID: the country and number stay, the revision moves on, so an open form goes stale. A confirmed or
  rejected review decision stays (`civil_id_review_revision` steps back over staff expiry edits of the same recording),
  and nothing goes back to the review queue; a later write by the person still detaches it. Each change keeps a row in
  `civil_id_staff_expiry_edits` (migration 0425, append-only, with the write count it was made at). A person with no
  civil ID recorded gets no form. Ending or extending a placement takes the person's access lock first, the lock the
  staff "not looking" check runs under.
- Email is an ADAPT: it is the person's sign-in identity, owned by Universe sign-in, so staff don't change it on
  StudentHub. Legacy's token deletion maps to the sign-in session, which Universe owns too.

## Legacy fields not on this page

| Legacy attribute | Where it is on the platform |
| --- | --- |
| `candidate_email` | Sign-in identity. Not editable by staff here (PD-33 records this as an ADAPT). |
| `candidate_civil_id`, civil photos | Civil ID page and review. `candidate_civil_expiry_date` is on this page (PD-33). |
| `bank_account_name`, `candidate_iban` | Bank details page (C-15). |
| `candidate_personal_photo`, `candidate_resume` | Documents and avatar pages. |
| `store_id`, `currency_code`, `candidate_latitude`/`longitude`, `candidate_area_uuid` | Work placements and the area page. |
| experiences, skills, tags | Profile records and the warnings and tags page. |

## Tests

- `packages/db/test/postgres-person-profile-staff-edit.test.ts`: PD31_EDIT, PD31_REFUSE, PD31_STALE, PD31_RULES,
  PD31_KEPT, PD31_SHOWN.
- `apps/gateway/test/person-profile-staff-edit.test.ts`: PD31_PAGE, PD31_DENY, PD31_ORIGIN, PD31_SAVE, PD31_REFUSE,
  PD31_SHOWN, PD33_EXPIRY, PD33_EXPIRY_NONE, PD33_JOB_STATUS.
- `packages/db/test/postgres-staff-civil-expiry.test.ts`: PD33_EXPIRY, PD33_EXPIRY_REFUSE, PD33_EXPIRY_KEPT, PD33_JOB_STATUS,
  PD33_REVIEW_KEPT, PD33_REVIEW_RECORDING, PD33_VERSION, PD33_VERSION_RACE; `packages/work/test/placement.test.ts`: W1_END_LOCK.

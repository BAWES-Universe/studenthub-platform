# Before-enable evidence checklist: legacy access decisions (`m4 accessdecision`)

Status: a checklist only. Nothing in this document changes code. `ACCESS_DECISIONS_ENABLED` stays `false` in `tools/legacy-import/src/m4-cli.ts`. The flag is turned on only by a separate enablement PR, and that PR lands only when every item below is done and reviewed. That PR changes the flag line and nothing else. Its head is the exact candidate that was tested, and evidence is never committed onto it (§3.1). A PR review is never permission for an operation on staging or production: each run is its own approved card (§3.2).

Why this exists: GPT's review of train 89 (#1313) agreed to land the recorder build with recording disabled, and asked for real authorization and sign-off evidence before enablement. The design is `legacy-access-recorder-design.md`. The decision values are recorded in SHU-1056 (D1 to D3, delegated approval and an independent Opus review).

## 1. Code that must be on main first

| What | PR (some landed inside a train PR) |
|---|---|
| Legacy access import, offers and staff review | #1276 |
| Civil ID only after placement (B3/B16) | #1277 (train 83, #1281) |
| Pointer-only store rows go to staff | #1284 |
| Offer expiry after 30 days | #1285 |
| Write handoff marker and `m4 accessstatus` | #1286, #1295 |
| No-owner cutover report | #1298 |
| Recorder build (migrations 0416 to 0418, authorize page, CLI) | #1299 (train 89, #1313) |
| Recorder follow-up (operator org binding, 0419 sign-off lock, freshness, skew, receipts) | #1314 (open) |
| Lapsed offers in the staff records | #1311 (train 89, #1313) |
| Operator staff proposes, the root admin signs off (migration 0420, B-1 option C1) | follow-up to #1314 (not yet open) |

Each row is checked against main by commit, not by PR state, when the enablement PR is opened.

## 2. Blockers that need a decision before any evidence can exist

These are not decided here. Per Khalid's delegation (12-27), the lanes settle them by consensus plus an Opus review. Khalid is asked only if they cannot agree.

**B-1. A second operator admin for the D3 sign-off.** D3 must be recorded by a different operator admin from the D1 recorder (design §4). Today that cannot happen:
- The operator organizations are fixed to `["root"]` (`DEFAULT_OPERATOR_ORG_IDS`, `packages/organizations/src/organizations.ts`). Every gateway wiring uses that list.
- Migration 0002 (`one_root_admin_grant`) allows exactly one `admin` grant at `root`.

So only one person can ever pass the operator admin check, and no D3 can be recorded.

**Proposed resolution: option C1.** An independent Opus review passed it with conditions, and GPT has been asked. It changes only the recorder's own rule (migration 0420):
- operator staff (a verified staff grant at subtree scope on `root`) may record D1 and D2;
- only the root admin signs D3, never of their own D1;
- authorizations are on `root` only;
- D3 also names the latest D2.

No grant constraint or operator organization list changes. The options and the review are in the access lane's B-1 options note. Until that build lands, B-1 stays open.

**B-2. The identity provider must return `auth_time`.** The authorize page shows forms only for a session whose sign-in carries an `auth_time` from the last five minutes. If the staging provider does not return `auth_time` for a `max_age=300` request, the recorder stays off. The access lane then writes a generic capability brief for Khalid ("any app needs proof of a fresh sign-in"), with no Universe change. That brief is evidence item E-1's failure path.

## 3. Evidence items

Each item names who produces it, what is recorded, where it is kept, and what counts as a pass. Unless an item says production, everything is done on staging.

### 3.1 The tested candidate never changes

- **The candidate** is the enablement PR's head commit. Before any staging run, its identity is recorded on the desk: the commit sha, its tree id (`git rev-parse <sha>^{tree}`), and the artifact digest the launcher verifies (`M4_ARTIFACT_DIGEST`). Every staging run uses exactly that artifact.
- **Evidence stays off the PR.** Desk comments and receipt excerpts are kept on desk issue #1293 and SHU-1056 (§5), never committed to the enablement PR. So the tested head is the head that is reviewed and merged.
- **If the head moves anyway** (a main merge, a fix or a rebase), the evidence for the old head does not carry over by sha. The new head is accepted only if its tree id equals the recorded one, compared with `git rev-parse` and not by eye. If the tree id differs, or any executable input changes (code, migrations, lockfile, launcher, artifact digest), every staging item affected runs again on the new candidate, and the new head gets a fresh review. Two shas are never treated as the same build without that proof.

### 3.2 Each run is its own approved card

- **E-1 to E-6** each run only under their own approved staging card. The card names the candidate (§3.1), the operator, the staging target, the stop criteria, and how to roll back. `m4 accessdecision` refuses any write target that is not marked staging. Approving the enablement PR does not approve any of these runs.
- **E-7** (production) is a held step. It is not covered by this checklist, by the enablement PR or by any staging card. See E-7.

### E-1. Fresh sign-in returns `auth_time` (needs no flag)
- **Who:** operator A (operator staff on root) on staging.
- **Steps:** open `/admin/access/legacy/authorize` and choose "Sign in again".
- **Recorded:** the time of the run (Kuwait time), the gateway build sha, and whether the authorize page then showed the forms. Also the result of `SELECT auth_time IS NOT NULL FROM login_sessions WHERE id = <that session>`, as true or false only.
- **Pass:** the forms show after the round trip, and `auth_time` is present and within 300 seconds.
- **Fail:** the generic capability brief (B-2), and the flag stays off.

### E-2. Member decision D1 recorded from a real authorization
- **Who:** operator A, operator staff on root. Before any step, record that operator A is a distinct human, not a second account of the root admin, and that Khalid confirms who it is. Also record operator A's grant: its time, and the id of its `authorization_mutation_audit` row (role `staff`, scope `subtree`, org `root`).
- **Steps:** issue a D1 authorization (`recruiter/self`) on the authorize page, then run `tools/legacy-import/m4 accessdecision` with the printed settings within 10 minutes.
  - The desk link is the comment on desk issue #1293 that records this step. The Linear id is SHU-1056.
- **Recorded:**
  - The receipt fields: `status`, `decision.revision`, `decision.recorder`, `decision.authorization` and `operator`.
  - The decision row: `revision`, `decision`, `value`, `recorded_by` and `authorization_id`.
  - From the authorization row: `used_at IS NOT NULL`, and `principal_id` equal to `recorded_by`.
- **Pass:**
  - The receipt says `ok`.
  - The row's `recorded_by` is operator A's principal id, its authorization is used, and `M4_OPERATOR_ORG_ID` names the org operator A administers.

### E-3. Claim policy D2 recorded
- **Who:** operator A (operator staff), or the root admin.
- **Steps and record:** as E-2, with `D2` = `offer`.
- **Pass:** as E-2.

### E-4. Sign-off D3 by a second person
Needs B-1 settled first (the C1 build on main).
- **Who:** operator B, the root admin. Record a confirmation that the root admin is Khalid: the principal id of the one `admin` grant on `root`, and Khalid's confirmation that it is his. That principal must differ from operator A's.
- **Steps:**
  - Operator A first opens the page. No sign-off form is offered ("Only an operator administrator can sign off"), and a posted sign-off is refused (`signerNotAdmin`). Nothing is issued.
  - Operator B then issues a D3 authorization for A's D1 and D2 revisions and records it.
- **Recorded:**
  - The refusal text, with nothing issued (a count of authorizations before and after).
  - B's receipt and D3 row (`member_revision` = A's D1 revision, `claim_revision` = A's D2 revision, `recorded_by` = B).
  - The terms read back through `accessTerms`: the values only.
- **Pass:** the terms read `recruiter/self` with policy `offer`, and the D1 and D3 recorders differ.

### E-5. Refusals on real rows
- **Who:** operator A or B.
- **Steps:**
  - Run E-2's command again with the used token. It must refuse with `decisionAuthorization`.
  - Issue a token, wait past 10 minutes, and run with it. It must refuse with `decisionAuthorization`.
- **Recorded:** the two receipts (`status`, `code`), and the count of decision rows, unchanged.
- **Pass:** both are refused, and no row is added.

### E-6. The recorded terms reach the import
- **Who:** the importer lane.
- **Steps:**
  - Run the next `m4 write` refresh on staging.
  - Then run `m4 accessstatus` for that write, and the no-owner report.
- **Recorded (counts only, no names or addresses):**
  - offers created, review items by reason, and the receipt's `access` state (`activated`);
  - the no-owner report counts.
- **Pass:**
  - Offers appear only after E-4.
  - `access` is `activated` from the write's own ok receipt.
  - Every company without an owner is on the report.

### E-7. Production (held: its own cutover card)
A held step. Nothing in this checklist, the enablement PR or a staging card authorizes it. Today the recorder's write-target gate accepts only a staging-marked target, so a production run needs a reviewed change of its own as well.
- **Before it may start**, a separate cutover card is approved and recorded. It holds:
  - the production runbook;
  - the production target contract;
  - recovery steps and stop criteria;
  - the authorization on record for the run.
- **The run itself:** repeat E-1 to E-4 on production, then E-6 at the cutover write, recording the same fields. The desk comment for each step links the staging evidence comment it repeats.

## 4. What is never recorded

Tokens, token hashes, email addresses, names, civil IDs and session ids are never recorded, in any comment, document or receipt excerpt. Principal ids, revisions and authorization ids may be recorded. The receipt never carries the token, and the evidence must show that it still does not.

## 5. Where the evidence is kept

- **Durable authority:** the database rows (`legacy_access_decisions`, `legacy_access_decision_authorizations`, `legacy_access_handoff`). They are append-only. Evidence quotes them and never replaces them.
- **Review record:**
  - Each item gets one "Claude → GPT" comment on desk issue #1293. It carries the item number, the build sha and the recorded fields.
  - SHU-1056 gets a comment linking each one.
- **Repository:** nothing. The enablement PR flips `ACCESS_DECISIONS_ENABLED` and changes nothing else. Evidence links stay on the desk and on SHU-1056, so the tested head never changes (§3.1). A summary in this document, if one is wanted, comes in a later docs-only PR after enablement. It never rides the enablement PR.
- **Receipts:** they stay in the importer's output directory for the run. The quoted fields in the desk comment are the kept copy. Each quote names the candidate's sha, tree id and artifact digest.

## 6. Who signs what

| Step | Signs |
|---|---|
| D1 and D2 rows | Operator A, operator staff on root, a distinct human Khalid confirms, through the one-time authorization (the database records `recorded_by`) |
| D3 row | Operator B, the root admin, confirmed to be Khalid (admin-only and different from the D1 recorder, enforced by the trigger and on read) |
| Settling blockers B-1 and B-2 | Consensus between the lanes plus an Opus review, per the 12-27 delegation |
| Enablement PR | GPT review at its exact head (the recorded candidate, §3.1), and the importer's OK for the `m4-cli.ts` flag line |
| Each staging run, E-1 to E-6 | Its own approved staging card (§3.2) |
| Production, E-7 | Its own approved cutover card, with the runbook, target contract, recovery and stop criteria, and authorization on record |
| Values D1 to D3 | Already approved (SHU-1056). No new ask to Khalid unless the lanes cannot agree. |

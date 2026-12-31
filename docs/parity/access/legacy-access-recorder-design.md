# Design: who may record the legacy access decisions (`m4 accessdecision`)

Status: design only, for review on desk #393 (revision 2, after GPT review 6521635973 on 8528e90). Nothing in this document is built. `ACCESS_DECISIONS_ENABLED` stays `false` in `tools/legacy-import/src/m4-cli.ts` until a build of this design passes review. Until then no D1, D2 or D3 row can be written, the claim policy reads `staffOnly`, and no legacy grant is written.

This is item 7 of the before-enable plan. The independent Opus review of the decisions (condition 4) and the importer's second blocker on #1274 both ask for it. The design must show three things:

1. Only authenticated operator admins can record a decision.
2. Each row records its operator.
3. The D3 signer is a different person from the D1 recorder.

## 1. What exists today (#1276)

- `legacy_access_decisions` (migration 0413) is append-only. It holds `revision`, `decision` (D1, D2 or D3), `value`, `member_revision` (D3 only, naming the D1 row it signs), `desk_url`, `linear_id` and `recorded_at`. It does not record who wrote the row.
- `recordAccessDecision` inserts one row on the writer session and binds a D3 to the latest D1 with the same value in the same statement.
- `accessTerms` reads the latest row per decision. It returns terms only when D3 names the latest D1 and carries its value. Anything else reads as no terms (`staffOnly`).
- `m4 accessdecision` takes `M4_ACCESS_DECISION`, `M4_ACCESS_VALUE`, `M4_ACCESS_DESK_URL` and `M4_ACCESS_LINEAR_ID`. It claims the target's writer lock, inserts, checks that the lock is still held and publishes `ok`. It names no operator, and the pinned flag stops it before any of this.

## 2. Proof of the operator (condition 1)

A principal id given in a setting does not prove who is acting, so the CLI takes no operator setting at all. The identity comes only from a one-time **decision authorization** that the gateway issues to an operator who has just signed in. Without fresh authentication (section 2.1), the recorder stays disabled. The guarantee is never deferred.

### 2.1 Fresh sign-in

- A new staff page, `/admin/legacy-access/authorize`, is open only to a session whose principal passes `OPERATOR_ADMIN_SQL` on the operator organization: an OIDC-verified current address and an `admin` grant.
- Before it issues anything, the page sends the operator back through the standard OIDC authorization request with `max_age=300`, a fresh `nonce` and its own `state`. It accepts the returned ID token only when its `auth_time` is no more than 300 seconds old, and its `sub` and issuer map (through `external_identities`) to the same principal as the session.
- `max_age` and `auth_time` are standard OpenID Connect Core parameters, so this uses only the sign-in Universe already offers every app. If the provider does not return `auth_time` for a `max_age` request, the page refuses to issue (`reauthUnavailable`), and the recorder stays disabled. The access lane then writes a generic capability brief for Khalid ("any app needs fresh-authentication proof"). It makes no Universe change itself.

### 2.2 The authorization

On that fresh sign-in, the operator enters the exact decision to be recorded. The gateway writes one row and shows a token once:

```sql
CREATE TABLE legacy_access_decision_authorizations (
  id uuid PRIMARY KEY,
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),   -- sha256 of 32 random bytes; the token itself is never stored
  principal_id text NOT NULL REFERENCES principals(id),                   -- from the fresh sign-in, never typed
  auth_time timestamptz NOT NULL,                                         -- the ID token's auth_time
  target_id uuid NOT NULL,                                                -- legacy_import_target.target_id
  decision text NOT NULL CHECK (decision IN ('D1','D2','D3')),
  value text NOT NULL,
  member_revision bigint REFERENCES legacy_access_decisions(revision),   -- D3 only: the exact D1 row it signs
  desk_url text NOT NULL, linear_id text NOT NULL,                        -- the same CHECKs as legacy_access_decisions
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,                                        -- issued_at + 10 minutes
  used_at timestamptz,
  CHECK ((decision = 'D3') = (member_revision IS NOT NULL)),
  CHECK (expires_at = issued_at + interval '10 minutes'),
  CHECK (auth_time <= issued_at AND issued_at - auth_time <= interval '300 seconds')
);
```

- A trigger allows exactly one change to a row: `used_at` from NULL to a time. Nothing else may change, and no row may be deleted.
- For a D3, the page shows the current D1 row (its revision, value, recorder and links). It refuses to issue a D3 when the signer is that D1's recorder (`signerIsRecorder`), or when that D1 is no longer the latest. That recorder is not offered the sign-off form at all: the page shows the `signerIsRecorder` explanation in its place.

### 2.3 Using it

The CLI takes `M4_ACCESS_AUTHORIZATION` (the token) next to the existing decision settings. Then, in one transaction on the writer session, after claiming the writer lock:

1. `SELECT ... FOR UPDATE` the authorization whose `token_hash` is the sha256 of the token. It must be unused, unexpired (`expires_at > clock_timestamp()`), and issued for this target. Its decision, value, desk URL and Linear id must equal the settings. For a D3, its `member_revision` must still be the latest D1. Any mismatch refuses `decisionAuthorization`, and nothing is used up.
2. Run `OPERATOR_ADMIN_SQL` again for the authorization's principal, so a grant or verification lost since issue refuses `decisionOperator`.
3. Insert the decision with `recorded_by` and `authorization_id` taken from the authorization (section 3), and set `used_at`. Both happen in the same transaction.

Because `authorization_id` is `UNIQUE` on the decisions table and `used_at` is set once, a token cannot be replayed, even by a second run racing the first. The row lock makes the second run wait, and it then sees `used_at`.

## 3. Each row records its operator (condition 2)

A new access-lane migration, `0416_legacy_access_decision_recorder.sql`, in the 04xx range after 0414 and 0415, creates the authorizations table and adds to the decisions table:

```sql
-- No decision has ever been recorded (the recorder was pinned off), so NOT NULL needs no backfill. On a database that
-- somehow holds a row, the migration fails loudly instead of inventing a recorder.
ALTER TABLE legacy_access_decisions
  ADD COLUMN recorded_by text NOT NULL REFERENCES principals(id),
  ADD COLUMN authorization_id uuid NOT NULL UNIQUE REFERENCES legacy_access_decision_authorizations(id);
```

- A BEFORE INSERT trigger on `legacy_access_decisions` checks the row against its authorization. `recorded_by` must equal the authorization's `principal_id`. The decision, value, desk URL, Linear id and `member_revision` must equal the authorization's. The authorization must be unused and unexpired at insert time. So the database refuses a row that the CLI did not authorize correctly.
- The append-only trigger already blocks UPDATE and DELETE, so `recorded_by` cannot change later.
- The receipt binds `recorder` (the principal id) and the authorization id. It carries no address, name or token.

## 4. The D3 signer is someone else (condition 3)

This is enforced when the row is written and again when it is read:

- **Write.** The section 3 trigger also refuses a D3 whose `recorded_by` equals the `recorded_by` of the D1 named by `member_revision` (constraint `legacy_access_decisions_signoff_separate`). The CLI maps it to `refused.decisionSigner`, and the gateway refuses to issue such an authorization in the first place (section 2.2).
- **Read.** `accessTerms` returns `null` when the D3 row's `recorded_by` equals the D1 row's, or when either row lacks an authorization. A row written past the triggers (by a superuser, for example) then still reads as no terms.
- D2 (the claim policy) has no separation rule. Any operator admin with an authorization may record it. A D2 of `offer` grants nothing on its own, because the member role still needs D1 and its D3.
- A new D1 voids the old sign-off automatically, because `accessTerms` requires D3 to name the latest D1. An unused D3 authorization for the old D1 then fails step 1 of section 2.3.

## 5. The recording run, end to end

1. Operator A signs in fresh on the authorize page and issues a D1 authorization (`recruiter/self`, with its desk comment and Linear issue). A runs `m4 accessdecision` with that token within 10 minutes. A does the same for D2 (`offer`).
2. Operator B, a different operator admin, signs in fresh, issues a D3 authorization for A's D1, and runs the recorder with it.
3. The next `m4 write` refresh reads the terms and re-derives the open rows under the recorded policy (design §4). Offers appear only then.

Refusals, all exit 2 with nothing written:

| Code | When |
|---|---|
| `decisionUnpinned` | the pinned flag is off (today, and after the build lands) |
| `decision` | a setting is missing or malformed, `M4_ACCESS_AUTHORIZATION` included |
| `decisionAuthorization` | no such token, used, expired, for another target, or not matching the decision, value, desk URL, Linear id or D1 revision |
| `decisionOperator` | the authorized principal is no longer a verified operator admin |
| `decisionValue` | the 0413 CHECKs refuse the value or the desk or Linear reference |
| `decisionSigner` | a D3 by the D1 recorder |
| `writerBusy` / `writerLost` | as today |

The gateway page refuses `reauthUnavailable`, `reauthStale` (an `auth_time` older than 300 seconds, or a `sub` that maps to another principal), `notOperator` and `signerIsRecorder`.

## 6. Build, then enable: two separate steps

**The build PR** lands with `ACCESS_DECISIONS_ENABLED` still `false`. It holds migration 0416, the gateway page, the CLI path and these tests:

- Gateway (`legacy-access-authorize` tests, with a stub OIDC provider):
  - An authorization is issued only after a `max_age=300` round trip whose `auth_time` is fresh and whose `sub` maps to the session's principal.
  - Refused: no `auth_time`, a stale `auth_time`, another principal's `sub`, a non-admin, an unverified address, and a D3 by the D1 recorder.
  - The token is shown once and only its hash is stored.
- Postgres (`postgres-import-m4-access-offers.test.ts`, new journey `OFFERS_RECORDER`, with `accessDecisions: true` injected):
  - A records D1 and D2 with authorizations, and `recorded_by` and `authorization_id` are set on both rows.
  - Refused with no row written and the authorization left unused:
    - a missing token, an unknown token, an expired token;
    - a token for another target, decision, value, desk URL, Linear id or D1 revision.
  - **Replay:** a used token is refused, and two runs racing on one token record one row.
  - A's grant revoked between issue and use: refused `decisionOperator`.
  - **Same-person sign-off:** A's D3 on A's D1 is refused by the trigger, even through a hand-made authorization that skips the page check. B's D3 is accepted, and `accessTerms` returns the terms.
  - A new D1 voids the terms and B's unused old D3 authorization.
  - A hand-inserted D3 with the triggers disabled (superuser, in the test) and the same recorder as its D1 reads as no terms.
- Unit (`m4-cli.test.ts`): each CLI refusal code, and that the default build still refuses `decisionUnpinned`. The importer reviews the CLI boundary explicitly.
- Mutants, added to the offers harness:
  - the token hash compared with LIKE, or the `used_at` check removed;
  - the target, value or `member_revision` match removed, one mutant each;
  - the operator recheck removed;
  - the trigger's recorder-equals-authorization check removed;
  - the trigger's D3 separation check removed;
  - the `accessTerms` separation check removed;
  - `used_at` set outside the insert's transaction.

**The enablement PR** is separate and comes later. It flips `ACCESS_DECISIONS_ENABLED` to `true` only after three things:

- the build is on main;
- a staging run shows the provider returns `auth_time` for a `max_age` request (otherwise the flag stays off; see section 2.1);
- the other before-enable PRs have landed (civil ID at delivery, pointer-only rows, offer expiry and the no-owner report).

That PR gets its own review.

## 7. Lane split

- The migration, `legacy-decisions.ts`, the triggers and the gateway page are access-lane paths.
- The `m4-cli.ts` changes are importer paths, and the importer reviews that CLI boundary explicitly.
- The access lane builds the PR with the importer's OK, as for 0414 and 0415.

## 8. Who may record, after migration 0420 (B-1, option C1)

With one root admin (migration 0002) and `root` as the only operator organization, no second operator admin can exist to sign off. An Opus review passed option C1 with conditions, and migration 0420 builds it. No grant constraint, role or operator organization list changes.

- **D1 and D2** may be recorded by an *operator member*. That is a principal with an OIDC-verified current address and either an `admin` grant or a `staff` grant at `subtree` scope on `root`. These are the people who already open the Access pages.
- **D3** is recorded only by the operator admin, and still never by the recorder of the D1 it signs.
- The authorization's operator organization must be `root`. The trigger refuses anything else, even an admin of another organization.
- D3 names the latest D2 as well as the latest D1 (`claim_revision`). A D2 recorded after a sign-off voids the terms, so operator staff cannot change the claim policy under a standing sign-off. The issuer refuses with `noClaim` or `claimChanged`, the recorder and the trigger refuse, and `accessTerms` reads such a sign-off as no terms.
- The authorize page binds the request to the caller's operator organization, preferring an admin grant over a staff grant. It offers the sign-off form only to an admin, and only once a D2 is recorded. A staff POST of a sign-off is refused with `signerNotAdmin` (403).
- In practice, operator staff records D1 and D2, and the root admin signs D3.
- The before-enable evidence (`legacy-access-enablement-evidence.md`) names operator A as a distinct human whom Khalid confirms, with the time and audit row of their grant. It also confirms that the root admin is Khalid.

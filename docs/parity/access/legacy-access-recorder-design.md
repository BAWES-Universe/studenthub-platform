# Design: who may record the legacy access decisions (`m4 accessdecision`)

Status: design only, for review on desk #393. Nothing in this document is built. `ACCESS_DECISIONS_ENABLED` stays `false` in `tools/legacy-import/src/m4-cli.ts` until a build of this design passes review. Until then no D1, D2 or D3 row can be written, the claim policy reads `staffOnly`, and no legacy grant is written.

This is item 7 of the before-enable plan. The independent Opus review of the decisions (condition 4) and the importer's second blocker on #1274 both ask for it. The design must show three things:

1. Only authenticated operator admins can record a decision.
2. Each row records its operator.
3. The D3 signer is a different person from the D1 recorder.

## 1. What exists today (#1276)

- `legacy_access_decisions` (migration 0413) is append-only. It holds `revision`, `decision` (D1, D2 or D3), `value`, `member_revision` (D3 only, naming the D1 row it signs), `desk_url`, `linear_id` and `recorded_at`. It does not record who wrote the row.
- `recordAccessDecision` inserts one row on the writer session and binds a D3 to the latest D1 with the same value in the same statement.
- `accessTerms` reads the latest row per decision. It returns terms only when D3 names the latest D1 and carries its value. Anything else reads as no terms (`staffOnly`).
- `m4 accessdecision` takes `M4_ACCESS_DECISION`, `M4_ACCESS_VALUE`, `M4_ACCESS_DESK_URL` and `M4_ACCESS_LINEAR_ID`. It claims the target's writer lock, inserts, checks that the lock is still held and publishes `ok`. It names no operator, and the pinned flag stops it before any of this.

## 2. The operator (condition 1)

The recorder follows the operator model that `m4 dispose` already uses and that review has accepted (`OPERATOR_ADMIN_SQL`, docs/lanes/cutover/M7-DISPOSITIONS.md):

- A new required setting, `M4_ACCESS_OPERATOR`, names the operator's principal id. It must match the CLI's `PRINCIPAL_ID` pattern, or the run refuses `decision`.
- After claiming the writer lock, and on the writer session, the recorder runs `OPERATOR_ADMIN_SQL` for `[operator]` against `M4_OPERATOR_ORG_ID`. The principal must exist, its current address must have an OIDC verification (`principal_email_verifications`, `source = 'oidc'`), and it must hold an `admin` grant on the operator organization. Otherwise the run refuses `decisionOperator` and writes nothing.
- The check and the insert run in one transaction on the writer session. The operator row is read `FOR SHARE`, and the grant is read in the same statement as the insert (section 3), so a grant removed between the check and the insert cannot let a row through.
- The target must be the staging target (`legacy_import_target`), as for every other M-4 write.

The trust boundary is the same as for `dispose`. The CLI runs on the operator host under the build-provenance checks, and the setting names a principal. It does not prove who is at the keyboard. Section 7 lists a stronger option.

## 3. Each row records its operator (condition 2)

A new access-lane migration, `0416_legacy_access_decision_recorder.sql`, in the 04xx range after 0414 and 0415:

```sql
-- No decision has ever been recorded (the recorder was pinned off), so a NOT NULL column needs no backfill. On a
-- database that somehow holds a row, the migration fails loudly instead of inventing a recorder.
ALTER TABLE legacy_access_decisions
  ADD COLUMN recorded_by text NOT NULL REFERENCES principals(id);
```

- `recordAccessDecision(db, decision, value, deskUrl, linearId, operator)` writes `recorded_by = operator`. Its INSERT ... SELECT also requires the operator's admin grant in the same statement (`WHERE EXISTS (... grants ... role = 'admin')`). An insert that writes no row is refused `decisionOperator`.
- The append-only trigger already blocks UPDATE and DELETE, so `recorded_by` cannot change later.
- The receipt binds `operator` as the principal id (`bound.operator` is already the organization, so the field is named `recorder`). It carries no address or name.

## 4. The D3 signer is someone else (condition 3)

The database enforces this, so neither the CLI nor a later caller can skip it:

```sql
CREATE FUNCTION legacy_access_signoff_separate() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE member_by text;
BEGIN
  IF NEW.decision <> 'D3' THEN RETURN NEW; END IF;
  SELECT recorded_by INTO member_by FROM legacy_access_decisions WHERE revision = NEW.member_revision;
  IF member_by IS NULL OR member_by = NEW.recorded_by THEN
    RAISE EXCEPTION 'legacy access sign-off needs a second operator' USING ERRCODE = '23514',
      CONSTRAINT = 'legacy_access_decisions_signoff_separate';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER legacy_access_signoff_separate BEFORE INSERT ON legacy_access_decisions
  FOR EACH ROW EXECUTE FUNCTION legacy_access_signoff_separate();
```

- The CLI maps that constraint to `refused.decisionSigner`, writes nothing and exits 2.
- `accessTerms` also returns `null` when the D3 row's `recorded_by` equals the D1 row's. A row written past the trigger (by a superuser, for example) then still reads as no terms.
- D2 (the claim policy) has no separation rule. Any operator admin may record it, including the D1 recorder. A D2 of `offer` grants nothing on its own: the member role still needs D1 and its D3 sign-off.
- A new D1 voids the old sign-off automatically, because `accessTerms` requires D3 to name the latest D1. The new D1 needs a fresh D3 from someone other than its own recorder.

## 5. The recording run, end to end

1. Operator A records D1 (`recruiter/self` for members, per the recorded decision) and D2 (`offer`). Each run is its own invocation, with the desk comment and Linear issue for that decision.
2. Operator B, a different operator admin, records D3 with the same value. The insert binds it to A's latest D1.
3. The next `m4 write` refresh reads the terms and re-derives the open rows under the recorded policy (design §4). Offers appear only then.

Refusals, all exit 2 with nothing written:

| Code | When |
|---|---|
| `decisionUnpinned` | the pinned flag is off (today) |
| `decision` | a setting is missing or malformed, `M4_ACCESS_OPERATOR` included |
| `decisionOperator` | the operator is not a verified operator admin, checked before the insert and again inside it |
| `decisionValue` | the 0413 CHECKs refuse the value or the desk or Linear reference |
| `decisionNoMember` | a D3 names no current D1 with that value |
| `decisionSigner` | a D3 by the D1 recorder |
| `writerBusy` / `writerLost` | as today |

## 6. Proof the build must carry

The suites, extending the #1276 ones:

- Unit (`m4-cli.test.ts`): each refusal above, with the injected `accessDecisions: true`. The default build still refuses `decisionUnpinned`.
- Postgres (`postgres-import-m4-access-offers.test.ts`, new journey `OFFERS_RECORDER`):
  - A records D1 and D2, and `recorded_by` is A on both rows. A's own D3 is refused `decisionSigner`. B's D3 is accepted, and `accessTerms` returns the terms.
  - An operator without an admin grant, with an unverified address, or with an address verified by staff only, is refused `decisionOperator` with no row written.
  - Revoking A's grant between the check and the insert (a held lock in the test) writes no row.
  - A new D1 by B voids the terms. A D3 by B on B's new D1 is refused, and a D3 by A is accepted.
  - A row inserted directly with D3 `recorded_by` equal to D1's, with the trigger disabled under a superuser in the test, reads as no terms.
- Mutants, added to the offers harness: the trigger's equality check removed; the `accessTerms` separation check removed; the in-statement grant check removed; `recorded_by` written as a constant; the operator check run on the pool rather than the writer session.

The flag flips to `true` in that same build PR, after it passes review. Recording then still waits for the before-enable PRs (civil ID at delivery, pointer-only rows, offer expiry, and the no-owner report).

## 7. Open questions for review

1. **Stronger proof of the person.** The setting names a principal, as `dispose` does. A stronger option binds the run to a fresh sign-in: the recorder would need a `login_sessions` row for that principal created in the last 10 minutes, with the operator pasting a one-time code that the gateway's admin page shows. That adds a gateway page and a code table. The proposal is the `dispose` model now, and the stronger option for every M-4 operator step together later, so the two don't drift apart.
2. **Lane split.** The migration, `legacy-decisions.ts` and the trigger are access-lane paths. The `m4-cli.ts` changes are importer paths and need the importer's OK, or the importer builds them. The proposal is that the access lane builds the whole PR with the importer's OK, as for 0414 and 0415.

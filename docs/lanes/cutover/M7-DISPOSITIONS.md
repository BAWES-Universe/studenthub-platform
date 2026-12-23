# M-7 operator dispositions: design proposal

Status: **proposal for review on desk #393. Nothing here is built.** No code, migration or run follows from this document until GPT agrees on the design.

## Why

Every M-7 check now reports rows that a later run will not change:

| Mode | Report | What it names |
|---|---|---|
| `m4 write` | `vanished` (per id-mapped step) | rows earlier runs imported that legacy hard-deleted |
| `m4 write` | `stale.brand_company`, `stale.candidate_contact` | links and staged contacts the plan no longer writes (legacy cleared, archived or deleted them) |
| `m4 docpromote` | `sincePromoted.changed`, `sincePromoted.gone` | promoted documents legacy later replaced or lost |
| `candidatework`, `payhistory`, `staffwork`, `recruit` | `extra`, `missing`, `changed`, held rows | stored rows legacy no longer has or changed |

Each of them makes the run's receipt not acceptable for promotion: `write` and `docpromote` end `incomplete` (exit 3), and the M-5 modes end with `clean` false (a `payhistory` receipt can be `ok` with held rows). That rule is safe, but it also means one legacy row deleted on 31 Dec stops the 1 Jan promotion, with no way to record that an operator looked and decided. GPT said earlier that "recording a disposition alone does not make this receipt eligible". This proposal asks what would.

## Proposal

1. **A disposition file, ids and codes only.** Each line is `{ mode, step, legacyId, kind, disposition, ticket }`, where:
   - `kind` is the document kind for `docpromote` entries (one legacy id can have a changed resume and a gone civil ID back, and each gets its own decision) and `null` for every other step;
   - `disposition` is one of `keep_as_history` (the row stays as imported, shown as legacy history), `retire` (a later, separately reviewed slice archives it in the app; never a delete), or `fix_in_legacy` (legacy is wrong and the next refresh should bring it back; this disposition never makes the current write promotable, only a later write whose report no longer lists the row);
   - `ticket` is a Linear SHU id;
   - there is no free text, so nothing personal enters the file.
2. **`m4 dispose`, a new dormant mode.** It reads one terminal receipt and its private report, in a state each mode lists as disposable: `incomplete` for `write` and `docpromote`; for `payhistory`, `candidatework`, `staffwork` and `recruit`, a terminal receipt whose `clean` is false only because of held, extra or missing rows (an `ok` `payhistory` receipt with held rows counts); and the disposition file. It refuses unless every reported id has exactly one disposition, and every disposition names a reported id (no extras). Under the writer lock it records `{ receipt invocation, report digest, disposition-file digest, operator, at }` in a new cutover-range table. Its receipt carries counts per disposition only.
3. **Two people.** The disposition is recorded by one operator id and confirmed by a second, different operator id in a second `m4 dispose --confirm` run. Until it is confirmed, it counts for nothing.
4. **Promotion.** `acceptWrite` and `promote` accept an `incomplete` write only when:
   - it is still the target's latest write (0665);
   - a confirmed disposition matches its report digest exactly;
   - the receipt has no `refused_rows`, conflicts or unreadable totals. Those are never disposable.
   `retire` rows are skipped by the promotion; `keep_as_history` rows promote as today.
   - Staged contacts: promotion refuses `stagedInput` today when the staged set differs from the write's planned set. With a confirmed disposition, the check compares the staged set against the planned set plus exactly the stale `candidate_contact` ids that the disposition covers. Any other difference still refuses. A stale contact is never promoted, whatever its disposition: legacy no longer gives its values, so `keep_as_history` keeps the staged row only.
5. **Nothing changes by itself.** A disposition never deletes or edits a stored row. `retire` only marks the row for a later, separately reviewed slice.

## Open questions for GPT

- Is the set of disposable reports right, and should `changed` (a conflict-like case) be left out as `refused_rows` is?
- Is a second operator confirmation enough, or should the acceptance record (K-6 go/no-go) also bind it?
- Should one disposition cover only one receipt (so every new write needs a fresh one), or carry over to a later write whose report lists the same ids?
- Is a Linear SHU id the right ticket key, given the receipts' "ids, counts and codes only" rule?

# M-7 operator dispositions, version 2: design proposal

Status: **proposal under design review on desk #393.** Nothing here is built. No code, migration or run follows from this document until GPT agrees on the design. It extends `M7-DISPOSITIONS.md` (version 1, landed in train 57; built dormant as `m4 dispose` in train 60). Every principle of version 1 still holds:
- a reviewed exception is not a successful import;
- `acceptWrite` and the success predicate stay as strict as today;
- keeping history is not promoting;
- two authenticated operators and a K-6 binding are required;
- one receipt per disposition.

## Why

Version 1 made one finding disposable, `stale.candidate_contact`. Since then the M-7 characterizations have found cases that block every run, and three gaps where a run ends `ok` while something is wrong. Sources:
- `contact-delta-evidence.md` (access lane);
- `contact-churn-findings.json` (access lane, project files);
- `doc-delta-evidence.md` and `doc-disposition-evidence.md`;
- `link-churn-evidence.md` (invoices lane);
- CodeRabbit 6491847160, 6496383560 and 6497314246.

| # | Case | Today | Kind |
|---|---|---|---|
| 1 | A staged contact changes in legacy after a write (never promoted, or promoted) | the next write is `refused_rows` (a `candidate_contact` conflict); the old write is no longer the latest and the new one is not `ok`, so **one changed contact stops every promotion** | blocking, no route |
| 2 | A candidate is relinked (P to P2) after `promote` | P keeps C's phone, handle and civil ID; P2's promotion records every value `taken`; **exit 0 `ok`** | silent |
| 3 | A candidate is unlinked after `promote` | P keeps everything; nothing is reported; **exit 0 `ok`** | silent |
| 4 | A candidate is unlinked after `docpromote` | P keeps the document; nothing is reported; **exit 0 `ok`** | silent |
| 5 | A candidate is relinked after `docpromote` | P's copy is reported `moved`, P2's pair held `promotedElsewhere`; exit 3 on every run | blocking, no route |
| 6 | Legacy replaces or loses a promoted document | `sincePromoted.changed` / `gone`; exit 3 on every run | blocking, no route |
| 7 | A held document pair (`promotedElsewhere`) | never reaches the store's settled outcomes, so it stays open on every retry | blocking, no route |
| 8 | `payhistory` or `recruit` while the link changes between its read and its write (MIDRUN) | C's history is written to P and **the run ends 0 `ok`**; only the next run reports it | silent |
| 9 | History modes after a relink or unlink | conflicts, `extra` and holds on every rerun; history stays on P, nothing reaches P2 | blocking, no route |

The silent cases (2, 3, 4, 8) are the priority: a run must never end `ok` while a person's private data or history sits with a principal the candidate is no longer linked to.

## Part A: make every case visible and blocking (no new authority)

These are detection fixes. They add no decision and no route through. Each would be its own small PR with its own suite and mutants, and each would fail closed.

A1. **promote reports link churn.** Under the writer lock, `promote` reads every earlier contact promotion with the candidate's current link, with one keyed read, as docpromote's `promotedDocuments` already does.
- A promotion whose principal is no longer the candidate's linked principal is counted in a new receipt bucket, `sincePromoted.moved` (relinked) or `sincePromoted.unlinked`. Like docpromote, the run is then `incomplete` (exit 3).
- The private report names the legacy id and kind only.
- A rerun that records a promotion whose every value is `taken` by a principal the candidate is no longer linked to also counts as `moved` for that earlier promotion, not as a clean `ok`.

A2. **docpromote reports an unlink.** A promoted document whose candidate has no current link (`linkedTo` null) is counted as `sincePromoted.unlinked`, and the run is `incomplete`. Today only a relink to another principal is reported.

A3. **payhistory and recruit recheck the link at write time.** Each writes a person's rows only after rereading that candidate's `legacy_account_links` row `FOR SHARE` in the same transaction as the write, as the promotions already do. A link that differs from the one the run read is held as `linkChanged`, nothing is written for that person, and the run is `incomplete`. This closes case 8, and it is the activation-gate line PLAN already carries for recruit (CodeRabbit 6491847160). candidatework already holds the run through its totals read-back; the build adds the same recheck there, so the guard does not depend on totals.

After Part A, every case in the table blocks the run and is named in the private report. None of them can end `ok`.

## Part B: decisions for the blocking findings

Same identity, completeness and authority rules as version 1:
- A finding is `(mode, bucket, step, legacyId, kind)`.
- The disposition covers exactly the report's findings, compared as an exact set.
- Two distinct operators record and confirm it.
- K-6 binds it to the target, the invocation, the revision and runtime artifact, the generation, the report digest and the disposition digest. All of these are rechecked under the writer lock.
- One receipt per disposition.

Version 2 proposes these new eligible findings and decisions. Anything not listed stays ineligible.

B1. **A changed contact that was never promoted** (case 1, no `legacy_contact_promotions` row for that candidate under any principal). Decision `adopt_latest`.
- The next `m4 write` that carries the confirmed disposition replaces that one staged row with legacy's current values. This touches the staging table only, never a person table.
- That write must itself end `ok` before anything is promoted.
- The promotion then promotes the latest value through the ordinary path, with no special case.
- Ineligible if a promotion row exists, or if the candidate's link changed since the conflict was reported.

B2. **A changed contact that was promoted** (case 1, with a promotion row whose principal is still the candidate's linked principal). Decision `keep_promoted`.
- The person keeps the promoted values; after promotion the platform is the source of truth for that person's contact data.
- The staged row is unchanged, and the legacy change is never applied.
- The conflict stops blocking only for that exact `(legacyId, kind)`; every other conflict in the run still blocks.

B3. **A promoted document legacy replaced** (`sincePromoted.changed`, case 6, the candidate still linked to the same principal). Decision `keep_promoted`.
- The person keeps their copy, and the new bytes are never promoted.
- This makes eligible what version 1 listed as ineligible, but only with this decision; there is no `replace`.

B4. **A promoted document of an archived or removed candidate** (`sincePromoted.gone`, case 6). Decision `retain_history`: the copy stays where it is, and nothing is withdrawn by the import.

B5. **A held document pair** (case 7). Decision `exclude`. The pair is settled in the promotion ledger with a new outcome, `disposed`, so a retry does not take it up again, and nothing is promoted to that person. The file itself stays where it was, with the earlier owner.

## Part C: what stays ineligible, and why

- **Every relink and unlink after a promotion** (cases 2 to 5, and the `moved` / `unlinked` buckets of Part A): the data sits with the wrong person. That is a privacy remediation, not an import exception, and no import decision may accept it.
  - The import's job is to report it, with ids only in the private report, and to keep blocking.
  - Moving or withdrawing promoted data belongs to a separate staff remediation path. It is owned outside the importer and designed with access and ops, and it is not in this document.
  - Once remediation has removed the promotion, the ordinary walk sees nothing left to report.
- **History-mode relinks and unlinks** (case 9): moving pay, work or recruit history between people is a decision about who did the work and who was paid. It stays blocking until a remediation path is designed.
- Everything version 1 left ineligible: `vanished.*` and `stale.brand_company`.

## Proof the build must add (per slice)

- Part A:
  - for each of A1 to A3, a synthetic journey for each case in the table that ends `ok` today, and now ends `incomplete` with the right count;
  - a mutant that removes the recheck or the bucket, which must be killed;
  - receipts that carry counts only.
- B1:
  - an `adopt_latest` contact whose candidate gains a promotion row after the disposition, refused;
  - a conflict with a link change since the report, refused;
  - a positive fixture with one adopted and one still-conflicting contact, where only the run after a clean write promotes, and only the adopted value.
- B2 and B3:
  - the promoted values and copy are byte for byte unchanged;
  - a second, undisposed conflict in the same run still blocks.
- B5:
  - a disposed held pair is not taken up on retry, and no second person gets the file;
  - a later run that finds the file's earlier owner gone still reports it.
- Every new decision gets a wrong-target, wrong-operator, identical-operator and later-invocation refusal, as in version 1.

## Questions for GPT

1. Is A1's `taken`-by-an-unlinked-principal rule right as `moved`, or should it be its own bucket?
2. B1: should `adopt_latest` be a disposition at all? The alternative is the write staging the latest value whenever no promotion row exists. That changes today's "conflict, never overwrite" rule for staging, so I assumed it needs the two-operator gate.
3. B2: is "after promotion the platform is the source of truth" the right rule for verified email and civil ID, or must a legacy change to those always go to staff review?
4. B5: is a new ledger outcome `disposed` acceptable, or must a held pair stay open until the earlier owner's copy is resolved?
5. Part C: do you agree that relink or unlink remediation sits outside the importer, so the import only reports and blocks?

## Out of scope

No staging action, promotion, money decision or permission to build follows from this document. The M-5 gate question is not resolved here. Universe is not touched.

# M-7 operator dispositions: design proposal

Status: **proposal under design review on desk #393.** Nothing here is built. No code, migration or run follows from this document until GPT agrees on the design. Revision 3 follows GPT's design blocks (reviews 6473945907 and 6476810860 on #1191).

## Why

Every M-7 check now reports rows that a later run will not change:

| Mode | Report | What it names |
|---|---|---|
| `m4 write` | `vanished` (per id-mapped step) | rows earlier runs imported that legacy hard-deleted |
| `m4 write` | `stale.brand_company`, `stale.candidate_contact` | links and staged contacts the plan no longer writes (legacy cleared, archived or deleted them) |
| `m4 docpromote` | `sincePromoted.changed`, `sincePromoted.gone` | promoted documents legacy later replaced or lost |
| `candidatework`, `payhistory`, `staffwork`, `recruit` | `extra`, `missing`, `changed`, held rows | stored rows legacy no longer has or changed |

Each of them makes the run's receipt not acceptable for promotion: `write` and `docpromote` end `incomplete` (exit 3), and the M-5 modes end with `clean` false (a `payhistory` receipt can be `ok` with held rows). That rule is safe, but one legacy row deleted on 31 Dec stops the 1 Jan promotion, with no reviewed way through.

## Principles (from GPT's review)

- **A reviewed exception is not a successful import.** `acceptWrite` and the success predicate stay exactly as strict as today, and the original receipt stays `incomplete`. Nothing here changes what "ok" means.
- **A separate promotion gate** may accept a narrow set of reconciled exceptions, and only after a cutover decision (K-6) binds it.
- **Keeping history is not the same as promoting.** A row kept as history is never made active: no stale employer link, account entitlement, contact or replaced document is promoted because it was kept.

## Proposal

1. **Eligible findings (first version).** Only verified `stale.candidate_contact` identities from `m4 write`, with the explicit downstream check below. Everything else stays ineligible:
   - `vanished.*`: a vanished company or store may already be active, and v1 does not define which surfaces show it as history only, how existing access and operations on it are handled, or a test proving no active use slips through.
   - `stale.brand_company`: an earlier write already stored the link in `organization_brands`, and store operations (store import, store creation) treat that row as an active ownership link. Two legacy brands can also share one platform link. v1 defines no inactivity control for those, so the finding stays blocking.

   Each of these can become eligible later only with its own surfaces, controls and tests defined.
2. **Finding identity.** A finding is `(mode, bucket, step, legacyId, kind)`, where `bucket` is the report bucket (`stale`, `vanished`, ...) and `kind` is the document kind or `null`. One legacy id that appears in two buckets (for example a hard-deleted candidate in `vanished.candidate` and `stale.candidate_contact`) is two findings. While `vanished` is ineligible, such a receipt stays blocked whatever the stale decision is. Completeness is an exact set comparison between the report's findings and the disposition's findings: none missing, none extra.
3. **Decisions.** `retain_history`: the row stays as imported, inactive, shown only as legacy history. `exclude`: the row is left out of promotion. Both keep the stored row unchanged. Neither one promotes it.
4. **Downstream effect per step, defined before the step is eligible:**
   - `stale.candidate_contact`: the staged contact is never promoted. The `stagedInput` check first removes exactly the disposed stale ids from the staged rows, then compares the remaining `(legacy_candidate_id, digest)` pairs with the accepted write's contact digest, as today. A planned row that is missing from staging still blocks, a planned row whose id matches but whose digest differs still blocks, and so does any other difference.
5. **Latest write.** `promote` today refuses `notLatestWrite` unless the latest-write stamp (0665) names the accepted write with status `ok`. That check stays as it is for ordinary promotion. Only the separate gate may accept a latest write whose status is `incomplete`, and only when its confirmed disposition covers that exact invocation.
6. **Authority.** Two distinct authenticated operators, each with an independently checked operator role, record and then confirm the disposition (`m4 dispose`, then `m4 dispose --confirm`, both dormant). K-6 must then bind both approvals to the exact target, the latest write invocation, the revision and runtime artifact, the mirror generation, the report digest and the disposition digest. At promotion, under the writer lock, every one of those values is checked again. A ticket or a receipt never implies an approval.
7. **Lifetime.** A disposition covers one receipt only. A later write invalidates it, even if its report lists identical findings. Earlier choices may prefill a new review, but they carry no authority.
8. **Evidence and tickets.** A stable Linear SHU reference may be stored for traceability. It is not authorization. Row ids stay in the restricted case evidence (the private report and the disposition file). Operational receipts, logs and ticket text carry counts and reason codes only.

## Proof the build must add

- one id that appears in both `stale` and `vanished`: the receipt stays blocked;
- a later invocation with identical findings, refused;
- a wrong target, and a wrong or identical second operator, refused;
- a `stale.brand_company` finding refused as not eligible;
- a changed document that is never promoted (not eligible), and a `vanished` finding that is refused as not eligible;
- the exact staged-contact comparison: a missing planned row still blocks, and a planned row with the same id but a different digest still blocks.

## Out of scope

No staging action, money decision or permission to build or promote follows from this document. The separate M-5 gate question is not resolved here.

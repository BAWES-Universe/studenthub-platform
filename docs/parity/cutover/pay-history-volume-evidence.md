# M-5 pay history at legacy volume: `m4 payhistory` end to end

Suite: `packages/db/test/postgres-import-m5-pay-volume.test.ts` (3 tests, about 55 s locally; prefix `m5pv_<run>_`,
env `M5_PAY_VOLUME_RUN_ID` / `M5_PAY_VOLUME_LEDGER`). Synthetic data only; no legacy copy is read.

## Fixture

A seeded generator (mulberry32) builds rows shaped like legacy's `transfer`, `transfer_candidate` and `contract`:
6,000 parent transfers (a tenth split over one sub-company child, so 6,600 transfer rows), 74,205 lines, 300 companies,
60 sub-companies, 1,500 stores, 10,000 linked candidates and 100 never linked. 2% of lines are soft-deleted, 5% unpaid.
Transfer 0 is one person's 2,000 lines, for the earlier-pay page. That is above the legacy volume measured in
`tools/volume` (4,800 transfers, 60,000 lines). The database is `ANALYZE`d after companies, stores and links are loaded,
as an operator would after loading M-4, so the empty read model's statistics are the ones a real target can have.

## What it asserts

`M5_PAY_VOLUME_RUN`, through `main(["payhistory"])` with the real Postgres target:

- The plan equals an independent oracle over the same rows: 5,293 transfers, 62,004 lines, 15,679 settled lines,
  1,495 excluded; held exactly `lines_held` (unlinked candidate), `no_lines` (every line deleted), `parent_held`
  (their children), and lines only `no_person`.
- Every planned transfer is inserted, the read model reconciles clean (nothing missing, extra or changed; totals agree;
  the store matches the plan), and legacy's own totals match with only named gaps.
- Statements: a fixed set (24) plus exactly six per written transfer (digest read, FOR SHARE link recheck, savepoint,
  transfer, lines in one statement, release) plus one per child set. No statement grows with lines. The same statement
  texts run at 30 transfers, and the legacy copy is read the same number of times.
- A replay finds every transfer unchanged and writes nothing to the read model.

`M5_PAY_VOLUME_READS`, on the written read model:

- The legacy totals read (captured from the run) runs no subplan once per row.
- The /pay earlier-pay page (`PostgresPayHistoryReads.legacyList`) for the person with 1,853 lines reads them through
  `legacy_pay_history_lines_person`, with no scan of every line and no per-row subplan. Times are diagnostics only,
  never asserted: locally, count 3 ms, first page 5 ms, last page 9 ms, against the page's own 2 s statement timeout.

Hand mutants, all killed: no link recheck on insert; settled ignoring transfer status; a held line not holding its
transfer; `stored()` dropping children; the page not using the person index; a replay rewriting.

## Finding (reported to the importer; fixed in b1055b7e)

When the read model's statistics were taken while it was empty (any `ANALYZE` before the first import), the write
is quadratic in transfers. Each line's foreign-key check on `legacy_pay_history_transfers` uses the session's cached
generic plan, made when the table had no rows: a sequential scan. Every line then scans every transfer written so far
in the same transaction.

| | first run | per-line insert, first to last eighth | `legacy_pay_history_transfers` sequential scans |
|---|---|---|---|
| analyzed while empty (as is) | 35 to 39 s | 0.10 to 0.74 ms | 62,859 scans, 160,334,951 rows read |
| never analyzed | 11.4 s | flat | |
| analyzed, plus `SET LOCAL plan_cache_mode = force_custom_plan` in `importTransfers` | 14.6 s | flat | 5,710 scans, 576,446 rows; 62,137 index scans |
| the importer's fix b1055b7e (the same setting in `importTransfers` and `stored()`) | 10.6 s | flat | 5,710 scans, 576,446 rows; 62,137 index scans |

The same seq-scan choice shows in `stored()`: its children subquery scans all children once per transfer (5,295
scans, 2.9 M rows, about 0.2 s here). It grows with transfers times children but is small at this volume. The setting
in `stored()` does not change it, since its statements are planned for their values already: on b1055b7e the counts
are the same. An `ANALYZE` of the read model after the import commits, or a join in place of the correlated subquery,
would. It is left as is. The import holds its FOR SHARE
link locks for the whole call, so staff link changes wait the whole 35 s.

Reproduced outside the suite on a bare schema (4,000 transfers of 12 lines): analyzed while empty, 0.8 to 7.2 ms per
insert with savepoints and 0.7 to 3.3 ms without; not analyzed, flat at about 0.5 ms; with `force_custom_plan`, flat.

The suite now pins the fix: rows read by sequential scans of `legacy_pay_history_transfers` during the run stay under
20 per planned line (576,446 with the fix, against 160 M without it).

## stored() children read (fixed in 8a956090)

`stored()` built each transfer's children with a correlated subquery, which scanned every child once per transfer:
5,295 sequential scans reading 2,884,685 rows at this volume, growing with transfers times children. The importer's
8a956090 reads them once, grouped by transfer, in a LEFT JOIN: 3 scans, 545 rows. `M5_PAY_VOLUME_RUN` now pins it:
the children are read at least once, and sequential scans of them read at most 10 rows per stored child.
## Rerun after legacy moves on (`M5_PAY_VOLUME_RERUN`)

In a world of its own, the first run writes 5,293 transfers. Then legacy moves on: 500 new transfers, 20 stored
transfers with a 1.000 bonus on one line, 10 candidates of stored transfers linked to new people, and 50 candidates
linked for the first time. The second run, against the same oracle:

- inserts 818 transfers: the new ones that plan, and 349 held transfers released by the new links;
- finds 5,203 stored transfers unchanged and holds 90 as conflicts: the 20 changed amounts, plus every stored
  transfer with a line of a moved candidate, since the line names a different person. The conflicts are exactly those;
- leaves every stored transfer, child and line byte for byte as the first run wrote it, and adds exactly the new
  split transfers' own children (sub-company, status, parent), with `childrenDiffer` 0;
- reconciles with the conflicting transfers as `changed`, lines `changed` exactly where an amount or a person
  changed (100), `amountDiffers` 20, and nothing missing or extra; exit 3, `incomplete`;
- sends the same 26 fixed statements, plus 6 per new transfer and 1 per new child set, 2 per unchanged stored
  transfer (digest read and link recheck) and 1 per conflict (digest read);
- reads 23,626 rows by sequential scans of the transfers, against a bound of 10 per transfer plus 20 per new line,
  with at least one transfer scan per new line counted, so the counts are known to be flushed.

The second run takes about 3.8 s locally (diagnostic only). Hand mutants, all killed: the line digest ignoring the
person; the stored digest not looked up; reconciliation not counting changed transfers; a conflict counted as
unchanged.

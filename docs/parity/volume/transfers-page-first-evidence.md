# Finance transfers list at legacy volume: company filter and later pages

Follow-up to X-5 ([x5-volume-evidence.md](x5-volume-evidence.md)). The X-5 notes listed one open item in the shared transfer list: a sequential scan of `pay_transfers` for `company_id = ANY(<800 ids>)`. This change measures it at legacy volume, finds that it is not worth an index, and fixes what the same EXPLAIN shows is the real cost of a later page.

All numbers come from a local PostgreSQL 17 database seeded by the X-5 volume seeder at scale 1 (synthetic data only): 7,200 transfers of 800 companies, 72,000 pay lines, with migration 0597's index on `pay_transfer_lines(transfer_id)`. Central Finance sees every company, so the list's array has 800 ids.

## The company filter: no index

- **Central Finance (800 companies):** the scan of `pay_transfers` reads all 7,200 rows in about 1 ms, and every row matches. No index can beat that. With a trial partial index on `pay_transfers(company_id) WHERE NOT deleted`, the planner still chose the sequential scan.
- **One company (`/organization/<id>/transfers`, 48 of 7,200 rows):** the scan takes 0.7 ms. The trial index cut the whole statement from 2.5 ms to 1.95 ms.
- **One transfer (both detail pages):** already an index scan on the primary key (0.1 to 0.2 ms).

So this change adds no migration, and 0598 stays unused. The X-5 note's figure of about 42 ms is not reproduced now that 0597 and the wrong-hourly join have landed: on the wrong-hourly list (see below), the same scan takes 0.97 ms.

## Later pages: pick the page first

`PostgresFinanceTransferReads.list()` used to put `LIMIT $3 OFFSET $4` on the whole statement. The line count, people count and company total are subqueries per transfer, and PostgreSQL evaluates them for every row it produces, skipped rows included. Page 40 therefore counted the lines of about 4,000 transfers to show 100.

The list now picks the page's transfer ids first, through the same shared `TRANSFERS` read (same joins, same filter, same order, `LIMIT` and `OFFSET`), and counts and totals only those transfers. Because the page and the rows shown come from the same shared read, a change to that read, such as its deleted-transfer filter, applies to both. The order is one constant used twice, so the page and the order it is shown in cannot drift apart.

Statement time, mean of 30 runs, page size 100 (the gateway's), 800 companies, no status filter:

| Page | Before | After |
|---|---|---|
| 1 (OFFSET 0) | 12.6 ms | 11.8 ms |
| 40 (OFFSET 3900) | 93.9 ms | 19.1 ms |
| 72, the last (OFFSET 7100) | 154.6 ms | 15.6 ms |

The same results, row for row: on the seeded database, before and after returned identical rows at OFFSET 0, 100, 3900, 7100, 7199 and 7200 (18 cases), with no status filter and with `complete` and `draft`.

Whole page over the real gateway (X-5 tool, `--scale 1 --iterations 30`, p95):

| Page | X-5 after 0597 | This change |
|---|---|---|
| `/finance/transfers` | 26.5 ms | 25.9 ms |
| `/finance/transfers?page=40` | 117.6 ms | 32.9 ms (measured before amend 1; the statement itself is about 4 ms slower since amend 1, see above) |
| `/organization/x5co-1/transfers` | 6.7 ms | 6.2 ms |

### EXPLAIN before, page 40

The three subplans run 4,001 times each (`loops=4001`).

```
Limit (actual time=104.566..107.137 rows=101 loops=1)
  ->  Result (actual time=17.084..106.968 rows=4001 loops=1)
        ->  Sort (actual time=17.005..17.844 rows=4001 loops=1)
              Sort Key: t.period_end DESC, t.period_start DESC, t.id DESC
              Sort Method: quicksort  Memory: 2048kB
              ->  Hash Left Join (actual time=0.313..6.854 rows=7200 loops=1)
                    Hash Cond: (t.company_id = p.org_id)
                    ->  Hash Join (actual time=0.169..2.688 rows=7200 loops=1)
                          Hash Cond: (t.company_id = o.id)
                          ->  Seq Scan on pay_transfers t (actual time=0.028..1.240 rows=7200 loops=1)
                                Filter: ((NOT deleted) AND (company_id = ANY ('{...800 company ids...}'::text[])))
                          ->  Hash (actual time=0.139..0.141 rows=801 loops=1)
                                Buckets: 1024  Batches: 1  Memory Usage: 62kB
                                ->  Seq Scan on organizations o (actual time=0.003..0.070 rows=801 loops=1)
                    ->  Hash (actual time=0.137..0.139 rows=800 loops=1)
                          Buckets: 1024  Batches: 1  Memory Usage: 58kB
                          ->  Seq Scan on organization_profiles p (actual time=0.003..0.068 rows=800 loops=1)
        SubPlan 1
          ->  Aggregate (actual time=0.003..0.003 rows=1 loops=4001)
                ->  Index Only Scan using pay_transfer_lines_by_transfer on pay_transfer_lines l (actual time=0.001..0.002 rows=10 loops=4001)
                      Index Cond: (transfer_id = t.id)
                      Heap Fetches: 0
        SubPlan 2
          ->  Aggregate (actual time=0.012..0.012 rows=1 loops=4001)
                ->  Sort (actual time=0.010..0.011 rows=10 loops=4001)
                      Sort Key: l_1.person_id
                      Sort Method: quicksort  Memory: 25kB
                      ->  Bitmap Heap Scan on pay_transfer_lines l_1 (actual time=0.003..0.008 rows=10 loops=4001)
                            Recheck Cond: (transfer_id = t.id)
                            Heap Blocks: exact=13264
                            ->  Bitmap Index Scan on pay_transfer_lines_by_transfer (actual time=0.001..0.001 rows=10 loops=4001)
                                  Index Cond: (transfer_id = t.id)
        SubPlan 3
          ->  Aggregate (actual time=0.006..0.006 rows=1 loops=4001)
                ->  Bitmap Heap Scan on pay_transfer_lines l_2 (actual time=0.002..0.004 rows=10 loops=4001)
                      Recheck Cond: (transfer_id = t.id)
                      Heap Blocks: exact=13264
                      ->  Bitmap Index Scan on pay_transfer_lines_by_transfer (actual time=0.001..0.001 rows=10 loops=4001)
                            Index Cond: (transfer_id = t.id)
Planning Time: 2.700 ms
Execution Time: 107.379 ms
```

### EXPLAIN after, page 40

The subplans run 101 times each (the page plus one row, which tells the page whether an older page exists).

```
Sort (actual time=11.111..11.121 rows=101 loops=1)
  Sort Key: t.period_end DESC, t.period_start DESC, t.id DESC
  Sort Method: quicksort  Memory: 40kB
  ->  Hash Join (actual time=8.793..11.008 rows=101 loops=1)
        Hash Cond: (o.id = t.company_id)
        ->  Seq Scan on organizations o (actual time=0.006..0.054 rows=801 loops=1)
        ->  Hash (actual time=8.704..8.708 rows=101 loops=1)
              Buckets: 1024  Batches: 1  Memory Usage: 21kB
              ->  Hash Right Join (actual time=8.579..8.690 rows=101 loops=1)
                    Hash Cond: (p.org_id = t.company_id)
                    ->  Seq Scan on organization_profiles p (actual time=0.007..0.052 rows=800 loops=1)
                    ->  Hash (actual time=8.567..8.571 rows=101 loops=1)
                          Buckets: 1024  Batches: 1  Memory Usage: 19kB
                          ->  Hash Semi Join (actual time=7.782..8.555 rows=101 loops=1)
                                Hash Cond: (t.id = "ANY_subquery".id)
                                ->  Seq Scan on pay_transfers t (actual time=0.027..0.944 rows=7200 loops=1)
                                      Filter: ((NOT deleted) AND (company_id = ANY ('{...800 company ids...}'::text[])))
                                ->  Hash (actual time=7.136..7.138 rows=101 loops=1)
                                      Buckets: 1024  Batches: 1  Memory Usage: 15kB
                                      ->  Subquery Scan on "ANY_subquery" (actual time=7.107..7.125 rows=101 loops=1)
                                            ->  Limit (actual time=7.105..7.117 rows=101 loops=1)
                                                  ->  Sort (actual time=6.781..6.984 rows=4001 loops=1)
                                                        Sort Key: t_1.period_end DESC, t_1.period_start DESC, t_1.id DESC
                                                        Sort Method: quicksort  Memory: 699kB
                                                        ->  Hash Join (actual time=0.146..2.135 rows=7200 loops=1)
                                                              Hash Cond: (t_1.company_id = o_1.id)
                                                              ->  Seq Scan on pay_transfers t_1 (actual time=0.021..1.008 rows=7200 loops=1)
                                                                    Filter: ((NOT deleted) AND (company_id = ANY ('{...800 company ids...}'::text[])))
                                                              ->  Hash (actual time=0.115..0.116 rows=801 loops=1)
                                                                    Buckets: 1024  Batches: 1  Memory Usage: 40kB
                                                                    ->  Seq Scan on organizations o_1 (actual time=0.002..0.053 rows=801 loops=1)
        SubPlan 1
          ->  Aggregate (actual time=0.003..0.003 rows=1 loops=101)
                ->  Index Only Scan using pay_transfer_lines_by_transfer on pay_transfer_lines l (actual time=0.001..0.002 rows=10 loops=101)
                      Index Cond: (transfer_id = t.id)
                      Heap Fetches: 0
        SubPlan 2
          ->  Aggregate (actual time=0.012..0.012 rows=1 loops=101)
                ->  Sort (actual time=0.011..0.011 rows=10 loops=101)
                      Sort Key: l_1.person_id
                      Sort Method: quicksort  Memory: 25kB
                      ->  Bitmap Heap Scan on pay_transfer_lines l_1 (actual time=0.003..0.008 rows=10 loops=101)
                            Recheck Cond: (transfer_id = t.id)
                            Heap Blocks: exact=341
                            ->  Bitmap Index Scan on pay_transfer_lines_by_transfer (actual time=0.001..0.001 rows=10 loops=101)
                                  Index Cond: (transfer_id = t.id)
        SubPlan 3
          ->  Aggregate (actual time=0.005..0.005 rows=1 loops=101)
                ->  Bitmap Heap Scan on pay_transfer_lines l_2 (actual time=0.002..0.003 rows=10 loops=101)
                      Recheck Cond: (transfer_id = t.id)
                      Heap Blocks: exact=341
                      ->  Bitmap Index Scan on pay_transfer_lines_by_transfer (actual time=0.001..0.001 rows=10 loops=101)
                            Index Cond: (transfer_id = t.id)
Planning Time: 5.097 ms
Execution Time: 11.211 ms
```

The 800 ids are elided from both plans as `'{...800 company ids...}'`.

## Proof in the test suite

`packages/db/test/postgres-pay-lines-by-transfer.test.ts`, new test `PAY_TRANSFERS_PAGE_FIRST`, on the suite's own database seeded at scale 0.01 (72 transfers):
- page 3 of size 20 is exactly the matching slice of the whole list (rows, order and `more`);
- the statement the store sends for that page is captured and EXPLAINed with ANALYZE under a generic plan; every scan of `pay_transfer_lines` runs at most 21 times (page size + 1). Before this change it ran 61 times.

Mutation harness `pay-lines-by-transfer-mutations.mjs`: a new mutant moves `LIMIT $3 OFFSET $4` from the page back onto the whole statement. `PAY_TRANSFERS_PAGE_FIRST` kills it with "lines are read for the page's transfers only". 6 of 6 mutants are killed.

These existing suites and harnesses pass unchanged, since their mutants' from-strings still bind exactly once. Amend 1 reran every harness that mutates the transfer or invoice reads (13), and all pass, including `finance-bank-files-acceptance-mutations` 16/16, whose deleted-transfer mutant had survived when the page used its own copy of the filter:
- `postgres-billing-finance-transfers` 5/5 and `billing-finance-transfers-mutations` 21/21;
- `postgres-finance-transfers-acceptance` 2/2 and `finance-transfers-acceptance-mutations` 12/12;
- `postgres-finance-bank-files-acceptance` 2/2 and `postgres-volume-measure` 6/6.

## Not done here

- **`/finance/wrong-hourly` (p95 303 ms, "watch").** Its cost is not `pay_transfers` but the join of all 72,000 lines with current contracts. That join filter reads each line's recorded rate from JSON, which takes about 185 ms of the statement's 215 ms. Making it cheaper needs the recorded rate stored as a column or an expression index, so it would be a change of its own.
- **Keyset paging** is still not done, for the reasons in the X-5 evidence. After this change a later page costs about the same as the first, so it isn't needed for speed.

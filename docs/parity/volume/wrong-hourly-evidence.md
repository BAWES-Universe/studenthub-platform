# /finance/wrong-hourly at legacy volume: set aside lines at the current rate first

Follow-up to [transfers-page-first-evidence.md](transfers-page-first-evidence.md), which left wrong hourly at p95 303 ms ("watch"). The numbers below come from the same setup: local PostgreSQL 17, the X-5 volume seeder at scale 1 (synthetic data only), 72,000 pay lines in 7,200 transfers of 800 companies, and 24,000 contracts. In this data, 1 line in 100 has a rate that differs from the current one.

## Where the time went

The list joins every visible transfer's lines to each person's current hourly contract at the line's store, then keeps the lines whose recorded rate differs. Measured one part at a time over all 72,000 lines:

| Part | Time |
|---|---|
| reading the lines | 3.5 ms |
| choosing the current contracts | 14.9 ms |
| one JSON read of a line's rate | about 16 ms |
| the recorded rate as the list computes it: two JSON reads, the pattern check `^[0-9]{1,9}([.][0-9]{1,3})?$`, the cast | 86.5 ms |

The join filter computes that recorded rate twice per line, once in each half of its `OR`. So about 185 ms of the list's 215 ms went on checking rate patterns of lines that were never going to be listed.

## The change

Before reading a line's rate, the statement now sets aside any line whose rate text is exactly the current rate's text, in the same currency. The pay run copies the rate from the contract as PostgreSQL prints it (for example `1.250`), so an unchanged line always matches. Such a line can never be wrong: its rate is well-formed and equal to the current one. Every other line goes through the full check as before. This includes a rate written another way (`1.25`), a rate that is not well-formed, a NULL on either side, and a currency that differs. No migration and no new column.

PostgreSQL puts the cheaper text comparison first in the join filter, so the pattern check runs only on the lines that are not set aside.

| Statement (mean of 30) | Before | After |
|---|---|---|
| the list, first page | 212.5 ms | 71.6 ms |
| the listed transfers' lines | 20.8 ms | 20.7 ms |

The lines statement reads only the 51 listed transfers' lines, so it was already cheap.

**Identical rows.** On the seeded database, every list and lines statement the store sent returned the same rows with and without the set-aside check. This held for the first page, page 2, status `complete` and status `draft` (8 statements).

**Whole page over the real gateway** (X-5 tool, `--scale 1 --iterations 30`, p95): `/finance/wrong-hourly` went from 303.1 ms ("watch") to 115.1 ms ("ok"). Nothing else on the page changed.

### EXPLAIN before, the list

```
Limit (actual time=214.271..215.233 rows=51 loops=1)
  ->  Result (actual time=214.269..215.227 rows=51 loops=1)
        ->  Sort (actual time=214.194..214.205 rows=51 loops=1)
              Sort Key: ((t.period_end)::text) DESC, ((t.period_start)::text) DESC, t.id DESC
              Sort Method: quicksort  Memory: 41kB
              ->  Hash Left Join (actual time=212.669..214.166 rows=72 loops=1)
                    Hash Cond: (t.company_id = p.org_id)
                    ->  Hash Join (actual time=212.508..213.959 rows=72 loops=1)
                          Hash Cond: (t.company_id = o.id)
                          ->  Hash Semi Join (actual time=212.374..213.802 rows=72 loops=1)
                                Hash Cond: (t.id = l.transfer_id)
                                ->  Seq Scan on pay_transfers t (actual time=0.027..0.978 rows=7200 loops=1)
                                      Filter: ((NOT deleted) AND (company_id = ANY ('{...800 company ids...}'::text[])))
                                ->  Hash (actual time=212.324..212.330 rows=720 loops=1)
                                      Buckets: 2048  Batches: 1  Memory Usage: 65kB
                                      ->  Hash Join (actual time=27.567..212.192 rows=720 loops=1)
                                            Hash Cond: ((l.person_id = cur.person_id) AND ((l.store_id)::text = cur.store_id))
                                            Join Filter: ((CASE WHEN (((l.calculation #>> '{input,rate,payModel}'::text[]) = 'hourly'::text) AND ((l.calculation #>> '{input,rate,candidateHourlyRate}'::text[]) ~ '^[0-9]{1,9}([.][0-9]{1,3})?$'::text)) THEN ((l.calculation #>> '{input,rate,candidateHourlyRate}'::text[]))::numeric(12,3) ELSE NULL::numeric END <> cur.rate) OR ((CASE WHEN (((l.calculation #>> '{input,rate,payModel}'::text[]) = 'hourly'::text) AND ((l.calculation #>> '{input,rate,candidateHourlyRate}'::text[]) ~ '^[0-9]{1,9}([.][0-9]{1,3})?$'::text)) THEN ((l.calculation #>> '{input,rate,candidateHourlyRate}'::text[]))::numeric(12,3) ELSE NULL::numeric END IS NOT NULL) AND (cur.currency_code <> l.currency_code)))
                                            Rows Removed by Join Filter: 71280
                                            ->  Seq Scan on pay_transfer_lines l (actual time=0.001..4.785 rows=72000 loops=1)
                                            ->  Hash (actual time=25.462..25.467 rows=24000 loops=1)
                                                  Buckets: 32768  Batches: 1  Memory Usage: 2355kB
                                                  ->  Subquery Scan on cur (actual time=16.650..22.018 rows=24000 loops=1)
                                                        ->  Unique (actual time=16.648..20.158 rows=24000 loops=1)
                                                              ->  Sort (actual time=16.647..17.600 rows=24000 loops=1)
                                                                    Sort Key: c.candidate_principal_id, (lower(c.store_id)), c.start_date DESC, c.id
                                                                    Sort Method: quicksort  Memory: 3019kB
                                                                    ->  Hash Left Join (actual time=0.018..10.787 rows=24000 loops=1)
                                                                          Hash Cond: (c.currency_id = k.id)
                                                                          ->  Seq Scan on pay_contracts c (actual time=0.003..4.044 rows=24000 loops=1)
                                                                                Filter: ((start_date <= '2026-12-21'::date) AND ((end_date IS NULL) OR (end_date >= '2026-12-21'::date)) AND (pay_model = 'hourly'::text) AND (status = 'active'::text))
                                                                          ->  Hash (actual time=0.003..0.004 rows=1 loops=1)
                                                                                Buckets: 1024  Batches: 1  Memory Usage: 9kB
                                                                                ->  Seq Scan on catalogue_items k (actual time=0.002..0.002 rows=1 loops=1)
                          ->  Hash (actual time=0.129..0.130 rows=801 loops=1)
                                Buckets: 1024  Batches: 1  Memory Usage: 62kB
                                ->  Seq Scan on organizations o (actual time=0.006..0.061 rows=801 loops=1)
                    ->  Hash (actual time=0.149..0.149 rows=800 loops=1)
                          Buckets: 1024  Batches: 1  Memory Usage: 58kB
                          ->  Seq Scan on organization_profiles p (actual time=0.011..0.064 rows=800 loops=1)
        SubPlan 1
          ->  Aggregate (actual time=0.004..0.004 rows=1 loops=51)
                ->  Index Only Scan using pay_transfer_lines_by_transfer on pay_transfer_lines l_1 (actual time=0.002..0.003 rows=10 loops=51)
                      Index Cond: (transfer_id = t.id)
                      Heap Fetches: 0
        SubPlan 2
          ->  Aggregate (actual time=0.010..0.010 rows=1 loops=51)
                ->  Sort (actual time=0.009..0.009 rows=10 loops=51)
                      Sort Key: l_2.person_id
                      Sort Method: quicksort  Memory: 25kB
                      ->  Bitmap Heap Scan on pay_transfer_lines l_2 (actual time=0.003..0.006 rows=10 loops=51)
                            Recheck Cond: (transfer_id = t.id)
                            Heap Blocks: exact=172
                            ->  Bitmap Index Scan on pay_transfer_lines_by_transfer (actual time=0.001..0.001 rows=10 loops=51)
                                  Index Cond: (transfer_id = t.id)
        SubPlan 3
          ->  Aggregate (actual time=0.005..0.005 rows=1 loops=51)
                ->  Bitmap Heap Scan on pay_transfer_lines l_3 (actual time=0.002..0.003 rows=10 loops=51)
                      Recheck Cond: (transfer_id = t.id)
                      Heap Blocks: exact=172
                      ->  Bitmap Index Scan on pay_transfer_lines_by_transfer (actual time=0.001..0.001 rows=10 loops=51)
                            Index Cond: (transfer_id = t.id)
Planning Time: 3.019 ms
Execution Time: 215.335 ms
```

### EXPLAIN after, the list

The first condition in the join filter is the set-aside check (as PostgreSQL rewrites `NOT (a AND b)`).

```
Limit (actual time=75.546..76.534 rows=51 loops=1)
  ->  Result (actual time=75.544..76.528 rows=51 loops=1)
        ->  Sort (actual time=75.470..75.481 rows=51 loops=1)
              Sort Key: ((t.period_end)::text) DESC, ((t.period_start)::text) DESC, t.id DESC
              Sort Method: quicksort  Memory: 41kB
              ->  Hash Left Join (actual time=73.890..75.426 rows=72 loops=1)
                    Hash Cond: (t.company_id = p.org_id)
                    ->  Hash Join (actual time=73.736..75.226 rows=72 loops=1)
                          Hash Cond: (t.company_id = o.id)
                          ->  Hash Semi Join (actual time=73.597..75.064 rows=72 loops=1)
                                Hash Cond: (t.id = l.transfer_id)
                                ->  Seq Scan on pay_transfers t (actual time=0.028..0.990 rows=7200 loops=1)
                                      Filter: ((NOT deleted) AND (company_id = ANY ('{...800 company ids...}'::text[])))
                                ->  Hash (actual time=73.542..73.547 rows=720 loops=1)
                                      Buckets: 2048  Batches: 1  Memory Usage: 65kB
                                      ->  Hash Join (actual time=26.242..73.459 rows=720 loops=1)
                                            Hash Cond: ((l.person_id = cur.person_id) AND ((l.store_id)::text = cur.store_id))
                                            Join Filter: (((cur.currency_code <> l.currency_code) OR ((l.calculation #>> '{input,rate,candidateHourlyRate}'::text[]) <> (cur.rate)::text)) AND ((CASE WHEN (((l.calculation #>> '{input,rate,payModel}'::text[]) = 'hourly'::text) AND ((l.calculation #>> '{input,rate,candidateHourlyRate}'::text[]) ~ '^[0-9]{1,9}([.][0-9]{1,3})?$'::text)) THEN ((l.calculation #>> '{input,rate,candidateHourlyRate}'::text[]))::numeric(12,3) ELSE NULL::numeric END <> cur.rate) OR ((CASE WHEN (((l.calculation #>> '{input,rate,payModel}'::text[]) = 'hourly'::text) AND ((l.calculation #>> '{input,rate,candidateHourlyRate}'::text[]) ~ '^[0-9]{1,9}([.][0-9]{1,3})?$'::text)) THEN ((l.calculation #>> '{input,rate,candidateHourlyRate}'::text[]))::numeric(12,3) ELSE NULL::numeric END IS NOT NULL) AND (cur.currency_code <> l.currency_code))))
                                            Rows Removed by Join Filter: 71280
                                            ->  Seq Scan on pay_transfer_lines l (actual time=0.002..4.643 rows=72000 loops=1)
                                            ->  Hash (actual time=25.692..25.696 rows=24000 loops=1)
                                                  Buckets: 32768  Batches: 1  Memory Usage: 2355kB
                                                  ->  Subquery Scan on cur (actual time=17.022..22.391 rows=24000 loops=1)
                                                        ->  Unique (actual time=17.020..20.457 rows=24000 loops=1)
                                                              ->  Sort (actual time=17.019..17.959 rows=24000 loops=1)
                                                                    Sort Key: c.candidate_principal_id, (lower(c.store_id)), c.start_date DESC, c.id
                                                                    Sort Method: quicksort  Memory: 3019kB
                                                                    ->  Hash Left Join (actual time=0.014..11.098 rows=24000 loops=1)
                                                                          Hash Cond: (c.currency_id = k.id)
                                                                          ->  Seq Scan on pay_contracts c (actual time=0.004..4.229 rows=24000 loops=1)
                                                                                Filter: ((start_date <= '2026-12-21'::date) AND ((end_date IS NULL) OR (end_date >= '2026-12-21'::date)) AND (pay_model = 'hourly'::text) AND (status = 'active'::text))
                                                                          ->  Hash (actual time=0.004..0.004 rows=1 loops=1)
                                                                                Buckets: 1024  Batches: 1  Memory Usage: 9kB
                                                                                ->  Seq Scan on catalogue_items k (actual time=0.003..0.003 rows=1 loops=1)
                          ->  Hash (actual time=0.135..0.136 rows=801 loops=1)
                                Buckets: 1024  Batches: 1  Memory Usage: 62kB
                                ->  Seq Scan on organizations o (actual time=0.007..0.066 rows=801 loops=1)
                    ->  Hash (actual time=0.140..0.140 rows=800 loops=1)
                          Buckets: 1024  Batches: 1  Memory Usage: 58kB
                          ->  Seq Scan on organization_profiles p (actual time=0.013..0.073 rows=800 loops=1)
        SubPlan 1
          ->  Aggregate (actual time=0.004..0.004 rows=1 loops=51)
                ->  Index Only Scan using pay_transfer_lines_by_transfer on pay_transfer_lines l_1 (actual time=0.002..0.003 rows=10 loops=51)
                      Index Cond: (transfer_id = t.id)
                      Heap Fetches: 0
        SubPlan 2
          ->  Aggregate (actual time=0.010..0.011 rows=1 loops=51)
                ->  Sort (actual time=0.009..0.009 rows=10 loops=51)
                      Sort Key: l_2.person_id
                      Sort Method: quicksort  Memory: 25kB
                      ->  Bitmap Heap Scan on pay_transfer_lines l_2 (actual time=0.003..0.007 rows=10 loops=51)
                            Recheck Cond: (transfer_id = t.id)
                            Heap Blocks: exact=172
                            ->  Bitmap Index Scan on pay_transfer_lines_by_transfer (actual time=0.001..0.001 rows=10 loops=51)
                                  Index Cond: (transfer_id = t.id)
        SubPlan 3
          ->  Aggregate (actual time=0.005..0.005 rows=1 loops=51)
                ->  Bitmap Heap Scan on pay_transfer_lines l_3 (actual time=0.002..0.003 rows=10 loops=51)
                      Recheck Cond: (transfer_id = t.id)
                      Heap Blocks: exact=172
                      ->  Bitmap Index Scan on pay_transfer_lines_by_transfer (actual time=0.001..0.001 rows=10 loops=51)
                            Index Cond: (transfer_id = t.id)
Planning Time: 3.110 ms
Execution Time: 76.652 ms
```

The 800 ids are elided as `'{...800 company ids...}'`.

## Proof in the test suite (set-aside, since replaced)

The set-aside check and its test below were replaced by the stored rate in the next section; they are kept as the record of that step.


`packages/db/test/postgres-pay-lines-by-transfer.test.ts`, new test `WRONG_HOURLY_SET_ASIDE`, run on the suite's own database:
- Two lines at the current rate are rewritten so the check cannot set them aside: one as `1.25`, one as ` 1.250`, which is not well-formed. Neither may be listed.
- The list and lines statements the store sends each contain the set-aside check exactly once. They return the same rows as the same statements without it.
- Under a generic plan, every join filter that checks the rate pattern compares the rate text first.

Mutation harness `pay-lines-by-transfer-mutations.mjs`: a new mutant removes the set-aside check, and `WRONG_HOURLY_SET_ASIDE` kills it. 7 of 7 mutants are killed.

These existing suites and harnesses pass unchanged:
- `postgres-billing-finance-transfers` 5/5 and `billing-finance-transfers-mutations` 21/21. Its wrong-hourly mutants (inactive contract, another store, future start, ended term, time zone, monthly contract, currency, rate comparison, status filter, paging, lines, order) all still bind once and are killed.
- `postgres-finance-transfers-acceptance` 2/2 with its harness 12/12.
- `postgres-finance-bank-files-acceptance` 2/2.

This change is stacked on the Finance transfers page-first change, because both add tests to the same suite and harness.

## Stored rate (migration 0598)

After the set-aside, the list still read each line's rate text out of its calculation JSON (once per line, for all 72,000 lines) on every request. Migration `0598_pay_transfer_lines_recorded_hourly_rate.sql` stores that rate once per line in `pay_transfer_lines.recorded_hourly_rate`. It is a generated column (`numeric(12,3)`, `STORED`) computed by exactly the rule the list applied: the calculation's `candidateHourlyRate` when its `payModel` is `hourly` and the rate is a well-formed decimal (at most 9 digits, at most 3 decimals), otherwise NULL. No writer sets it, and every insert or update of a line recomputes it. The list now compares `l.recorded_hourly_rate` with the current contract rate, and the set-aside check is gone, because the stored rate already costs less than the text comparison did.

The rewrite takes an ACCESS EXCLUSIVE lock on `pay_transfer_lines` and has no concurrent form (the migrator runs each migration in its own transaction), so it applies before pay writers start, as at cutover. At legacy volume it takes well under a second.

Same setup as above: local PostgreSQL 17, X-5 seeder at scale 1, synthetic data only.

**Whole page over the real gateway** (X-5 tool, `--scale 1 --iterations 30`): `/finance/wrong-hourly` p50 went from 107.8 ms to 91.1 ms and p95 from 117.3 ms to 95.6 ms ("ok" both times). Both runs were on the same machine, one after the other: main e4f37f33 before, and this change after.

| Statement (mean of 30, same seeded database) | Before | After |
|---|---|---|
| the list, first page | 81.9 ms | 74.7 ms |
| the listed transfers' lines | 27.7 ms | 27.8 ms |

"Before" here is the store's own statement with the set-aside check and the JSON rule put back, run on the same database, so both columns see the same data and the same (slightly wider) table.

**Identical rows.** On that database, the list and lines statements the store sent (first page, page 2, status `complete`, status `draft`: 8 statements) returned the same rows as the same statements with the set-aside and the JSON rule.

**What is left.** The list's join filter is now two numeric comparisons. Most of the remaining list time is choosing the current contracts (DISTINCT ON over 24,000 contracts, about 25 ms) and probing the 72,000 lines into that hash on person and store (`l.store_id::text`). Neither reads JSON. An index on `pay_contracts` in DISTINCT ON order would be the next step, if the page ever needs it. It is not part of this change.

The list's join, after:

```
->  Hash Join (actual time=28.504..66.224 rows=720 loops=1)
      Hash Cond: ((l.person_id = cur.person_id) AND ((l.store_id)::text = cur.store_id))
      Join Filter: ((l.recorded_hourly_rate <> cur.rate) OR ((l.recorded_hourly_rate IS NOT NULL) AND (cur.currency_code <> l.currency_code)))
      Rows Removed by Join Filter: 71280
      ->  Seq Scan on pay_transfer_lines l (actual time=0.003..6.962 rows=72000 loops=1)
      ->  Hash (actual time=28.087..28.092 rows=24000 loops=1)
            ->  Subquery Scan on cur (actual time=18.051..23.732 rows=24000 loops=1)
```

### Proof in the test suite

`packages/db/test/postgres-pay-lines-by-transfer.test.ts`, test `WRONG_HOURLY_STORED_RATE` (it replaces `WRONG_HOURLY_SET_ASIDE`), run on the suite's own database:
- The column is a stored generated `numeric(12,3)`.
- Five lines at the usual rate are rewritten (past the draft-only guards, through `session_replication_role = replica`) to `1.25`, ` 1.250`, `1.2500`, `1.255` and a monthly pay model. They must store `1.250`, NULL, NULL, `1.255` and NULL. Every line's stored rate must equal the old rule computed in SQL.
- Wrong hourly does not list the `1.25` line, and does list the `1.255` line.
- The list and lines statements, and their generic plans under `EXPLAIN VERBOSE`, apply no JSON operator to `calculation`, and the plans read `recorded_hourly_rate`.

Mutation harness `pay-lines-by-transfer-mutations.mjs`: 10 of 10 mutants are killed. The new ones read the rate from the JSON again, store it with two decimals, store a rate for lines that are not hourly, or accept a rate that is not well-formed.

These pass unchanged on this change:
- `billing-finance-transfers-mutations` 21/21 (every wrong-hourly mutant still binds once and is killed), `billing-finance-contracts-mutations` 11/11, `billing-finance-settled-mutations` 9/9 and `finance-transfers-acceptance-mutations` 12/12.
- All 36 database and gateway suites that write or read `pay_transfer_lines`. Two of them (`postgres-pay-bank-results-acceptance`, `postgres-payroll-fixture-reset`) need a fresh database and the disposable-database setting, as on main.

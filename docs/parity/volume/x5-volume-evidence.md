# X-5 main pages at legacy volume: tool and synthetic run

Release row X-5 ("Main pages measured at legacy volume", lane platform) stays **open**. Its gate is a measurement on
staging, at legacy's real volume and on staging's own hardware. This document covers the tool built for that run and
one synthetic run of it on a local machine. It names the pages that run found slow, with their SQL.

## What the tool does

`tools/volume` has three parts. Run it with
`npm run build && DATABASE_URL=postgres://... node dist/tools/volume/src/run.js [--scale 1] [--iterations 30] [--out dir] [--after-seed SQL]`.

1. **Plan** (`plan.ts`). It says how many rows each table gets. The total is legacy's: the read-only refresh of
   20 Nov 2026 counted 865,915 rows in 123 tables, not counting 7 `_token` tables. That refresh reported only totals,
   so **the split across tables is an estimate, not a measurement**. Most rows go where legacy's largest tables are by
   construction: one row per worked session and one per pay line. Sessions take whatever the other tables leave, so the
   sum is always the total. When the refresh's per-table counts are read, change the numbers in `plan.ts` and run again.
2. **Seeder** (`seed.ts`). It writes the plan into a freshly migrated database that belongs to the run, using bulk
   `INSERT ... SELECT` over `generate_series`.
   - Row triggers are off while loading (`session_replication_role = replica`, which needs a superuser on that
     database). That skips the lifecycle and append-only guards. It also skips foreign key triggers, so afterwards the
     seeder checks every foreign key of every seeded table itself and refuses the data if any row points at nothing.
   - CHECK and UNIQUE constraints stay on throughout.
   - It then runs ANALYZE and checks that each table's row count equals the plan's.
   - It refuses a database that already has rows.
   - The data is synthetic only. Every name starts "Synthetic". There are no e-mail addresses, phone numbers, birth
     dates, civil ids, locations or bank details, and nothing is read from legacy or staging.
3. **Timing harness** (`measure.ts`). It starts the real gateway (`createGatewayServer` over
   `createRuntimeLoginFromEnv`, cookie sessions in `login_sessions`, every lane's real wiring and stores) on that
   database.
   - Each route gets 3 unmeasured reads, then 30 measured reads, one at a time. A sample runs from sending the request
     to having read the whole body.
   - A route stops early once it has 3 measured reads and they have taken 60 s in all.
   - Only 2xx answers are timed. Any other answer is counted as a failure with its status, and the report marks the
     route FAILED instead of giving it a time.
   - While a route is measured, pg's `Client.query` is wrapped in this process only. That times every SQL statement the
     gateway runs, so each page names its slowest statements.
   - The report gives each route's status, first heading, p50, p95, max, statements per request and page size, plus
     the row count of each table its stores read.
   - Pages with p95 at or over 1,000 ms are marked SLOW. Pages at or over 300 ms are marked watch.
   - `run.ts` creates the database, seeds it, measures and writes `report.json` and `report.md`. It drops the
     database whenever the run ends normally or fails. A run that is killed (Ctrl-C, SIGKILL, a lost container)
     cannot, and its `volume_x5_*` database is left behind: drop it by hand. `--help` says the same.
   - It refuses any `DATABASE_URL` host other than localhost, 127.0.0.1, ::1 (bracketed or not) or the CI service name
     `postgres`. The pg driver also connects to a `host` query parameter, so the guard also refuses a `host`
     parameter that is not a unix socket directory, any `hostaddr`, and an empty host (which falls back to PGHOST).
   - It refuses an iteration count that is not a whole number of at least 1, a warmup that is not a whole number of
     at least 0, and a scale the plan can't seed, all before it creates a database.
   - `--after-seed` runs extra SQL before measuring, for example a candidate index. A report from such a run says at
     its top that it is not the plain measurement.

Shape of the seeded data, from the ids, which are deterministic:
- StudentHub has 800 companies under it. Company 1 is the largest: it has a tenth of the 2,400 stores and so a tenth
  of the people, and 48 months of transfers, both native and legacy.
- 40,000 people. The first 24,000 each have an active hourly contract (1.250 KWD an hour) and a placement.
- Person 1 is the heaviest reader:
  - 1,200 sessions, one a day back from yesterday;
  - a native pay line in each of company 1's 48 transfers;
  - a legacy pay line in each of its 48 older months.
- The other sessions go round the contracted people, about a month apart. A person's newest two sessions are native,
  and the newest of those is pending. The older ones are imported history. One session in twenty is rejected, and
  60,000 decided sessions have a decision row.
- Each company's newest transfer is a draft, the one before it is payment sent, and the rest are complete. Every
  transfer except the draft has an invoice. One line in a hundred records 1.000 an hour, so it differs from today's
  contract.
- Recruit has 6,000 requests, with 30,000 pipeline cards and 30,000 invitations.

Rows seeded (865,915 in all): catalogue_items 1, organizations 801, organization_profiles 800, organization_stores 2,400,
principals 40,002, grants 4, person_profiles 40,000, legacy_account_links 40,000, candidate_profile_records 30,000,
pay_contracts 24,000, work_assignments 24,000, work_sessions 387,507, work_decisions 60,000, pay_transfers 7,200,
pay_transfer_lines 72,000, transfer_invoice 6,400, legacy_pay_history_transfers 4,800, legacy_pay_history_lines 60,000,
recruit_requests 6,000, recruit_pipeline_cards 30,000, recruit_invitations 30,000.

The runs below were made before the plan counted the 4 grants. They wrote 387,511 sessions and 865,919 rows in all.
Four sessions more or less does not change any timing.

At very small scales, each contracted person's newest session is pending and never decided. So the plan needs at
least `contracts + max(decisions, heavySessions)` sessions, and it refuses a smaller scale (0.00025 is refused).

Pay appears twice on purpose. The imported legacy pay history is what /pay shows from day one. The native transfers are
what the finance pages show once the new system has run as long as legacy did.

## The run

- Run on 20 Dec 2026 on one local container: PostgreSQL 17.12 (embedded build, default settings), Node v22.23.5, the
  gateway in the same process. Seeding took 24 s.
- Personas: StudentHub's operator (finance, staff and admin, subtree on root); the owner of company 1; person 1.
- `/recruit/staff/people` also appears with `?includeIncomplete=1`. By default it lists only complete profiles, and no
  synthetic profile is complete (they have no contact or civil-id details), so the default search returns nothing.

| Page | Path | Answer | Samples | p50 ms | p95 ms | max ms | SQL a request | Size | |
|---|---|---|---|---|---|---|---|---|---|
| workspace | `/workspace` | 200 "Your workspaces." | 30 | 326.5 | 340 | 346.7 | 12 | 702 KB | watch |
| people directory | `/workspace/people` | 200 "People." | 30 | 126.7 | 229.8 | 232.4 | 4 | 10 KB | ok |
| finance transfers | `/finance/transfers` | 200 "Transfers" | 30 | 1563.9 | 1868.7 | 1955.4 | 10.1 | 20 KB | SLOW |
| finance transfers, page 40 | `/finance/transfers?page=40` | 200 "Transfers" | 3 | 51392.5 | 58977.5 | 58977.5 | 11 | 24 KB | SLOW |
| finance transfer detail | `/finance/transfers/1f32ca20-b378-6616-9fd1-74dd92f79fd6` | 200 "Transfer" | 30 | 44.6 | 58.8 | 62.8 | 12 | 2 KB | ok |
| finance settled | `/finance/settled` | 200 "Settled" | 30 | 55.9 | 72.8 | 76.7 | 12 | 143 KB | ok |
| finance contracts | `/finance/contracts` | 200 "Contracts" | 30 | 108.2 | 126.5 | 138.6 | 10 | 25 KB | ok |
| finance wrong hourly | `/finance/wrong-hourly` | 200 "Transfers with wrong hourly" | 30 | 1082.4 | 1319.4 | 1379.5 | 12.1 | 111 KB | SLOW |
| finance bank files | `/finance/bank-files` | 200 "Bank files" | 30 | 10.7 | 13.9 | 16.5 | 10 | 1 KB | ok |
| work logs | `/work/logs` | 200 "Work logs" | 30 | 139 | 146.2 | 206.4 | 8 | 65 KB | ok |
| work placements, largest company | `/work/assignments?org=x5co-1` | 200 "Placements" | 30 | 39.1 | 79.1 | 106.7 | 11 | 250 KB | ok |
| recruit people search | `/recruit/staff/people` | 200 "Find people." | 30 | 3.7 | 4.8 | 7.5 | 4 | 1 KB | ok |
| recruit people search, incomplete profiles too | `/recruit/staff/people?includeIncomplete=1` | 200 "Find people." | 30 | 131 | 203.5 | 204.1 | 4 | 7 KB | ok |
| recruit requests | `/recruit/staff/requests` | 200 "All requests." | 30 | 2.5 | 3.7 | 4.7 | 3 | 16 KB | ok |
| company invoices, largest company | `/organization/invoices/x5co-1` | 200 "Invoices" | 30 | 6.1 | 9.2 | 10.4 | 13 | 13 KB | ok |
| company transfers, largest company | `/organization/x5co-1/transfers` | 200 "Transfers" | 30 | 619.4 | 880.4 | 1151.1 | 8.1 | 12 KB | watch |
| my pay, heaviest person | `/pay` | 200 "My pay" | 30 | 15 | 16.7 | 16.7 | 8 | 4 KB | ok |
| my work history, heaviest person | `/work/history` | 200 "History" | 30 | 4.2 | 6.3 | 6.9 | 5 | 3 KB | ok |
| my placement, heaviest person | `/work/assignment` | 200 "Placement" | 30 | 2.1 | 2.9 | 3 | 4 | 1 KB | ok |

Times are milliseconds. The page 40 row has 3 samples because its time budget ran out.

## Findings

### Slow: every transfer list computes its counts and totals with a full scan of the pay lines

`/finance/transfers` (p95 1.9 s; page 40 59 s), `/finance/wrong-hourly` (1.3 s) and `/organization/<id>/transfers`
(0.9 s, max 1.2 s) all spend nearly all their time in one statement. It is the shared list select `TRANSFER` with
`TRANSFERS` in `packages/db/src/billing/postgres-transfer-invoice-reads.ts`:

```sql
SELECT t.id AS "transferId", ...,
  (SELECT count(*)::int FROM pay_transfer_lines l WHERE l.transfer_id = t.id) AS "lineCount",
  (SELECT count(DISTINCT l.person_id)::int FROM pay_transfer_lines l WHERE l.transfer_id = t.id) AS "personCount",
  (SELECT COALESCE(sum(l.company_total), 0)::numeric(40,3)::text FROM pay_transfer_lines l WHERE l.transfer_id = t.id) AS "companyTotal",
  t.payment_received_on::text AS "paymentReceivedOn"
FROM pay_transfers t JOIN organizations o ON o.id = t.company_id LEFT JOIN organization_profiles p ON p.org_id = t.company_id
WHERE NOT t.deleted AND t.company_id = ANY($1::text[]) ... ORDER BY t.period_end DESC, t.period_start DESC, t.id DESC LIMIT $3 OFFSET $4
```

`pay_transfer_lines` has no index on `transfer_id`. Its only indexes are the primary key on `id`, and the foreign key
`(transfer_id, currency_code)` has no index behind it. So each of the three subqueries scans the whole table once per
listed transfer. `EXPLAIN (ANALYZE)` of page 1 shows `Seq Scan on pay_transfer_lines l ... Filter: (transfer_id = t.id)
Rows Removed by Filter: 71990` with `loops=101`, three times over.

With `OFFSET` the subqueries also run for every skipped row, because the projection is below the Limit. So page 40
computes them for about 4,000 transfers, which is about 59 s. On `/finance/wrong-hourly`, the `EXISTS` on wrong-hourly
lines has to run for every transfer before the sort.

Trial run with `--after-seed "CREATE INDEX x5_probe_lines_transfer ON pay_transfer_lines (transfer_id)"` on the same
plan. Only the pages that read lines by transfer are shown, the transfer detail among them. Every other page stayed within
run-to-run variation; for example, the people directory's p95 was 137 ms in one run and 230 ms in another. That run's full table is
part of the hand-over, not this repository.

| finance transfers | `/finance/transfers` | 200 "Transfers" | 30 | 21.1 | 25.2 | 26.4 | 10 | 20 KB | ok |
| finance transfers, page 40 | `/finance/transfers?page=40` | 200 "Transfers" | 30 | 105.6 | 109.2 | 110.3 | 10 | 24 KB | ok |
| finance transfer detail | `/finance/transfers/1f32ca20-b378-6616-9fd1-74dd92f79fd6` | 200 "Transfer" | 30 | 14.7 | 18.3 | 19.6 | 12 | 2 KB | ok |
| finance wrong hourly | `/finance/wrong-hourly` | 200 "Transfers with wrong hourly" | 30 | 494.2 | 558.3 | 600.5 | 12 | 111 KB | watch |
| company transfers, largest company | `/organization/x5co-1/transfers` | 200 "Transfers" | 30 | 6.5 | 7.5 | 7.6 | 8 | 12 KB | ok |

Migration `0597_pay_transfer_lines_by_transfer.sql` (a later change than the tool) adds that index as
`pay_transfer_lines_by_transfer`. `packages/db/test/postgres-pay-lines-by-transfer.test.ts` captures every statement the
transfer stores send that reads pay lines and checks, under a generic plan, that each reads them through that index with
the transfer as the index condition. The index is built without CONCURRENTLY, because the migrator runs each
migration in a transaction. The build holds a SHARE lock that blocks pay line writes, so 0597 applies before pay writers
start, as at cutover (the migration's header says so). Even with the index, page 40 is about five times page 1, because OFFSET still
computes every skipped row. Keyset paging would remove that, but it changes the page's links and JSON (`?page=`,
`page`, `more`) and their acceptance suite, so it is left out while page 40 stays near 0.1 s.

### After migration 0597

The same plain run (scale 1, 30 samples a route, nothing run after seeding) on the tree with migration 0597:

| Page | Path | Answer | Samples | p50 ms | p95 ms | max ms | SQL a request | Size | |
|---|---|---|---|---|---|---|---|---|---|
| workspace | `/workspace` | 200 "Your workspaces." | 30 | 327.8 | 351.1 | 354.5 | 12 | 702 KB | watch |
| people directory | `/workspace/people` | 200 "People." | 30 | 131.3 | 141.8 | 229.9 | 4 | 10 KB | ok |
| finance transfers | `/finance/transfers` | 200 "Transfers" | 30 | 22.6 | 26.5 | 28.8 | 10 | 20 KB | ok |
| finance transfers, page 40 | `/finance/transfers?page=40` | 200 "Transfers" | 30 | 107.7 | 117.6 | 118.1 | 10 | 24 KB | ok |
| finance transfer detail | `/finance/transfers/1f32ca20-b378-6616-9fd1-74dd92f79fd6` | 200 "Transfer" | 30 | 13.2 | 17.8 | 18.3 | 12 | 2 KB | ok |
| finance settled | `/finance/settled` | 200 "Settled" | 30 | 49.5 | 71.5 | 72.4 | 12 | 143 KB | ok |
| finance contracts | `/finance/contracts` | 200 "Contracts" | 30 | 111 | 118.7 | 131.3 | 10 | 25 KB | ok |
| finance wrong hourly | `/finance/wrong-hourly` | 200 "Transfers with wrong hourly" | 30 | 510.4 | 692.8 | 695.3 | 12 | 111 KB | watch |
| finance bank files | `/finance/bank-files` | 200 "Bank files" | 30 | 17 | 21.4 | 23.4 | 10 | 1 KB | ok |
| work logs | `/work/logs` | 200 "Work logs" | 30 | 151.6 | 220.4 | 221 | 8 | 65 KB | ok |
| work placements, largest company | `/work/assignments?org=x5co-1` | 200 "Placements" | 30 | 38.7 | 95.2 | 106.6 | 11 | 250 KB | ok |
| recruit people search | `/recruit/staff/people` | 200 "Find people." | 30 | 3.8 | 5.2 | 7 | 4 | 1 KB | ok |
| recruit people search, incomplete profiles too | `/recruit/staff/people?includeIncomplete=1` | 200 "Find people." | 30 | 127.3 | 164.2 | 183.7 | 4 | 7 KB | ok |
| recruit requests | `/recruit/staff/requests` | 200 "All requests." | 30 | 2.3 | 3 | 3.3 | 3 | 16 KB | ok |
| company invoices, largest company | `/organization/invoices/x5co-1` | 200 "Invoices" | 30 | 5.7 | 7.5 | 7.7 | 13 | 13 KB | ok |
| company transfers, largest company | `/organization/x5co-1/transfers` | 200 "Transfers" | 30 | 5.5 | 6.7 | 6.8 | 8 | 12 KB | ok |
| my pay, heaviest person | `/pay` | 200 "My pay" | 30 | 14.6 | 17.2 | 20.4 | 8 | 4 KB | ok |
| my work history, heaviest person | `/work/history` | 200 "History" | 30 | 4.9 | 6.9 | 7 | 5 | 3 KB | ok |
| my placement, heaviest person | `/work/assignment` | 200 "Placement" | 30 | 2.1 | 4.4 | 4.7 | 4 | 1 KB | ok |

The three slow pages are under 30 ms, 120 ms and 7 ms at p95. Wrong hourly was at 0.5 to 0.7 s (see the next section).
Every other page is within run-to-run variation of the first run.

### /finance/wrong-hourly: current contracts read in one pass

With the index, the list statement still looked up each line's current contract on its own (a lateral lookup on
`pay_contracts` by person and `lower(store_id)`), once per line of all 7,200 transfers: 71,352 index lookups, about
420 ms of the statement. The store now picks the current contract once for every person and store (`DISTINCT ON`,
the newest-starting contract, then the lowest id, the same choice as before) and joins it to the lines. The
statement's plan on this data takes about 185 ms.

The same plain run with this change (scale 1, 30 samples):

| Page | Path | Answer | Samples | p50 ms | p95 ms | max ms | SQL a request | Size | |
|---|---|---|---|---|---|---|---|---|---|
| finance wrong hourly | `/finance/wrong-hourly` | 200 "Transfers with wrong hourly" | 30 | 247.3 | 264.5 | 288.7 | 12 | 111 KB | ok |
| finance transfers | `/finance/transfers` | 200 "Transfers" | 30 | 19.6 | 21.9 | 22.3 | 10 | 20 KB | ok |
| finance transfers, page 40 | `/finance/transfers?page=40` | 200 "Transfers" | 30 | 101.5 | 125.4 | 140.8 | 10 | 24 KB | ok |
| company transfers, largest company | `/organization/x5co-1/transfers` | 200 "Transfers" | 30 | 4.6 | 5.2 | 5.2 | 8 | 12 KB | ok |

p95 went from 692.8 ms to 264.5 ms. The page still reads every line once to find the wrong ones, so it grows with the
number of lines, but no longer with a lookup per line. `WRONG_HOURLY_ONE_PASS` in
`packages/db/test/postgres-pay-lines-by-transfer.test.ts` runs the store's own wrong-hourly statements under a generic
plan and asserts every scan of `pay_contracts` and of the lines runs once (`loops=1`). Its mutant puts the per-line
lookup back.

### Watch: /workspace for StudentHub staff is a 702 KB page

p95 340 ms. Its three slowest statements together take about 7 ms a request. The rest is building the page: the operator's workspace lists every company under StudentHub, which is 800 here. The time is
rendering and page size, not the database.

Every other measured page has p95 under 300 ms at this volume.

## What this does not show

- **Staging.** The gate is a run on staging hardware at legacy's real volume. This was one local container with
  default PostgreSQL settings, the gateway in the same process, no TLS and no network. Absolute times will differ.
  Relative findings, such as the full scans above, do not depend on hardware.
- **The real split.** Per-table counts are estimated. A skewed real table can make another page slow. Rerun with the
  refresh's counts once they are read.
- **Load.** Requests were one at a time. Nothing was measured under concurrent users, with a cold cache, or during writes.
- **Other pages.** Only the 19 routes in the table were measured. Profile, documents, staff time, reports, exports and
  the PDF and Excel downloads were not.
- **Complete profiles.** The default people search returns nothing on this data (see above). The `includeIncomplete=1`
  route measures the scan over every person who is looking for work.

## Checks

- `packages/db/test/postgres-volume-measure.test.ts` (4 tests, about 2 s) seeds a hundredth of the plan in a database
  of its own (`isolatedImportDatabase`, prefix `volume_measure_`). It checks:
  - **VOLUME_SEED**: the exact plan counts and total, no orphaned foreign key, the synthetic-only values, the heavy
    person and the largest company, totals and draft counts, and that a second seed is refused and writes nothing.
  - **VOLUME_ORPHANS**: a broken foreign key is named.
  - **VOLUME_MEASURE**: every route answers 200 and no-store with its own heading; the samples, row counts and
    statement timing are reported; the timer is removed afterwards; the time budget stops a route; the report flags
    SLOW at the mark and says whether SQL was run after seeding.
  - **VOLUME_LOCAL_ONLY**: a non-local host is refused before connecting.
- `packages/db/test/volume-measure-mutations.mjs` makes 12 mutations of the built tool. Each one is killed by its
  named test's pinned assertion. It also has the usual hook-failure, hang and neighbour controls.

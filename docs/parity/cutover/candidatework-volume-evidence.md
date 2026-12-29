# M-5 candidate hours at legacy volume: `m4 candidatework` end to end

Suite: `packages/db/test/postgres-import-m5-candidatework-volume.test.ts` (3 tests: the run, the analyzed-empty bound
and the lock; prefix `m5cv_<run>_`, env `M5_CANDIDATE_VOLUME_RUN_ID` / `M5_CANDIDATE_VOLUME_LEDGER`). Synthetic data
only; no legacy copy is read. Asked for by the importer lane. The suite and this evidence are the invoices lane's; the one
store change it carries is the importer's own fix for finding 1 (#1304: `SET LOCAL plan_cache_mode = force_custom_plan`
at the start of each batch in `packages/db/src/postgres-work-import.ts`).

## Fixture

A seeded generator (mulberry32) builds rows shaped like legacy's `candidate`, `candidate_working_hour`,
`candidate_work_log_feedback` and `candidate_working_date`:

- 3,000 linked candidates with hours over two years (2024-12 to 2026-11), 2 to 8 stretches each, one store per stretch;
  one candidate works every day with two sessions (1,458 sessions); 100 candidates never linked; 30 linked with a current
  store and no hours; 20,000 linked people with no legacy rows at all (so the link reads are a small share of the table).
- 300 mapped stores over 60 companies, 10 stores M-4 never mapped (3% of stretches).
- 151,396 hour rows, 71,594 feedback rows and 136,873 day rows; the run writes 14,531 placements, 139,100 sessions and
  65,618 decisions.
- Edge rows, each on a linked person's day at a mapped store and never on a stretch's first day, so each row has one
  reason: two sessions of one person over the same time (the store refuses the later), an open session, hours at a
  second store the same day, an id two rows share, a `total_time` that differs from start to end (2% of all rows),
  pending feedback, feedback on a session or a day the run did not accept, a current store that is not where the hours
  end (10%), a deleted current row (10%), and day totals that drift (0.3% of days).

The generator keeps its own book of what the run must do with each row (`Expected`), as it makes the row for a reason.
It never runs the planner, so the book is an independent account of the plan.

Autovacuum is off on the three work tables in these databases, so no autoanalyze lands mid-run and replans the store's
statements. Every run plans the way a run that outpaces autovacuum would, and the same way each time.

## What it asserts

`M5_CANDIDATE_VOLUME_RUN`, through `main(["candidatework"])` with the real Postgres target, into work tables that were
never analyzed:

- The receipt equals the book. For candidates: looked up, linked, placed, unplaced, and unplaced but unlinked. For
  stores: looked up and mapped. For each table: legacy refs, inserted, refused by code (`overlap`), reported by code
  (`no_person`, `no_store`, `open_session`, `two_stores_one_day`, `duplicate_ref`, `total_time_mismatch`,
  `pending_feedback`, `session_not_accepted`, `day_not_accepted`), covered, verified and skipped. Nothing is missing,
  extra or held.
- Legacy's day totals drift only on the days the fixture made drift (`total_time`). Legacy's hour totals
  (`compareLegacyHours`) leave nothing unexplained, unreadable or unusable. The run completes (exit 0, `ok`), and is not
  clean because legacy has rows the work store cannot hold, each named.
- The work tables hold exactly the written rows.
- Every statement sent to the target is accounted for. Per row:
  - 2 savepoints and 2 releases (the row's, and guarded's around the write);
  - the FOR SHARE link recheck;
  - 3 placement reads, 3 session reads and 3 or 4 decision reads (the day check);
  - the insert;
  - for the refused overlap, 2 rollbacks.

  Per batch: BEGIN, its plan mode (custom plans), COMMIT, the ref locks and the writer fence; one principal lock per person per placement batch; one
  relink per decision batch. What is left is one fixed set of statement texts, with the same counts at 30 candidates as
  at volume. The legacy copy is read the same number of times at both sizes.
- The plan reads every link in one statement (`CANDIDATE_LINK_SQL`). One id is read through
  `legacy_account_links_legacy_candidate_id_key`. The per-row recheck reads the one link through a unique index (the planner takes `legacy_account_links_legacy_candidate_id_key`; the primary key would do as well), never a scan.
- No work table is rescanned per row. Sequential-scan rows read stay under 20 per row written, from pg_stat_user_tables
  once the run's backends have exited, with track_counts on. The positive control is the index scans of
  `work_assignments`, at least one per placement and per session.
- A replay finds every row unchanged and leaves the work tables unchanged, row for row: its only writes are the
  overlapping sessions the first run refused, tried again and rolled back alone, and each decision batch's relink, which
  changes no row.
- A rerun after legacy changed 25 written hour rows holds exactly those 25 as conflicts, and holds every decision on
  them or on their day. It writes nothing and does not complete.

`M5_CANDIDATE_VOLUME_LOCKS`, at 400 candidates (several 500-row batches): a staff unlink of a person (DELETE of the
link, 300 ms lock timeout, rolled back) waits from right after that person's FOR SHARE recheck to that batch's COMMIT,
and goes through right after the COMMIT. The hold is per batch (at most 500 rows), not per run. The same book is checked
at this size.

Wall time and heap growth are diagnostics, never asserted.

## Findings (sent to the importer)

### 1. Quadratic trigger checks when the work tables were analyzed while empty

An operator who runs `ANALYZE` after loading M-4, as the pay history suite does, leaves `work_assignments` and
`work_sessions` with statistics that say they are empty. The writer session then caches a generic plan for each
PL/pgSQL check in the triggers of migrations 0500 and 0501. Under `force_generic_plan` on those tables, each of them is
a Seq Scan:

- `enforce_work_assignment`: the overlap EXISTS over the person's assignments;
- `enforce_work_session`: the assignment row FOR SHARE, the overlap EXISTS over the person's sessions, and
  `work_session_in_force`;
- the FK check from `work_sessions` to `work_assignments`.

Each insert then scans every row written so far:

| run (analyzed empty, autovacuum off) | placements | sessions at stop | seq rows read, assignments | seq rows read, sessions |
|---|---|---|---|---|
| store as on main | 14,531 | 52,261 of 139,100 (stopped) | 105,575,716 | 1,372,307,463, and rising with the square |
| store with `SET LOCAL plan_cache_mode = force_custom_plan` first in each batch (local patch of dist only) | 14,531 | all | 28,097 | 292,696 |
| never analyzed, store as on main | 14,531 | all | 14,531 | 278,200 |

Projected over the full run, the sessions alone would read about 10 billion rows. With autovacuum on, an autoanalyze
replans after about a minute, so the cost depends on timing. FIXED by the importer in #1304 (b0ccc544), the same fix as for pay history (b1055b7e):
`SET LOCAL plan_cache_mode = force_custom_plan` at the start of `PostgresWorkImportStore.#batch`'s transaction
(packages/db/src/postgres-work-import.ts); the suite's statement book counts it once per batch ("batch plan mode").
The bound is pinned (`M5_CANDIDATE_VOLUME_ANALYZED_EMPTY`, a third of the volume, work tables analyzed while empty).
Before the fix it failed, at 11,674,866 rows read by sequential scans for 4,830 placements, after 7 min 45 s. With the
fix it passes, reading 18,396 rows (placements) and 108,316 rows (46,910 sessions) on the local dist patch that preceded it.

### 2. Each batch overflows the writer's subtransaction cache

Each row runs in two nested savepoints (`work_import_row`, then guarded's `work_write`), and both get a transaction id:
the FOR SHARE recheck locks a row, and the write inserts one. A backend caches 64 subtransaction ids. At each batch's
COMMIT, `pg_stat_get_backend_subxact` reads `{"count":64,"overflowed":true}` for the writer, from about the 32nd row
on. While a backend is overflowed, every other session's visibility checks go through `pg_subtrans`. That costs nothing
when the cutover run has the database to itself. It matters if live traffic shares the database during the run. The
options are the importer's: smaller batches (30 rows or fewer), or no per-row savepoint on the common path.

## Run

```
# Prerequisite: DATABASE_URL names a local, disposable PostgreSQL 17 the suite may create and drop databases on.
npm run build
node --test dist/packages/db/test/postgres-import-m5-candidatework-volume.test.js
```

Locally the volume test takes about 8.5 min: the first run is about 300 s, with 1,977,786 statements to the target, 13
of them fixed. The lock test takes about 40 s.

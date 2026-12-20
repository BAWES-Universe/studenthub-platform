# recruit and staffwork: deltas and deletions between runs (M-7, synthetic characterization)

This is synthetic evidence of what the operator CLI does **today** when legacy changes between two runs of `m4 recruit` or `m4 staffwork`. The changes covered are a row added, a row changed, a row hard-deleted and a row soft-deleted. It is a characterization of the current CLI: **not a change to it, not a rehearsal on staging and not release verification**. No legacy copy is read. The same check for `candidatework` and `payhistory` is in [delta-deletion-evidence.md](delta-deletion-evidence.md).

## What runs

1. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
2. **Named reviewer:** GPT Dot (#393).
3. **Real code paths:** each run is `main` from `tools/legacy-import/src/m4-cli.ts` (`recruit` or `staffwork`) with injected deps.
   - A synthetic legacy reader answers only the CLI's own statements. The recruit evaluation count answers 0.
   - The target is `postgresTarget(db.own(url), ...)`, and the writes go through the real recruit import store and work import store.
   - The test changes no CLI code, no store and no migration.
4. **Database scope:** each journey runs in a database of its own.
   - The database comes from `helpers/isolated-import-database`, with prefix `rdlt_<run>_`, where `<run>` is `RDELTA_RUN` or `local`.
   - It is created on the `DATABASE_URL` server, migrated, and proven to hold no person, request or staff session before any write.
   - The CLI connects only through `own(url)`, and the drop is registered the moment the database exists.
   - Writes land in that database only. This is no claim about the rest of the server.
   - The run's temporary directory is named `rdlt-<run>-`.
5. **Shape of every journey:**
   - The first run is complete (exit 0, `ok`).
   - Legacy then changes, and the second run is checked. The checks cover the exit code, status, `complete` and `clean`; every count per slice or table; the refs the private report names; the stories balance (recruit) or the staff resolution (staffwork); and the unresolved staff by reason.
   - Every public table (`pg_tables`, schema `public`) is compared row for row as text (`row::text`) between the first and second runs. No stored row may be removed or changed. Only a new-row journey may add rows, and only one row per new legacy row in the tables named.
   - A third run on the same legacy rows exits the same way and publishes the same counts, with the second run's inserts counted as unchanged. It changes no row in any table.
   - No receipt carries a legacy ref, person, organization, address, text or legacy date. The operator organization is the run's own binding, which a receipt names.

## Fixtures

- **recruit:** the shapes of `postgres-import-recruit-cli-dry-run`, with fixed legacy uuids so that refs can be pinned.
  - Company 7, area 77, people 41 to 43, and a recruiter that legacy staff 9 resolves to. Legacy staff 10 has no address.
  - Two requests (`rq-0001`, `rq-0002`), each with children in every slice: suggestions, stories, invitations, applications, interviews, jobs (`jb-0001`, `jb-0002`), job interests (`ji-0001`, `ji-0002`), and checklist ticks (`nt-0001`, `nt-0002`) on two steps.
  - One full-timer.
- **staffwork:** the shapes of `postgres-import-m5-staff-dry-run`.
  - Legacy staff 1 (staff) and 2 (admin), both resolving.
  - One closed session each (S1, S2), one question (Q1), one answer by staff 1 (A1), and both people's hours per day.

## What the second run does today

| Journey | Legacy change | Second run |
| --- | --- | --- |
| `RDELTA_RC_NEW` | new request `rq-0003` with one suggestion | exit 0 `ok`, complete and clean. Requests 1 inserted and 2 unchanged, suggestions 1 inserted and 3 unchanged. Only `recruit_requests` and `recruit_pipeline_cards` change, by one added row each; none is removed or changed. |
| `RDELTA_RC_CHANGED_REQUEST` | `rq-0002`'s compensation | exit 3 `incomplete`. The request is a conflict (`changed`, receipt and live both differ from the plan). Each of its children is held by its planner: `no_request` for suggestions, invitations, applications and jobs; `unresolved_card` for stories; `no_application` for interviews; `no_job` for interests; `unresolved_request` for ticks. The report names `rq-0002` and each held child. No row changes. |
| `RDELTA_RC_CHANGED_INTEREST` | `ji-0002`'s status | exit 3 `incomplete`. Interests 1 unchanged, 1 conflict (`changed`). The report names `ji-0002`. No row changes. |
| `RDELTA_RC_DELETED_REQUEST` | `rq-0002` hard-deleted with everything under it | exit 3 `incomplete`. Each slice that had a row of it counts **extra 1** and names it: the request, suggestion, story, invitation, application, interview, job, interest and tick. No row changes or is deleted. |
| `RDELTA_RC_DELETED_REQUEST_ONLY` | `rq-0002` hard-deleted, its children left in legacy | exit 3 `incomplete`. The request is **extra 1** (named). Its children are held as in the changed-request journey. No row changes or is deleted. |
| `RDELTA_RC_DELETED_TICK` | tick `nt-0002` hard-deleted | exit 3 `incomplete`. Ticks 1 unchanged, **extra 1** (named). No row changes or is deleted. |
| `RDELTA_RC_DELETED_INTEREST` | interest `ji-0002` hard-deleted | exit 3 `incomplete`. Interests 1 unchanged, **extra 1** (named). No row changes or is deleted. |
| `RDELTA_RC_SOFT_DELETED_JOB` | `jb-0002`'s `deleted_at` set | exit 3 `incomplete`. The job is held with issue `deleted`, and its interest is held as `no_job`. Both are named. The stored job and interest stay as they were. No row changes. |
| `RDELTA_SW_NEW` | new session S4 (staff 1) and answer A3 (staff 2) | exit 0 `ok`, complete and clean. Sessions 1 inserted and 2 unchanged, answers 1 inserted and 1 unchanged. Only `work_staff_sessions` and `work_standup_answers` change, by one added row each. |
| `RDELTA_SW_CHANGED_SESSION` | S1's total minutes, on a closed session | exit 3 `incomplete`. Sessions 1 unchanged, 1 conflict, 1 held. S1 is named as the conflict and as held. No row changes. |
| `RDELTA_SW_CHANGED_HOURS` | staff 2's hours per day | exit 3 `incomplete`. Hours 1 unchanged, 1 conflict, 1 held (`staff:2`). No row changes. |
| `RDELTA_SW_DELETED_SESSION` | S2 hard-deleted | exit 3 `incomplete`. Sessions 1 legacy, 2 still imported, **extra 1** (S2 named). No row changes or is deleted. |
| `RDELTA_SW_DELETED_ANSWER` | A1 hard-deleted | exit 3 `incomplete`. Answers 0 legacy, 1 imported, **extra 1** (A1 named). No row changes or is deleted. |
| `RDELTA_SW_SOFT_DELETED_STAFF` | staff 2 `deleted = 1` | exit 3 `incomplete`. Staff 2 is unresolved as `deleted` (named in the report). Their session and hours are held as `no_staff` (named). The stored rows stay as they were. No row changes. |

In every case, a later run never deletes or changes a stored row.
- A row that legacy hard-deleted is counted as `extra` in the receipt and named in the private report.
- A row that legacy changed is a conflict and is held.
- A soft-deleted job, or a soft-deleted member of staff, holds its rows by reason.
- The run exits 3 whenever anything is unexplained.

A hard-deleted recruit row is reported, so the gap the importer fixed for `m4 write` (#1157) does not occur in these modes. No case found a deleted row reported nowhere, or a stored row that a re-run could touch. There is **no product finding** for the importer.

Two things to note for the final sync, as observed, not decided here:
- A request that legacy hard-deletes while its children stay holds every child by its planner. The request itself is the only `extra`.
- A member of staff that legacy soft-deletes after the first run no longer resolves. Their stored sessions and hours stay, held as `no_staff`, so the run stays incomplete until someone decides what happens to them.

## Mutation script

`packages/db/test/import-delta-deletion-recruit-mutations.mjs` runs each child `node --test` in a process group of its own, killed with SIGKILL and reaped at its timeout.
- Each run gets a fresh `RDELTA_RUN` token.
- In finally, the sweep:
  - ends every backend on a database named `rdlt_<token>_...`, or still creating one;
  - drops each such database `WITH (FORCE)`;
  - removes the run's `rdlt-<token>-` directories;
  - checks that nothing is left.
- The prefix is compared with `starts_with`, never `LIKE`.

It uses the strict classifier. A kill means exit 1 and exactly one failing test, the named one. Its TAP record must say `testCodeFailure` and `ERR_ASSERTION`, and carry the pinned message.

Before any mutant, each journey passes alone unmutated (exit 0, `# pass 1`, nothing left to sweep), and then the whole suite passes (`# pass 14`). The controls:
- a suite whose `before()` fails is a hook failure, never a kill;
- a journey that hangs once its database and directory exist is killed with SIGKILL at 30 s, reaped, and swept. While it runs, the script records that it saw both the run's database and an `rdlt-<token>-` directory, and the control fails unless both were seen, so the sweep is shown removing real leftovers;
- the sweep spares databases a `LIKE` pattern would take, and an idle session on one of them: another run's database, `rdltx<token>_...` and `rdlt_<token>x_...`;
- two interruption controls (plus a third, below) run a copy of the script under a scope of its own. One is sent SIGTERM right after it writes a mutant; the other gets SIGINT while a mutant's child holds its database. Each copy must print that it stopped cleanly and exit 143 or 130. Afterwards every mutated module and the suite hold their original bytes, and no database or temporary directory is left under the scope.

On SIGINT or SIGTERM the script stops starting work, restores the module it has mutated, kills and reaps every child's process group, and sweeps every run it started. It exits 130 or 143 when all of that worked, and 1 when anything was left behind.

A copy of the script (which the interruption controls run) is accounted for as well. Before the copy starts, the script notes the bytes of every module the copy could mutate and the copy's scope. The copy announces each suite child's process group on its stdout. On a signal, the script:
- kills and reaps the copy's group, so it starts nothing more;
- kills and reaps every group the copy announced, plus any process still running under the copy's scope (found by its `RDELTA_RUN` in `/proc`);
- puts back any module whose bytes differ from the noted ones;
- sweeps every database and temporary directory under the copy's scope.

A third interruption control checks this end to end. It runs a copy (A), which runs a copy of its own (B) under a second scope. A sends itself SIGTERM once B has written its first mutant and B's suite child has a database. A must exit 143 after printing that it reaped B's group and one suite group and restored the module B armed. Afterwards:
- every module holds its original bytes;
- B's group is gone;
- no process runs under either scope;
- no database or temporary directory is left under either scope.

A local run killed 9 of 9 mutants, and the restored suite passed 14 of 14. Each mutant is applied in the build only:

| Mutant | Module | Killed by |
| --- | --- | --- |
| a stored request legacy deleted is not extra | recruit import store | `RDELTA_RC_DELETED_REQUEST_ONLY` (counts) |
| a stored tick legacy deleted is not read back | recruit import store | `RDELTA_RC_DELETED_TICK` (exit) |
| a stored interest legacy deleted is not read back | recruit import store | `RDELTA_RC_DELETED_INTEREST` (exit) |
| the private report names no extra ref | recruit chain | `RDELTA_RC_DELETED_REQUEST` (refs) |
| a job legacy soft-deleted is imported as live | jobs planner | `RDELTA_RC_SOFT_DELETED_JOB` (exit) |
| recruit exits 0 when incomplete | CLI | `RDELTA_RC_CHANGED_REQUEST` (exit) |
| a stored staff session legacy deleted is not extra | work import store | `RDELTA_SW_DELETED_SESSION` (exit) |
| a staff member legacy soft-deleted still resolves | staff resolution | `RDELTA_SW_SOFT_DELETED_STAFF` (exit) |
| staffwork exits 0 when incomplete | CLI | `RDELTA_SW_DELETED_ANSWER` (exit) |

Not mutated:
- **The two new-row journeys.** A mutant that stops inserts also breaks the first run, so it would never fail the targeted assertion.
- **Overwriting a changed row.** Not tried here. The changed-row journeys pin that nothing is overwritten through the row-for-row check, but no mutant makes a store overwrite. For the work tables, the earlier suite found that a trigger refuses that write a layer below the store (see [delta-deletion-evidence.md](delta-deletion-evidence.md)).

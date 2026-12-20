# X-4 backup restore drill: tool and synthetic evidence

Release row **X-4, "Backup restore proven, timed, with row counts"**. This page is evidence for the drill tool on synthetic data only. **X-4 `done` stays OPEN.** The gate is a staging drill run with this tool against a real StudentHub database, with its report and timings recorded under [the restore runbook](../../runbooks/restore.md). Nothing here was run against staging or production.

## What the tool does

`packages/db/src/restore-drill.ts` (`runRestoreDrill`) and its CLI `dist/packages/db/src/restore-drill-cli.js`:

1. Refuse the target before anything runs. The scratch name must be a plain lower-case name ending in `_restore_check`, must differ from the source database, and must not exist yet. A source server that can't be reached is a named error.
2. Require `pg_dump` at or above the server's major version.
3. Prove, through the tools' own connection, that the dump tool sees the very source database the drill checked. `psql` is run the way the dump runs (same tool prefix, user, database and transport) and must report the same database name and oid and the same server start time as the drill's own connection. A source that is not on the server is a named error. Any difference refuses the drill before the dump.
4. Dump the source with `pg_dump --format=custom --no-owner --no-privileges` to a temporary file, timed. If the archive file can't be written (`ENOSPC`, `EFBIG`, ...), `pg_dump` is killed, its streams are closed and the drill fails with `pg_dump failed: writing the archive failed (<code>)`. A clean exit of the tool after a write error never counts as success (CodeRabbit 4993054690 on #1146).
5. Create the scratch database (`TEMPLATE template0`) and put a fresh random marker on it (`COMMENT ON DATABASE`). Prove the same way that the restore tool sees exactly this database: same name, oid and server start time, and the same marker. Any difference refuses the drill before the restore, and the scratch database is dropped.
6. Restore the archive with `pg_restore --exit-on-error --no-owner --no-privileges`, timed.
7. Compare the copy:
   - with the existing restore check (`packages/db/src/restore-check.ts`; its only change is an optional `applicationName` for its pools): per-table row counts for every public table, the migration ledger, foreign keys, sequences and audit triggers;
   - with a row-by-row checksum of a few key tables on both sides (default `schema_migrations`, `organizations`, `principals`, `grants`, `authorization_mutation_audit`; `--key-tables` changes the list). The checksum is a multiset hash: the sums of the two 64-bit halves of each row's md5, so no single value holds the whole table (CodeRabbit 4993390943). A changed, missing or duplicated row changes it. A key table missing on either side fails.
8. Report `verified` only when the restore check passes and every key-table checksum is present and matches. Any difference fails verification.
9. Drop the scratch database (unless `--keep`) and remove the temporary archive. Before the drop it waits up to 2 s for sessions on the scratch database to leave (a closed pool's sessions can still be leaving); `WITH (FORCE)` ends the rest. Every pool the drill and the reused restore check open has an error listener, so a session the server ends is dropped by its pool instead of raising an uncaught error. Each run has an opaque run id (16 random hex characters, reported as `runId`) and its own application name, `studenthub_restore_drill_<run id>` (reported as `applicationName`), on its pools, on the reused restore check's pools, and on the client tools (`PGAPPNAME` in local mode; in exec mode inside `--dbname` as `dbname=<db> application_name=<run name>`, because a container exec does not forward the caller's environment, and with no password). An `application_name` in the source URL is removed first, because pg lets it override the pool's name. All of this keeps the name so one run's sessions, including an interrupted exec-mode dump, can be found and ended without touching another run's (CodeRabbit 4993054694, 4993390916, 4993390918, 4993390921). Cleanup always runs, after a pass or a failure, and is reported apart from the verdict as `cleanup: { scratch: dropped|kept|not_created|drop_failed, archive: removed|remove_failed }`; a drill error carries the same `cleanup`, `applicationName` and `runId`. A drill that fails before its comparison finishes always drops the scratch database it created, even with `--keep`.
10. Report `ok` only when verification passed and cleanup succeeded. The CLI prints the verification verdict and the cleanup state on separate lines and exits 1 if either fails.
11. Before any database work, the run reports its start (`onStart`; the CLI prints it on stderr): run id, application name, scratch name and the exact archive path. The archive folder is `restore-drill-<run id>-…` in the temp directory of the host running the drill, also in exec mode. The scratch marker (step 5) starts with `studenthub restore drill run <run id> `.
12. `reconcileRestoreDrill` (CLI `--reconcile <run id> --scratch <name>`) cleans up after an interrupted run, using only that run's evidence. It ends sessions with exactly the run's application name, and counts only terminations it sees complete (`sessions: { ended, left }`). It drops the scratch database only if its comment starts with the run's marker; otherwise the result is `not_owned` and the database is left alone. The check and the drop run on one session under an advisory lock on the scratch name (`pg_try_advisory_lock(SCRATCH_LOCK_CLASS, hashtext(name))` on the server's `postgres` database), which the drill also takes for its create-and-mark step, so two reconciles, or a reconcile and a new drill, can't interleave on one name (`locked` if another holds it). A manual drop and recreate under the same name, outside the tool, is not covered. Right before the drop it reads the oid and marker again (`changed` if either moved), and the drop is plain, never `WITH (FORCE)`, so another session blocks it (`drop_blocked`) instead of being ended. It removes only archive folders named for the run id. The server step and the host step fail apart: if the server can't be reached, the archive folders are still handled, and the report carries both outcomes and the named `errors`. The `_restore_check` suffix is never taken as ownership: the drill refuses a name that already exists, so a refused run has no claim to it (GPT review 6430493647).

Two ways to run the client tools:
- **local**: `pg_dump`/`pg_restore` from PATH or `--bin <dir>`. The connection reaches them only through `PG*` environment variables.
- **exec**: `--exec "<container command prefix>" --exec-user <db user>`. The tools run inside the database's own container over its local socket, as the runbook already does (`docker compose … exec -T platform-postgres`). No password is passed. Because that container is chosen apart from the source URL, steps 3 and 5 are what tie the tools to the database the drill checked (GPT review 6429726479 on #1146).

Both modes need `psql` beside `pg_dump` and `pg_restore` (the postgres images and client packages ship all three).

The source URL comes only from `RESTORE_DRILL_SOURCE_URL`, never from a flag.

## What it prints

The JSON report (or the `--text` one-line summary) holds names, counts and timings only: start and end times, dump and restore seconds, archive bytes, client and server major versions, the restore check's per-table names and counts, and for each key table its name, row count and whether it matched. It never holds a connection string, a password, a checksum value or a row value. Tool error text is scrubbed of the password and of any `postgres://` URL and cut to three lines before it is reported.

Example summary from a local run on a freshly migrated synthetic database (PostgreSQL 16 client and server):

```
restore drill PASS (studenthub_restore_drill_<run id>): dump …s (… bytes, pg_dump 16 on server 16), restore …s, check PASS (… tables, 0 count differences), key-table checksums match (5); cleanup: scratch dropped, archive removed
```

## Synthetic evidence

Suite: `packages/db/test/postgres-restore-drill.test.ts`.
- **Database scope.** The suite runs in a database of its own (`isolatedImportDatabase`, prefix `restore_drill_`): every migration plus a root organization, three companies, three people, their org-owner grants and the audit rows those writes create. Scratch copies are named `x4drill_<label>_<pid>_<random>_restore_check` and dropped by the drill and again in the suite's `after`. Its writes land in its own database and those scratch copies; this is no claim about the rest of the server.

| Journey | What it shows |
| --- | --- |
| `X4_DRILL_PASS` | An untouched copy passes, verified, with cleanup `{ scratch: dropped, archive: removed }` and a per-run id and application name. The start record names this run, and its exact archive path lies in a folder named for the run id, which is gone afterwards. Every table's count and all five key-table checksums match, both steps are timed, the archive has bytes, the client is at or above the server major, the scratch database is gone, and neither the report nor the summary carries the password or a connection URL. |
| `X4_DRILL_DROPPED_TABLE` | Dropping `login_sessions` from the copy fails the drill, and that table is the only difference, at `-1` (absent). |
| `X4_DRILL_DELETED_ROW` | Deleting one grant from the copy fails the drill on `grants` only: count 3 against 2, and the grants checksum differs. |
| `X4_DRILL_CHANGED_ROW` | Changing one organization's name keeps every count equal, so the restore check alone passes, but the organizations checksum differs and the drill fails. The summary names the table and the report carries no row value. |
| `X4_DRILL_KEY_TABLE_MISSING` | A key table the source doesn't have is reported as not present and fails the drill. |
| `X4_DRILL_TOOL_MISMATCH` | The tools run in exec mode through a stand-in that swaps one `--dbname` for an empty decoy database on the same server (as a wrongly named container would). With no swap, a drill through the stand-in passes. Every `--dbname` the stand-in received was `dbname=<db> application_name=<the run's name>`; the stand-in drops `PGAPPNAME`, as a container exec would. A swapped scratch database is refused before the restore, and the scratch database the drill made is dropped. A swapped source is refused before the dump and creates no scratch database. The decoy stays empty, and no database is left behind. |
| `X4_DRILL_SESSION_TERMINATED` | After the restore, every session the drill holds open is terminated by the server, found by this run's own application name. The drill still finishes, reports a pass and drops its scratch database. A session named like another drill's run (`studenthub_restore_drill_0000000000000000`) stays connected throughout. Checked by hand: with the drill's pool error listener removed, this journey fails with an uncaught `terminating connection due to administrator command`, the same failure CI hit on `X4_DRILL_DELETED_ROW` (job 156169183870). No mutant counts it, because the harness only counts AssertionError deaths. |
| `X4_DRILL_ARCHIVE_WRITE_FAILS` | The archive is written to `/dev/full`. The drill fails within 30 s (raced) with exactly `pg_dump failed: writing the archive failed (ENOSPC)`, reports cleanup `{ scratch: not_created, archive: removed }`, and leaves no scratch database and no session with its application name. The exact archive path was recorded before the work. |
| `X4_DRILL_RECONCILE` | A run that kept its scratch database stands in for an interrupted run. A database marked by this run but used by another session is `drop_blocked`, still exists and the other session keeps working; once it leaves, the drop goes through. With the server unreachable, the run's folder is still removed and the report says `unchecked` for the server side with one named error and no secret. Reconciling its id drops that marked database, removes only its own archive folder (another run's folder stays) and ends only its own session (another run's session stays up). A database another run marked, and one whose comment holds this run's marker text but not at the start, are `not_owned` and still exist. A database that existed before a run is refused by the drill; reconciling the refused run's id reports `not_owned` and no folder, and the database stays. A malformed run id is refused. |
| `X4_DRILL_RUN_NAMED` | The source URL carries `?application_name=x4_foreign_name`. Sampling `pg_stat_activity` through the run, no session takes that name, the run's sessions are seen on the scratch database, and every session there carries the run's name (so the reused restore check does too). |
| `X4_DRILL_CLI_OPTIONS` | The CLI checks every option before any database work, and exits 1 with a named error, prints no report and starts no run, for: `--reconcile`, `--scratch`, `--exec`, `--exec-user`, `--bin` and `--key-tables` given with no value or with another option in its place (including a trailing `--exec-user` in local mode); `--exec-user` without `--exec` and the reverse; `--bin` with `--exec`; an empty `--key-tables`; an unknown option, a stray argument and a repeated option; and, with `--reconcile`, any drill option (`--bin`, `--exec-user`, `--key-tables`, `--keep`) (CodeRabbit 4993390914, 4993470406). |
| `X4_DRILL_CONNECTION_EDGES` | For a source URL whose host is `x4-not-a-host.invalid` with `?host=<real host>`, the local-mode tool environment (`connectionEnv`) gets the real host as `PGHOST`. This is checked directly, so the override is pinned in every client mode; in exec mode the tools never read `PGHOST` (CodeRabbit 4994499689). A drill on that URL passes end to end: the pools reach the server, and in local mode the tools do too. A source whose comment ends in spaces passes the identity checks (both sides compare an md5 of the identity, and only psql's record terminator is removed). A source named `x4drill o'q <pid>` works in exec mode, with `--dbname 'x4drill o\'q …'` quoted and escaped. A `pg_restore` that exits at once without reading its input fails the drill as `pg_restore failed: exit 3` within 30 s, the scratch database it created is dropped, the archive removed, and no file descriptor of the process points into the archive folder. |
| `X4_DRILL_SESSION_RESET` | The server ends the checked-out create-and-mark session right after the marker is set, and reconcile's locked session right after it takes the lock. Each checked-out client has its own error listener until release (a pool's listener does not cover a checked-out client) and is destroyed on release after an error. The drill still passes and drops its scratch database. Reconcile reports `unchecked` with one named "the server step failed" error, still removes the run's archive folder, and drops nothing. Checked by hand: with that listener removed, the journey dies with an uncaught `terminating connection due to administrator command`. No mutant counts it, because the harness counts only AssertionError deaths (CodeRabbit 4995111438). |
| `X4_DRILL_SCRATCH_LOCK` | Another session holds the scratch-name lock. A drill on that name is refused (`another restore drill or reconcile is using this scratch name…`) with cleanup `{ not_created, removed }`. A reconcile on a database marked as its run's reports `locked` and drops nothing; once the lock is released, it drops it. |
| `X4_DRILL_REFUSED` | A name without the suffix, an upper-case name, a name with a quote, the source's own name and an existing scratch database are each refused with a named error. A missing source database is refused as "the source database is not on the server", with no secret. A wrong long random password fails as "cannot reach the source server" without repeating it. No database is left behind. The scrubber removes a URL and a password. |

Mutation script: `packages/db/test/restore-drill-mutations.mjs`. Every journey first passes alone unmutated. Then each mutant is run against its named journey alone, which must fail exactly once by an AssertionError. Any database a child leaves (named by its pid, including the exact spaced and quoted source `x4drill o'q <pid>`) is dropped after each run. A control first checks that the sweep drops that name for its own pid only (CodeRabbit 4994499687). 28/28 mutants killed locally:

| Mutant | Killed by |
| --- | --- |
| `verified` ignores the key-table checksums | `X4_DRILL_CHANGED_ROW` |
| checksum compares counts only | `X4_DRILL_CHANGED_ROW` |
| a missing key table counts as present | `X4_DRILL_KEY_TABLE_MISSING` |
| scratch suffix guard removed | `X4_DRILL_REFUSED` |
| existing scratch database not refused | `X4_DRILL_REFUSED` |
| connection failure not wrapped | `X4_DRILL_REFUSED` |
| scrub keeps the password | `X4_DRILL_REFUSED` |
| scrub keeps connection URLs | `X4_DRILL_REFUSED` |
| the restore tool's view of the scratch database is not checked | `X4_DRILL_TOOL_MISMATCH` |
| the dump tool's view of the source is not checked | `X4_DRILL_TOOL_MISMATCH` |
| scratch database kept after a passing drill | `X4_DRILL_PASS` |
| archive write error treated as success | `X4_DRILL_ARCHIVE_WRITE_FAILS` |
| every drill shares one run id | `X4_DRILL_SESSION_TERMINATED` |
| the start is never recorded | `X4_DRILL_PASS` |
| reconcile drops a database without the run's marker | `X4_DRILL_RECONCILE` |
| reconcile accepts the marker anywhere in the comment | `X4_DRILL_RECONCILE` |
| reconcile removes every run's archive folders | `X4_DRILL_RECONCILE` |
| reconcile ends every drill's sessions | `X4_DRILL_RECONCILE` |
| the source URL's application name is kept | `X4_DRILL_RUN_NAMED` |
| the reused restore check runs unnamed | `X4_DRILL_RUN_NAMED` |
| exec tools are named only through PGAPPNAME | `X4_DRILL_TOOL_MISMATCH` |
| reconcile forces the drop over other sessions | `X4_DRILL_RECONCILE` |
| reconcile stops at a server failure before the archive | `X4_DRILL_RECONCILE` |
| the tools ignore a ?host= override | `X4_DRILL_CONNECTION_EDGES` |
| the restore input is never closed | `X4_DRILL_CONNECTION_EDGES` |
| the exec database name is not quoted | `X4_DRILL_CONNECTION_EDGES` |
| the drill creates without the scratch-name lock | `X4_DRILL_SCRATCH_LOCK` |
| reconcile drops without the scratch-name lock | `X4_DRILL_SCRATCH_LOCK` |

Not covered by a mutant: the record-terminator-only strip of the tool identity (with both sides hashed, trimming is equivalent; `X4_DRILL_CONNECTION_EDGES` pins the trailing-space case), the scratch marker on its own (the decoy already differs by oid, so a mutant that skips the marker survives; the marker is what tells apart two servers whose oids and start times happen to agree), the client-version refusal (it needs an older `pg_dump` than the server), `ok` requiring a successful cleanup (no journey makes the drop or the archive removal fail), and the CLI's own lines (the start line, the interrupt hint and `--reconcile` printing): the suite drives `runRestoreDrill` and `reconcileRestoreDrill` directly. Also not covered: the identity re-read right before reconcile's drop (no journey replaces the database in that window) and counting only confirmed terminations (no journey has a termination that does not complete); the CLI option check is shown by `X4_DRILL_CLI_OPTIONS` but has no mutant, because the harness mutates the drill module only. No journey interrupts a run between creating and marking its scratch database; the runbook says such a database is unproved and left alone.

## Where it was run

- Locally, the suite passed 15/15 in **local** mode with PostgreSQL 16 client and server, also with a superuser whose password is long enough for the no-password checks to apply. The mutation script killed 28/28.
- **exec** mode was run locally only through a pass-through prefix: `env` on a freshly migrated database, and the suite's own stand-in (`X4_DRILL_TOOL_MISMATCH`); both passed with no swap. A real `docker exec` into a container was not run here (no Docker daemon).
- In CI the postgres service is PostgreSQL 17. If the runner has no `pg_dump` 17, the suite finds the container publishing the `DATABASE_URL` port and uses **exec** mode through `docker exec -i <container>`. With neither, it fails with a named `PREREQUISITE` error rather than skipping. The CI result is the first real exec-mode run.

## What closes X-4

Not this page. X-4 `done` closes when the staging drill is run with this tool against a real StudentHub database and recorded per the runbook: backup timestamp, dump and restore times, the JSON report with `ok: true`, and platform-on-call's sign-off.

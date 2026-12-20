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
   - with the existing restore check (`packages/db/src/restore-check.ts`, unchanged): per-table row counts for every public table, the migration ledger, foreign keys, sequences and audit triggers;
   - with a row-by-row checksum of a few key tables on both sides (default `schema_migrations`, `organizations`, `principals`, `grants`, `authorization_mutation_audit`; `--key-tables` changes the list). The checksum is an md5 over every row's text, ordered. A key table missing on either side fails.
8. Report `verified` only when the restore check passes and every key-table checksum is present and matches. Any difference fails verification.
9. Drop the scratch database (unless `--keep`) and remove the temporary archive. Before the drop it waits up to 2 s for sessions on the scratch database to leave (a closed pool's sessions can still be leaving); `WITH (FORCE)` ends the rest. Every pool the drill and the reused restore check open has an error listener, so a session the server ends is dropped by its pool instead of raising an uncaught error. Each run has its own application name, `studenthub_restore_drill_<8 hex>` (reported as `applicationName`), on its pools and on the client tools (`PGAPPNAME`), so one run's sessions can be found and ended without touching another run's (CodeRabbit 4993054694). Cleanup always runs, after a pass or a failure, and is reported apart from the verdict as `cleanup: { scratch: dropped|kept|not_created|drop_failed, archive: removed|remove_failed }`; a drill error carries the same `cleanup` and `applicationName`. A drill that fails before its comparison finishes always drops the scratch database it created, even with `--keep`.
10. Report `ok` only when verification passed and cleanup succeeded. The CLI prints the verification verdict and the cleanup state on separate lines and exits 1 if either fails. It prints the run name, scratch name and archive folder to stderr at start so an interrupted run can be reconciled (runbook, "Reconciling leftovers").

Two ways to run the client tools:
- **local**: `pg_dump`/`pg_restore` from PATH or `--bin <dir>`. The connection reaches them only through `PG*` environment variables.
- **exec**: `--exec "<container command prefix>" --exec-user <db user>`. The tools run inside the database's own container over its local socket, as the runbook already does (`docker compose … exec -T platform-postgres`). No password is passed. Because that container is chosen apart from the source URL, steps 3 and 5 are what tie the tools to the database the drill checked (GPT review 6429726479 on #1146).

Both modes need `psql` beside `pg_dump` and `pg_restore` (the postgres images and client packages ship all three).

The source URL comes only from `RESTORE_DRILL_SOURCE_URL`, never from a flag.

## What it prints

The JSON report (or the `--text` one-line summary) holds names, counts and timings only: start and end times, dump and restore seconds, archive bytes, client and server major versions, the restore check's per-table names and counts, and for each key table its name, row count and whether it matched. It never holds a connection string, a password, a checksum value or a row value. Tool error text is scrubbed of the password and of any `postgres://` URL and cut to three lines before it is reported.

Example summary from a local run on a freshly migrated synthetic database (PostgreSQL 16 client and server):

```
restore drill PASS (studenthub_restore_drill_<8 hex>): dump …s (… bytes, pg_dump 16 on server 16), restore …s, check PASS (… tables, 0 count differences), key-table checksums match (5); cleanup: scratch dropped, archive removed
```

## Synthetic evidence

Suite: `packages/db/test/postgres-restore-drill.test.ts`.
- **Database scope.** The suite runs in a database of its own (`isolatedImportDatabase`, prefix `restore_drill_`): every migration plus a root organization, three companies, three people, their org-owner grants and the audit rows those writes create. Scratch copies are named `x4drill_<label>_<pid>_<random>_restore_check` and dropped by the drill and again in the suite's `after`. Its writes land in its own database and those scratch copies; this is no claim about the rest of the server.

| Journey | What it shows |
| --- | --- |
| `X4_DRILL_PASS` | An untouched copy passes, verified, with cleanup `{ scratch: dropped, archive: removed }` and a per-run application name. Every table's count and all five key-table checksums match, both steps are timed, the archive has bytes, the client is at or above the server major, the scratch database is gone, and neither the report nor the summary carries the password or a connection URL. |
| `X4_DRILL_DROPPED_TABLE` | Dropping `login_sessions` from the copy fails the drill, and that table is the only difference, at `-1` (absent). |
| `X4_DRILL_DELETED_ROW` | Deleting one grant from the copy fails the drill on `grants` only: count 3 against 2, and the grants checksum differs. |
| `X4_DRILL_CHANGED_ROW` | Changing one organization's name keeps every count equal, so the restore check alone passes, but the organizations checksum differs and the drill fails. The summary names the table and the report carries no row value. |
| `X4_DRILL_KEY_TABLE_MISSING` | A key table the source doesn't have is reported as not present and fails the drill. |
| `X4_DRILL_TOOL_MISMATCH` | The tools run in exec mode through a stand-in that swaps one `--dbname` for an empty decoy database on the same server (as a wrongly named container would). With no swap, a drill through the stand-in passes. A swapped scratch database is refused before the restore, and the scratch database the drill made is dropped. A swapped source is refused before the dump and creates no scratch database. The decoy stays empty, and no database is left behind. |
| `X4_DRILL_SESSION_TERMINATED` | After the restore, every session the drill holds open is terminated by the server, found by this run's own application name. The drill still finishes, reports a pass and drops its scratch database. A session named like another drill's run (`studenthub_restore_drill_00000000`) stays connected throughout. Checked by hand: with the drill's pool error listener removed, this journey fails with an uncaught `terminating connection due to administrator command`, the same failure CI hit on `X4_DRILL_DELETED_ROW` (job 156169183870). No mutant counts it, because the harness only counts AssertionError deaths. |
| `X4_DRILL_ARCHIVE_WRITE_FAILS` | The archive is written to `/dev/full`. The drill fails within 30 s (raced) with exactly `pg_dump failed: writing the archive failed (ENOSPC)`, reports cleanup `{ scratch: not_created, archive: removed }`, and leaves no scratch database and no session with its application name. |
| `X4_DRILL_REFUSED` | A name without the suffix, an upper-case name, a name with a quote, the source's own name and an existing scratch database are each refused with a named error. A missing source database is refused as "the source database is not on the server", with no secret. A wrong long random password fails as "cannot reach the source server" without repeating it. No database is left behind. The scrubber removes a URL and a password. |

Mutation script: `packages/db/test/restore-drill-mutations.mjs`. Every journey first passes alone unmutated. Then each mutant is run against its named journey alone, which must fail exactly once by an AssertionError. Any database a child leaves (named by its pid) is dropped after each run. 13/13 mutants killed locally:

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
| every drill shares one application name | `X4_DRILL_SESSION_TERMINATED` |

Not covered by a mutant: the scratch marker on its own (the decoy already differs by oid, so a mutant that skips the marker survives; the marker is what tells apart two servers whose oids and start times happen to agree), the client-version refusal (it needs an older `pg_dump` than the server), the cleanup of a scratch database after a failed restore (no journey makes `pg_restore` fail after the scratch database exists), and `ok` requiring a successful cleanup (no journey makes the drop or the archive removal fail).

## Where it was run

- Locally, the suite passed 9/9 in **local** mode with PostgreSQL 16 client and server, also with a superuser whose password is long enough for the no-password checks to apply. The mutation script killed 13/13.
- **exec** mode was run locally only through a pass-through prefix: `env` on a freshly migrated database, and the suite's own stand-in (`X4_DRILL_TOOL_MISMATCH`); both passed with no swap. A real `docker exec` into a container was not run here (no Docker daemon).
- In CI the postgres service is PostgreSQL 17. If the runner has no `pg_dump` 17, the suite finds the container publishing the `DATABASE_URL` port and uses **exec** mode through `docker exec -i <container>`. With neither, it fails with a named `PREREQUISITE` error rather than skipping. The CI result is the first real exec-mode run.

## What closes X-4

Not this page. X-4 `done` closes when the staging drill is run with this tool against a real StudentHub database and recorded per the runbook: backup timestamp, dump and restore times, the JSON report with `ok: true`, and platform-on-call's sign-off.

# Platform database restore runbook

## Purpose

Restore a verified PostgreSQL backup of the Compose-deployed `platform-postgres` service into an isolated scratch database and produce evidence that the copy is complete and internally consistent. This procedure does not restore private document storage.

## When to use

Use during a scheduled recovery exercise or after the incident commander authorizes database recovery. Never point the check at staging or production as its restored target.

## Who does it

The platform operator performs the restore; platform-on-call reviews the report and records the recovery time and data-loss window. The backup owner and current coverage are recorded in [the recovery inventory](../recovery-inventory.md).

## Before you start (checks)

1. Obtain the approved backup artifact from the restricted backup store. The artifact must have been exported directly from the Compose `platform-postgres` service with PostgreSQL 17 `pg_dump` (for example, `docker compose -f deploy/coolify/compose.yaml exec -T platform-postgres pg_dump -U "$PLATFORM_DB_USER" -d "$PLATFORM_DB_NAME" -Fc > platform-postgres.dump`) and transferred to that store under the separate backup process. Record its timestamp, immutable artifact identifier, format, and checksum in the incident or exercise record. Backup production, scheduling, retention, and storage are outside this runbook; if no verified artifact exists, stop.
2. Choose a new database name ending in `_restore_check`. Confirm it is not the source database and is disposable.
3. Obtain separate connection URLs for the source and restored scratch databases through the approved secret channel. The checker forces the source connection to `default_transaction_read_only=on` and never prints either URL.
4. Ensure PostgreSQL 17 client tools can reach the Compose `platform-postgres` service, then record the restore start time. The checker measures its own verification time; restore duration is measured from this time until the restore command completes.

## Steps

1. Create the new scratch database through the Compose PostgreSQL service, then restore the recorded artifact. Use exactly one command matching its recorded format; never use the source database name as `SCRATCH_DB`:

   ```sh
   docker compose -f deploy/coolify/compose.yaml exec -T platform-postgres \
     createdb -U "$PLATFORM_DB_USER" "${SCRATCH_DB:?must end in _restore_check}"
   # Custom-format archive:
   docker compose -f deploy/coolify/compose.yaml exec -T platform-postgres \
     pg_restore -U "$PLATFORM_DB_USER" -d "$SCRATCH_DB" --exit-on-error < "$BACKUP_ARTIFACT"
   # Plain-SQL dump (use instead of pg_restore):
   docker compose -f deploy/coolify/compose.yaml exec -T platform-postgres \
     psql -U "$PLATFORM_DB_USER" -d "$SCRATCH_DB" -v ON_ERROR_STOP=1 < "$BACKUP_ARTIFACT"
   ```

   Before running these commands, verify `SCRATCH_DB` ends in `_restore_check`, differs from `PLATFORM_DB_NAME`, and does not already exist. Do not restore over the source database or delete `platform-postgres-data`.
2. Record the completion time and calculate restore duration. Construct the scratch URL through the approved secret channel; the database host remains `platform-postgres` for callers inside the Compose network.
3. Build the checked revision with `npm run build`, then run the machine-readable check:

   ```sh
   RESTORE_CHECK_SOURCE_URL='<from secret channel>' \
   RESTORE_CHECK_RESTORED_URL='<from secret channel>' \
   node dist/packages/db/src/restore-check-cli.js > restore-check-report.json
   ```

4. Run the same check with `--text` to paste its short outcome into the incident or exercise record. Store `restore-check-report.json` in the restricted operational evidence location; it contains names and counts, not credentials or row values.
5. Record the backup timestamp, recovery decision timestamp, restore start and ready times, checker start/end/elapsed seconds, check outcome, and data-loss window. Calculate the data-loss window from the last confirmed application write included in the selected recovery point to the recovery decision time; do not substitute restore duration for this value.
6. After review, delete the isolated scratch database through the managed PostgreSQL screen.

## How to verify

The command must exit zero and the report's `ok` value must be `true`. Review every public table's source/restored counts, identical migration-ledger counts, and all named foreign-key, sequence, and trigger checks. A count of `-1` means that table is absent on that side and is always a failure. The short summary must say `PASS`. Platform-on-call signs off the stored JSON report and the recorded restore duration and data-loss window.

## If it goes wrong

Keep the scratch database isolated and the incident open. A non-zero exit, missing table, count or migration mismatch, orphaned foreign key, sequence behind its column, or missing append-only trigger fails the exercise. Do not repair the scratch copy to manufacture a pass; investigate backup coverage or the restore process, then repeat from a fresh suffixed database. Never run migrations or application writes against the source as part of this procedure.

## Timed drill (X-4)

For a recovery exercise that also proves the backup step, `node dist/packages/db/src/restore-drill-cli.js --scratch <name>_restore_check --text` (source from `RESTORE_DRILL_SOURCE_URL`) dumps the source, restores it into a fresh scratch database, times both steps, runs the restore check above and checksums a few key tables. Use `--exec "docker compose -f deploy/coolify/compose.yaml exec -T platform-postgres" --exec-user "$PLATFORM_DB_USER"` to run the PostgreSQL 17 tools inside the service container. `--exec` and `--exec-user` go together, and `--bin` applies only without them. The CLI refuses any option it does not know, a missing value, or an option that does not fit the mode, before it touches a database. The tool and its synthetic evidence are described in [the restore drill evidence](../parity/platform/restore-drill-evidence.md); X-4 closes only on a recorded staging drill.

**Keep the source still during the drill.** The drill compares the restored copy with the live source after the restore, so any write to the source between the dump and the comparison makes an honest drill fail. Run it against a source that nothing writes to for the whole run: a staging database with its app stopped, or a copy taken for the drill. Never run it against production while it takes traffic.

**Reading the result.** The CLI prints the verification verdict and the cleanup state on separate lines: `verification PASS|FAIL` says whether the copy matched, and `cleanup: scratch <dropped|kept|not_created|drop_failed>, archive <removed|remove_failed>` says what the run left behind. The exit code is non-zero if either fails. A passing verification with a failed cleanup still needs the leftovers removed.

**Where the archive lives.** The dump is always written on the host running the CLI, in a folder named `restore-drill-<run id>-…` under that host's temp directory, also with `--exec`: the tools in the container stream the dump back to the CLI, which writes it. Nothing is written inside the container.

**Reconciling leftovers.** Before any work, the CLI prints one line on stderr: `restore drill run <run id>: scratch database <name>; archive <exact path> (on this host); sessions named studenthub_restore_drill_<run id>`. Record it. The run id is 16 random hex characters. Right after creating the scratch database, the run puts a comment on it that starts with `studenthub restore drill run <run id> `. That comment is the only evidence that the run owns the database. A scratch name ending in `_restore_check` proves nothing: the drill refuses any name that already exists, so a refused or interrupted run may have a name that belongs to someone else.

If a run was interrupted (Ctrl-C, a killed container) or reports a failed cleanup, first make sure its process has exited. Then, on the same host, with the same `RESTORE_DRILL_SOURCE_URL`, run:

```
node dist/packages/db/src/restore-drill-cli.js --reconcile <run id> --scratch <name>_restore_check
```

It does three things:
- It ends only sessions whose application name is exactly `studenthub_restore_drill_<run id>`, and counts only the ones it sees gone.
- It drops the scratch database only if its comment starts with that run's marker and it is still the same database right before the drop. The drop is plain (never `WITH (FORCE)`), so any other session using it blocks the drop rather than being ended.
- It removes only folders named `restore-drill-<run id>-…` in this host's temp directory. It does this even if the database server can't be reached.

It prints `{ runId, sessions: { ended, left }, scratch, archive: { removed, failed }, errors }` and exits 1 unless the scratch database was dropped or not found and nothing failed. `scratch` is one of:
- `dropped` or `not_found`: nothing more to do.
- `not_owned`: see below.
- `drop_blocked`: the database is this run's, but another session is using it. Find out whose session it is before running the command again.
- `changed`: the database changed between the check and the drop, so it was left alone.
- `locked`: another reconcile, or a drill creating that name, is working on it right now. Try again once it has finished. The lock covers this tool only: if someone drops and recreates the database by hand under the same name, that is outside the guarantee.
- `unchecked`: the server step failed (named in `errors`). The archive folders were still handled.

- **`not_owned` means leave it alone.** The database is not this run's. It existed before the run (the run was refused with "the scratch database already exists"), another run marked it, or the run stopped between creating and marking it. In the last case nothing proves ownership. Do not drop it on that evidence. Escalate, with the run's start line, to whoever owns the server.
- **A refused run never owns its scratch name.** If the drill stopped with "the scratch database already exists; choose a new name", that database existed before the run. Reconciling that run id reports `not_owned` and changes nothing. Never drop it as drill leftovers.
- If the start line was lost, nothing can be proved. Leave the databases alone. You may remove only `restore-drill-*` folders that you know this host's drills made.

## Related

[Recovery inventory](../recovery-inventory.md), [deploy](deploy.md), [rollback](rollback.md), [incident](incident.md), and `deploy/coolify/README.md`.

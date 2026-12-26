# Pay history link recheck at volume (M-7, synthetic)

This is synthetic evidence of what the pay history store's write-time link recheck costs and holds at about production size. Since #1248, `PostgresLegacyPayHistoryStore.importTransfers(transfers, lineCandidates)` reads each transfer's lines' account links again, `FOR SHARE`, inside its write transaction and under the writer's advisory lock. It characterizes the store as it is. It is **not a change to it, not a rehearsal on staging and not release verification**. No legacy copy is read.

## What runs

1. **Revision:** the #1248 head (`de9f47e7`, which rechecks an exact replay's links before counting it unchanged) on `main` `cf414237`.
2. **Named reviewer:** GPT Dot (#393).
3. **Real code paths:**
   - Every write is `PostgresLegacyPayHistoryStore.importTransfers` on a pool of the test database, which is how `m4 payhistory` calls it: the whole plan in one call (`tools/legacy-import/src/m4-cli.ts`).
   - Staff unlinks go through `PostgresLegacyLinkStore.unlink`, the store the staff screen uses, on a pool of their own.
   - The test counts the store's own statements by wrapping its sessions' `query`. It changes no store, CLI code or migration.
4. **Database scope:**
   - Each test runs in a database of its own (`helpers/isolated-import-database`, prefix `plvol_<run>_`, where `<run>` is `PAY_LINK_VOLUME_RUN` or `local`).
   - The database is created, migrated, proven fresh and dropped afterwards. This makes no claim about the rest of the server.
5. **Data:** synthetic only.
   - 10,000 principals, each linked by staff to its own legacy candidate.
   - One organization and one store.
   - Invented refs and digests.

## Suite: `packages/db/test/postgres-import-pay-link-volume.test.ts`

| Test | What it holds |
| --- | --- |
| `PAY_LINK_VOLUME_STATEMENTS` | 5,000 transfers and 50,000 lines are written in one call. One transfer has 2,000 lines over 1,000 candidates; the other 4,999 have 9 or 10 lines each, spread over all 10,000 candidates, so each candidate is paid on many transfers. All 5,000 are inserted and all 50,000 lines are stored. There is **exactly one link read per transfer**, never one per line, and every read is `FOR SHARE`. Each read names its own transfer's distinct candidates once each; the largest names 1,000 in one array. The call sends **2 + 6 per transfer + 1** statements (BEGIN, the writer lock; per transfer: held digest, link read, savepoint, transfer, lines, release; COMMIT), so nothing grows with a transfer's line count. An exact replay of the whole plan then finds all 5,000 unchanged. Because a replay rechecks its links too, it again makes exactly one link read per transfer, sends 2 + 2 per transfer + 1 statements (held digest and link read), and writes nothing. |
| `PAY_LINK_VOLUME_PLAN` | The recheck's own statement, taken from a recorded write, is planned on the table at volume (10,000 links, analyzed). Two sizes are planned, 10 and 1,000 candidates, each with `plan_cache_mode` auto and forced generic. Every plan is `LockRows > Index Scan` through the `legacy_candidate_id` unique index, never a sequential scan. The plan's shape is asserted, never its timing. |
| `PAY_LINK_VOLUME_LOCKS` | First case: the call pauses right after its second transfer's recheck. A staff unlink of a candidate the *first* transfer rechecked then waits on a lock (`wait_event_type = Lock`), and still waits 0.3 s later. It goes through only after the call resumes and commits. Both transfers are written, the first on the persons its links named at the recheck, and the unlink then takes effect. Second case: five transfers. Just before the second one's recheck, staff unlink one of its three candidates (the middle one). Just before the fourth one's recheck, staff move its candidate to another person, so the candidate is still linked, but to someone else. Each change is committed on a session of its own. **Only those two transfers** are refused, as `linkChanged`. The three around them are written, and no line of a refused transfer is. |

## Mutants checked by hand

Each mutant was applied to the store's built module and run against the suite.

| Mutant in `#linksHold` / `importTransfers` | Result |
| --- | --- |
| The link read without `FOR SHARE` | All three tests fail; LOCKS fails at its lock wait, and still lets the paused call go |
| No recheck before the write | All three tests fail |
| An exact replay counted unchanged without its recheck (the code before `de9f47e7`) | STATEMENTS fails on the replay's link reads |
| "Linked to anyone" in place of "linked to the planned person" (`has` for `get(...) === person`) | LOCKS fails on the relinked transfer |

Two plan-consistency guards are not exercised here: a line with no candidate named, and one candidate named for two people in a transfer. Neither is a volume path, and both are #1248's own.

## Measured (local PG 17, one run, not asserted)

| | |
| --- | --- |
| `importTransfers`, 5,000 transfers and 50,000 lines | 6.8 to 7.1 s, 30,003 statements, 5,000 link reads |
| An exact replay of the same plan | 1.2 s, 10,003 statements, 5,000 link reads, nothing written |
| Recheck plan, 10 and 1,000 candidates (auto and generic) | `LockRows > Index Scan` on the unique index |

## Finding (sent to the importer)

The recheck's `FOR SHARE` row locks are held **until the whole call commits**, not until each transfer is written. `m4 payhistory` passes the whole plan in one call, so the lock on every link a transfer rechecks lasts from that recheck to the end of the import. Here that window was about 7 s on a local server. With a network round trip per statement (about 30,000 statements), it grows with latency.

During that window, any staff unlink or relink of a candidate already rechecked waits; it neither fails nor goes through. So does anything that deletes such a principal, since links cascade from principals. New links of other candidates are not blocked. The test pins this behaviour without judging it. Whether the import should write in bounded batches, or the staff path should set a lock timeout, is the importer's call.

## Commands

```
npm run build
DATABASE_URL=postgres://... node --test dist/packages/db/test/postgres-import-pay-link-volume.test.js
```

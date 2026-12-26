# Brand links: deltas and deletions between writes (M-7, synthetic characterization)

This is synthetic evidence of what `m4 write` does to brand links, with the stale-link report from #1185, when a legacy brand's company changes between two writes. A brand can move to another company, lose its company, be hard-deleted, or be added. It is a characterization of the current CLI, **not a change to it, not a rehearsal on staging and not release verification**. No legacy copy is read.

## What runs

1. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
2. **Named reviewer:** GPT Dot (#393).
3. **Real code paths:** every run is `main` from `tools/legacy-import/src/m4-cli.ts` with injected deps: `keycheck` once, then for each write a `plan` and a `write` bound to that plan's identity (`M4_EXPECTED_PLAN`). A synthetic legacy reader answers only the CLI's own statements. The target is `postgresTarget(db.own(url), ...)`. The steps under test are `catalogue.brand` and `brand_company` (`mapLegacyBrandLinks` in `tools/legacy-import/src/m4-stores.ts`, `PostgresStoreImportStore.importBrandLinks` in `packages/db/src/import/store-import.ts`). The test changes no CLI code, no store and no migration. The stale report (`stale` in the receipt and the private report) comes from #1185, which this PR lands after.
4. **Database scope:** each journey runs in a database of its own (`helpers/isolated-import-database`, prefix `bdlt_<run>_`, where `<run>` is `BRAND_DELTA_RUN` or `local`). It is created on the `DATABASE_URL` server, migrated and proven fresh (no id map row, no brand link) before any write. The CLI connects only through `own(url)`. The drop is registered the moment the database exists. Writes land in that database; this is no claim about the rest of the server. The run's temporary directory is named `bdlt-<run>-`, so the harness can remove what a killed run leaves.
5. **Fixture:** two top-level companies, A (7001) and B (7002). Brand `bdlt-b1` belongs to A and `bdlt-b2` to B. No store names a brand, so only the brand link step reads `company_id`. Every other M-4 table is empty.
6. **Shape of every journey:**
   - The baseline write is complete: exit 0, `ok`, nothing vanished or stale, and `organization_brands` links b1 to A and b2 to B.
   - Legacy then changes, and the second write (a fresh `plan`, then `write`) is checked.
   - Links are read as `[brand legacy id, company legacy id]` pairs through the id map. The `brand` and `brand_company` id map rows are compared whole.
   - Every public table (`pg_tables`, schema `public`) is compared row for row as text between the baseline and the second write, and between the second and third writes. The one exception is `legacy_import_last_write`. Each write updates that row whatever legacy holds, so it is checked apart: after each write it holds that write's invocation and status.
   - A third write on the same legacy rows reports the same outcome and changes no row.
   - No receipt carries a brand id, company id or name.

## What the second write does today

| Journey | Legacy change | Second write |
| --- | --- | --- |
| `BRAND_DELTA_MOVED` | b1's `company_id` becomes B | exit 3 `refused_rows`. `brand_company`: 2 legacy, 2 mapped, 1 unchanged, **conflict `bdlt-b1`**. `catalogue.brand`: 2 unchanged. Nothing vanished, and no link is stale (the plan still links b1). b1 stays linked to A: the conflict is held, not overwritten. No other table changes. |
| `BRAND_DELTA_CLEARED` | b1's `company_id` becomes null | exit 3 `incomplete`. **Stale `brand_company` 1**; the private report names `bdlt-b1`. `brand_company`: 2 legacy, 1 mapped, rule `brand.noCompany` naming `bdlt-b1`, write 1 unchanged. `catalogue.brand`: 2 unchanged. Nothing vanished. b1 stays linked to A, and its `brand_company` id map row is unchanged. No other table changes. |
| `BRAND_DELTA_DELETED` | b1 hard-deleted | exit 3 `incomplete`. Vanished `catalogue.brand` 1 and **stale `brand_company` 1**; the private report names `bdlt-b1` under both. `brand_company`: 1 legacy, 1 mapped, 1 unchanged. b1's link to A stays, and the `brand` and `brand_company` id map rows are unchanged. No other table changes. |
| `BRAND_DELTA_ADDED` | new brand `bdlt-b3` for A | exit 0 `ok`, nothing vanished or stale. `catalogue.brand` and `brand_company` each: 3 legacy, 3 mapped, 1 inserted, 2 unchanged. b3 is linked to A. Only `catalogue_items` (1 row), `legacy_id_maps` (2 rows: `brand` and `brand_company`) and `organization_brands` (1 row) change, by added rows only. The third write finds all three unchanged. |

In every case, a later write never deletes or changes a stored link.

## Findings for the importer

On `main` before #1185, two cases were not fully reported. This suite found both, and #1185 fixed them in the CLI:
- A cleared company was silent: exit 0 `ok`, with the stale b1→A link in place and only the plan rule naming it. It is now a stale `brand_company` link, and the write exits 3.
- A hard-deleted brand's leftover link was reported nowhere, because `brand_company` is not in `M4_ID_MAPPED`. It is now also reported as stale.

## Mutation script

`packages/db/test/import-m4-brand-delta-mutations.mjs` is a renamed copy of the signal-safe harness in `import-delta-deletion-mutations.mjs`: prefix `bdlt`, run env `BRAND_DELTA_RUN`, and control env `BDLT_MUT_*`. Only the built modules, the suite, the journeys and the mutants are its own. It keeps that harness's lifecycle, with three tightenings (marked *own*):
- Run tokens, and run-scoped exact ownership: a sweep touches only databases, templates and temporary directories under its own run or scope. *Own:* a run token's sweep removes only directories named `bdlt-<token>-…`, so one run never takes another whose token starts with its own; only a scope's sweep matches by prefix.
- Each sweep first ends the run's backends and any in-flight `CREATE DATABASE`, and waits until none is left, before it reads `pg_database`. *Own:* after the drops it reads `pg_database` again and fails, naming what is left, if anything under the run or its templates remains.
- Copies of the harness run as detached process groups, ended with a group SIGKILL and a bounded reap. Descendants are found by lineage. *Own:* a copy's group is signalled only until its leader's `exit` is seen, because until then its id cannot be reused. After that the record is dropped, also for the stop handler, and whatever still runs under the copy's scope is ended by lineage.
- A stopping flag: the handler restores the armed module, waits for tracked work, and verifies the cleanup before it exits 130/143, or 1 if a failure is named.
- The #934 classifier with pinned messages.

Since the harness ownership sweep, cleanup takes positive ownership, never a prefix (`helpers/run-database-ledger.mjs`):
- The harness runs only against a disposable test target: the loopback binding attested in `TEST_DISPOSABLE_DATABASE_URL`, or the hosted Platform CI scratch service. This is the fixture reset's rule (`helpers/pay-aware-fixture-reset`).
- Before each CREATE, the suite appends `INTENT <name>` to its run's ledger (`BRAND_DELTA_LEDGER`, a file in a directory the outermost harness makes and hands to every copy as `BDLT_MUT_LEDGER_DIR`). Right after the commit, it appends `CREATED <name>`. The in-flight control's child records its intent the same way, and the control template (`bdlt_inflight_template_<token>`) is recorded by the harness around its own CREATE.
- A run's sweep ends the backends that carry exactly the run's application name, then drops exactly the recorded, well-formed names of that run, quoted as identifiers, and checks that none of them is left. It passes the run's exact prefix (`<p>_<token>_`) to the helper, which lists it only to name every database under it that the ledger does not account for; nothing is dropped on a prefix match. A scope's sweep does this for each run under the scope that has a ledger. The owner's mid-suite kill waits for the same evidence: a database a ledger of the copy's runs records as created.
- Some entries are ambiguous: a name with no record, even under the run's own prefix; a malformed line; a record with no intent before it; or an intent whose database exists with no record that its CREATE committed. These are left untouched, and the sweep fails, naming each one. A new control shows this: under one run token, the recorded database is dropped, and an unrecorded `bdlt_<token>_…` database, an uncommitted intent, a record with no intent, a malformed line and a neighbouring run's database all survive and are reported. Then, with an otherwise valid ledger, the recorded database is dropped and an unrecorded one under the run's exact prefix is still named and left in place.
- Temporary directories are still removed by the run's own name, as before.

A local run (with `TEST_DISPOSABLE_DATABASE_URL` set to the scratch server's URL) printed 25 CONTROL lines (32 since the quiesce and the exit retirement below, 33 since the watch-failure control, 34 since the failed-spawn control). In the in-flight control, the run's backends are ended by their exact application name, and confirmed gone within 5 s, while the template hold is still open; only then is the hold closed and the ledger swept, on the normal path and in the cleanup path alike, and the control fails by name if the backends do not end in time (CodeRabbit 5049759927: the helper's exact-statement pass does not match a `CREATE ... TEMPLATE`). A 25th control stops a copy with SIGTERM while that CREATE is held (`INTERRUPT=inflight`): the copy exits 143 with its cleanup verified, and no database is left under its scope. The suite's admin connection carries the run's admin tag (`<prefix>admin`), which the helper ends first; the ownership control shows a busy tagged backend is ended by the sweep. Ledgers are kept, and their directory named, when the harness exits after a failed cleanup. They cover:

Every deliberate kill in this harness goes through `quiesceGroup` from `helpers/run-database-ledger.mjs`, as in the doc delta, doccopy and promote harnesses. That covers a suite child's timeout or stop, an owner's kill of a copy, and whatever still runs under the copy's scope, found by lineage. The kill first stops what it kills and waits until no `<prefix>admin` statement is running. While a database exists for an intent with no `CREATED` record, it lets the run go on for 25 ms so it can write the record. Without this, a kill between a CREATE's commit and its record leaves a database the sweep must refuse; the M-6 chain restart harness, a copy of this lineage, hit exactly that in CI (#1227). Five controls cover it (25 to 30 CONTROL lines):
- two record-window controls (`BRAND_DELTA_RECORD_DELAY_MS` holds the suite between commit and record), one for the harness's own suite child and one for an owned copy;
- a late-probe control: a 300 ms deadline and a 1.5 s probe, which must settle at the deadline, send nothing once the kill starts, and still clean up;
- the helper's two deadline self-checks;
- exit before close: a suite child whose detached grandchild keeps its pipes open, ended before its timer fires, or by an outside SIGKILL while a quiesce's delayed probe is pending, must receive nothing after its exit;
- owner token: on a fake process table, a relayed group, and a copy's saved group after its leader's exit, are signalled only when every member carries the token; a foreign member, an unreadable one, or no known scope sends nothing.

A suite child is retired at its `exit`, not its `close`. Node reaps it at `exit`, and `close` can come much later while a process that inherited its stdio holds the pipes open. From `exit` on, its timer is cleared, a stop no longer reaches it, an in-flight quiesce finds no pid to signal, and no final SIGKILL is sent. A close that never comes is named and fails the run. A relayed nested copy's group is signalled only while its leader is the reported process and every live member carries that copy's token (its scope in the harness's `*_MUT_LINEAGE`). After a copy has exited, its own saved group is signalled only on that same check.
- a child killed during its `CREATE DATABASE`;
- interruptions at write, create, inflight (during the held CREATE), child and after an expected rejection;
- a copy killed mid-suite;
- another worker's databases being left alone;
- a sweep dropping only what its run's ledger records;
- a failed observation;
- stalled probes and stalled closes;
- nested copies and the spawn window;
- process discovery and identity failing closed;
- a failed inventory;
- a failed sweep reported as failed.

It also checked that:
- every journey passes alone, unmutated;
- a failing `before()` is never counted as a kill;
- the whole suite passes again after the mutants.

A local run killed 11 of 11 mutants, each in the build only:

| Mutant | Module | Killed by |
| --- | --- | --- |
| a changed link digest counts as unchanged | store import store | `BRAND_DELTA_MOVED` |
| a changed link is not held as a conflict | store import store | `BRAND_DELTA_MOVED` |
| the link digest leaves out the company | brand link mapper | `BRAND_DELTA_MOVED` |
| a write with conflicts counts as ok | M-4 run | `BRAND_DELTA_MOVED` |
| write exits 0 whatever its status | CLI | `BRAND_DELTA_MOVED` |
| a brand with no company is still linked | brand link mapper | `BRAND_DELTA_CLEARED` |
| no mapped id is ever vanished | M-4 run | `BRAND_DELTA_DELETED` |
| a write with vanished or stale rows counts as ok | CLI | `BRAND_DELTA_DELETED` |
| a stale link does not hold the write | CLI | `BRAND_DELTA_CLEARED` |
| no brand link is ever stale | CLI | `BRAND_DELTA_CLEARED` |
| a new link is reported as unchanged | store import store | `BRAND_DELTA_ADDED` |

Not mutated: "every mapped link is stale". The baseline write already fails on it, so it would never reach a targeted assertion.

## What this does not cover

- Stores that name a moved, cleared or deleted brand (`store.brandOtherCompany`, `brand_not_linked`). The fixture has no store with a brand.
- Two legacy brands that share one catalogue item (`brand_taken`, `adopted`).
- A link changed in the app between writes.
- Anything on staging or against a legacy copy.

A failed record-window watch fails its run. The watch is awaited before the run settles, and its failure is part of the run's result, raised by the run's own cleanup (before, it went only to the stop's failure list, so a normally completing run with a failed watch passed). A watch-failure control (`*_MUT_FAIL_WATCH`) makes the watch fail at once on a normally completing run, and checks that the run fails naming it, which brings the harness to 33 CONTROL lines. A suite child that cannot be spawned at all is terminal at once (its error with no pid, or its close with no exit), so the watch stops and closes its client and `suiteChild` settles with the original spawn error. A failed-spawn control shows that within a 10 s bound (34 CONTROL lines). It calls `suiteChild` directly, so it covers the child and its watch settling, not the run's sweep; a child that never started creates nothing to sweep. The watch-failure control also checks that the child itself completed normally (exit 0, no signal, no error).

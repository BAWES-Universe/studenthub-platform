# M-6 chain restart: the whole import chain stopped part way, then re-run (synthetic characterization)

This is synthetic evidence that the M-1 to M-5 operator chain of the M-6 baseline (`m6-baseline-evidence.md`) recovers when it is stopped part way. The chain is stopped in three ways, then run again whole, from `keycheck`, with a fresh `M4_INVOCATION` for every mode, as `docs/lanes/cutover/PLAN.md` tells the operator to. It is a characterization of the current CLI and stores, **not a change to them, not a host or process restart, not the M-6 rehearsal on the staging copy and not release verification**. No legacy copy is read.

## What runs

1. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
2. **Named reviewer:** GPT Dot (#393).
3. **Real code paths:** every mode is `main` from `tools/legacy-import/src/m4-cli.ts` with injected deps, as in the M-6 baseline. The target is `postgresTarget(db.own(url), ...)`. A synthetic legacy reader answers the CLI's own statements. The legacy, staging and live document buckets are in memory. Document promotion uses the real `LegacyDocumentPromotion` over `PostgresDocumentPartitions`. The test changes no CLI code, no store and no migration.
4. **The chain**, in PLAN order: `keycheck`, `plan`, `write`, `promote` (the two candidates are linked by staff just before it, in the first chain only), `linkreport`, `doccheck`, `doccopy`, `docpromote`, `staffwork`, `candidatework`, `recruit`, `payhistory`. The dispose gate is not run.
5. **Fixture:** the M-6 baseline's synthetic rows, with names of this suite's own. That is one country, university and area; company 7 and store 10; candidates 41 and 42 (41 with a profile photo); legacy staff 9 with one session, question and answer; one approved hour; one complete transfer with one line; one recruit request with one row in every recruit child table.
6. **Database scope:** each journey and its twin use databases of their own (`helpers/isolated-import-database`, prefix `m6cr_<run>_`). Each is created on the `DATABASE_URL` server, migrated and proven fresh before any write. The CLI and the document promotion connect only through `own(url)`, and the drop is registered the moment the database exists. Writes land in those databases; this is no claim about the rest of the server. The mirror generation is fixed, so a promoted document's derived id and version are the same in the twin.

## The three stops (`packages/db/test/postgres-import-m6-chain-restart.test.ts`)

| Journey | How the first chain stops | What it holds when stopped |
|---|---|---|
| `M6_CHAIN_RESTART_BETWEEN` | The operator stops after `doccopy`, before `docpromote` | Every mode up to `doccopy` exited 0 `ok`. The photo is staged, and in the staging bucket only. Both people are promoted. No document promotion, staff, work, recruit or pay row exists |
| `M6_CHAIN_RESTART_KILLED` | Inside `staffwork`: a second session holds the stand-up question's row, so the answers transaction waits on it. The one session holding the writer lock is terminated there | `staffwork` exits 1, `failed`, `m4.writerLost`. Every staff table is in `unconfirmed`, in write order, and there are no counts. The question and the session committed; no answer, no hours and no later mode. Every mode before `staffwork` finished |
| `M6_CHAIN_RESTART_STUCK` | Before `recruit`, another session takes the writer lock and holds it | `recruit` exits 2, `refused`, `writerBusy`, reports no counts, and changes no row of any public table. Work rows exist, recruit and pay rows don't. The stuck session is then terminated, which releases the lock |

## What the full re-run does today

In all three journeys, before the re-run no session in the fixture database holds the writer lock, and after it none does. Every mode of the re-run exits 0 with status `ok`. Then:

- **Row for row:** every public table (`pg_tables`) matches a twin database that ran the chain once without a stop. The comparison writes each random platform id as the legacy row it stands for, and each run's invocation name as its mode. The doccopy checkpoints are compared on their own (below). Left out of the comparison:
  - the columns the database fills from its clock or a sequence, except those the import writes itself (each name is asserted to have a clock default);
  - the per-mode suites' own exclusions: sealed values and the keycheck's check and its time, from write; the latest-write stamp's invocation, from write; profile write times and the sealed civil number, from promote; the store authority's first write time and the OCR job docpromote queues, from docpromote;
  - one new set: digests computed over platform ids that the chain draws at random. These are the pay history transfer and line `digest`, the recruit tables' `legacy_digest` (not `recruit_checklist_items`) and the `legacy_digest` of `work_assignments` and `work_decisions`. The per-mode suites seed those ids fixed and compare these digests; here the M-4 write and the stores draw them. That they stay as first written shows in the counts (unchanged, never updated or in conflict) and in the third pass changing no row.

  Every left-out column is asserted to exist.
- **Buckets:** the staging and live buckets match the twin's object for object (key and SHA-256 of the bytes).
- **No duplicates:** no `(entity, legacy table, legacy id)` has two id-map rows, no legacy candidate has two contact promotions, and no `(legacy candidate, kind)` has two document promotions.
- **Checkpoints:** there is one doccopy checkpoint per doccopy run. The first chain's checkpoint staged the photo, as the twin's one does; the re-run's finds it `unchanged`.
- **Which runs a row names** (between journey): the staged photo row is create-only, so it still names the stopped chain's `doccheck` and `doccopy`. The promotion names the re-run's `docpromote` and the re-run's `doccopy`, the one it was given as accepted.
- **Third pass:** a third full chain reports nothing inserted, promoted, staged or updated in any receipt. Comparing every public table row for row as text, it changes only `legacy_document_copy_checkpoints` (one more checkpoint) and `legacy_import_last_write`. The live bucket is unchanged.
- **Receipts:** no receipt of any run, the stopped ones included, carries a name, address, phone, civil number, handle, company, store or area name, legacy uuid, document key or legacy text.

## Mutants (`packages/db/test/m6-chain-restart-mutations.mjs`)

Each mutant rewrites one built module in place. The named journey must fail by its own assertion with the pinned message (the #934 classifier), and the module is put back before the next. Every journey first passes alone, unmutated, with `# pass 1`.

| Mutant | Module | Journey | Fails on |
|---|---|---|---|
| the re-run skips a mode (recruit) | the suite's chain | between | `public.recruit_checklist_items` matches the twin row for row |
| a receipt names a person (the staff address) | CLI, staffwork counts | between | every receipt carries counts and codes only |
| recruit runs past a held writer lock | CLI, recruit | stuck | recruit ends the chain as expected |
| a failed run leaves a table out of `unconfirmed` | CLI, receipt | killed | every staff table is unconfirmed, in write order |
| a stored pay transfer is a conflict on a later pass | pay history store | stuck | payhistory exits 0 with status ok |
| a stored staff session counts as inserted again | work import store | killed | the third pass reports nothing inserted, promoted, staged or updated |

6 of 6 killed. Making the contact promotion's `pending()` list promoted people again is not killed. `promote` still checks `legacy_contact_promotions` for each person and skips them as `alreadyPromoted`, so the guard is layered and one mutant can't remove it.

The lifecycle is a renamed copy of `import-m4-contact-delta-mutations.mjs` (prefix `m6cr`, env `M6_CHAIN_RESTART_RUN`, `M6_CHAIN_RESTART_LEDGER` and `M6CR_MUT_*`). Cleanup is by positive ownership (`helpers/run-database-ledger.mjs`):
- the suite appends `INTENT <name>` before each CREATE and `CREATED <name>` once it commits;
- a sweep drops only the recorded databases that exist, after ending the run's backends and its `<prefix>admin` tag;
- `assertDisposableFixturePool` gates the target.

Its 32 controls cover interruption at five points, a copy killed mid-suite, another worker's databases, the ownership ledger, stalled probes and closes, nested copies, process identity, a failed sweep, and the kill window below.

Every deliberate kill goes through `quiesceGroup` from the same helper, as in the doc delta, doccopy and promote harnesses. That covers a suite child's timeout or stop, an owner's kill of a copy, and whatever still runs under the copy's scope, found by lineage. The kill first stops what it kills and waits until no `<prefix>admin` statement is running. While a database exists for an intent with no `CREATED` record, it lets the run go on for 25 ms so it can write the record. Without this, a kill between a CREATE's commit and its record leaves a database the sweep must refuse. A first CI run of this PR hit exactly that.

Five controls cover it:
- Two record-window controls hold the suite between commit and record with `M6_CHAIN_RESTART_RECORD_DELAY_MS`. One kills the harness's own suite child there, the other an owned copy. Both sweeps must end clean.
- A late-probe control: the quiesce has a 300 ms deadline and a 1.5 s probe. It must settle at the deadline, send nothing once the kill starts, and the owner must still clean up.
- The helper's two deadline self-checks.

A suite child is retired at its `exit`, not its `close`. Node reaps it at `exit`, and `close` can come much later while a process that inherited its stdio holds the pipes open. From `exit` on, its timer is cleared, a stop no longer reaches it, an in-flight quiesce finds no pid to signal, and no final SIGKILL is sent. A close that never comes is named and fails the run. A relayed nested copy's group is signalled only while its leader is the reported process and every live member carries that copy's token (its scope in `M6CR_MUT_LINEAGE`).

Two more controls cover this:
- Exit before close: a suite child whose detached grandchild keeps its pipes open is checked twice. In one case it exits before its timer would fire. In the other, an outside SIGKILL ends it while a quiesce's delayed probe is pending. Nothing may reach its pid after the exit. Against the earlier close-based retirement, each case fails by its own assertion.
- Owner token: on a fake process table, the group is signalled only when every member carries the token. A foreign member, an unreadable one, or no known scope sends nothing.

## Results (local, PostgreSQL 16)

- Suite: 3 of 3 pass, about 11 s.
- Mutation harness: 34 CONTROL lines (with the watch-failure and failed-spawn controls), every journey alone `# pass 1`, 6/6 mutants killed, about 2 min. Afterwards no `m6cr` database and no ledger directory is left.

## What this does not cover

- A stop inside every mode: only `staffwork` is stopped mid-write here. The per-mode restart suites (write, promote, doccopy, docpromote, recruit, staffwork, candidatework, payhistory) each stop their own mode.
- Legacy changing between the stopped chain and the re-run (M-7 deltas), and the dispose gate.
- A host or process crash, or anything on staging or against a legacy copy.

A failed record-window watch fails its run. The watch is awaited before the run settles, and its failure is part of the run's result, raised by the run's own cleanup (before, it went only to the stop's failure list, so a normally completing run with a failed watch passed). A watch-failure control (`*_MUT_FAIL_WATCH`) makes the watch fail at once on a normally completing run, and checks that the run fails naming it, which brings the harness to 33 CONTROL lines. A suite child that cannot be spawned at all is terminal at once (its error with no pid, or its close with no exit), so the watch stops and closes its client and `suiteChild` settles with the original spawn error. A failed-spawn control shows that within a 10 s bound (34 CONTROL lines). It calls `suiteChild` directly, so it covers the child and its watch settling, not the run's sweep; a child that never started creates nothing to sweep. The watch-failure control also checks that the child itself completed normally (exit 0, no signal, no error).

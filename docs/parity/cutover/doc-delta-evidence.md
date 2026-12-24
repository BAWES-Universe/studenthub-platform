# Documents: deltas and deletions between mirror generations (M-7, synthetic characterization)

This is synthetic evidence of what `m4 doccheck`, `m4 doccopy` and `m4 docpromote` do when legacy documents change after a complete promotion and a later refresh records a new mirror generation. A document's file can be replaced, its person can be archived or removed, or its file can move to another candidate. It is a characterization of the current CLI and M-2 document store, **not a change to them, not a rehearsal on staging and not release verification**. No legacy copy or bucket is read.

## What runs

1. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
2. **Named reviewer:** GPT Dot (#393).
3. **Real code paths:** every run is `main` from `tools/legacy-import/src/m4-cli.ts` with injected deps, in the operator's documented order: `doccheck`, then `doccopy` of that check (`M4_ACCEPTED_DOCCHECK`), then `docpromote` of that copy (`M4_ACCEPTED_DOCCOPY`, `M4_EXPECTED_STAGED`). A synthetic legacy reader answers only the CLI's own statements, and the mirror identity carries the generation the refresh report names. The target is `postgresTarget(db.own(url), ...)`. The promotion is `LegacyDocumentPromotion` over `PostgresDocumentPartitions` (packages/private-documents). The legacy, staging and live buckets are in memory and create-only. What a person sees is read through their own `CandidateDocuments` service (list, delivery link, download) over the same store and live bucket. The test changes no CLI code, no store and no migration.
4. **Database scope:** each journey runs in a database of its own (`helpers/isolated-import-database`, prefix `ddlt_<run>_` when the harness names a run in `DOC_DELTA_RUN`). It is created on the `DATABASE_URL` server, migrated and proven fresh before any write. Every CLI connection and the document store connect only through `own(url)`. The drop is registered the moment the database exists. This is no claim about the rest of the server.
5. **Shape of every journey:**
   - The people in the journey are linked to accounts, and generation 1 runs one complete cycle: every linked person's documents are promoted (or held, where the person uploaded their own first).
   - Legacy then changes, the refresh report and the mirror name a new generation, and the cycle runs again.
   - Promotion records, slots, staged rows, live objects (by digest) and what each person downloads are compared with generation 1.
   - No file carries a person, value, object name or bucket key, and no receipt carries a legacy id or a person.

## What the second generation does today

| Journey | Legacy change | Generation 2 |
| --- | --- | --- |
| `DOC_DELTA_REPLACED` | 0's photo object holds other bytes under the same name; 0's resume column names a new object with other bytes; 0's civil ID front column names a new object with the **same** bytes; 3 (who kept their own upload over the legacy photo, `personHeld`) has their legacy photo replaced. | doccheck admits all five again and doccopy stages legacy's new bytes in rows of the new generation. docpromote: nothing pending, nothing promoted, exit 3 `incomplete`, `sincePromoted {changed: 2, gone: 0}`. The private report names 0's photo and resume. The renamed front (same digest) and 3's held slot are not reported. Every promotion record, slot and live object is unchanged; none of the new bytes reaches the live bucket. |
| `DOC_DELTA_DELETED` | 1 is archived (`deleted = 1`); 2's row is gone from the mirror; 8 is unchanged. | doccheck: 2 candidates, 1 mapped, 1 admitted. Only 8's object is read again (once by doccheck, once by doccopy), and only 8's photo is staged. docpromote: exit 3 `incomplete`, `sincePromoted {changed: 0, gone: 3}`, naming 1's photo and 2's photo and resume. Every record stays `promoted`, every slot stays active, every live object is kept, and 1 and 2 still download the same documents. |
| `DOC_DELTA_OWNER` | Three moves. 4's civil ID front now sits on 5's row (5 had none) and 4's column is cleared. 7's resume now sits on 6's row, over 6's own promoted resume, and 7's column is cleared. 9's civil ID back is now also claimed by 10's row, while 9's column still names it. | doccheck admits 5's front and 6's new resume under their new owners' legacy ids, and holds 9's and 10's back as `document.sharedObject`. docpromote promotes the moved front into 5's empty slot (`promoted 1`), exit 3 `incomplete`, `sincePromoted {changed: 1, gone: 3}`: 6's resume changed; 4's front, 7's resume and 9's back gone. **4 and 5 now both hold a promoted record of the same civil ID front, and both download it from their own documents.** The live bucket gains a second copy of it. 6 keeps their own resume and 7 keeps the moved one; the twice-claimed back stays with 9 only. |
| `DOC_DELTA_RERUN` | After a replaced photo, an archived person and a moved front in one database, the whole cycle runs again on the same generation with fresh invocation names. | doccheck selects the same set; doccopy completes over the same staged set; docpromote promotes nothing, exits 3 and reports the same counts and the same documents. Every public table is unchanged row for row, clock columns included, **except `legacy_document_copy_checkpoints`**: it gains exactly one row, keyed by the new doccheck's invocation, whose entries are all `unchanged`, and it keeps every earlier row. Neither bucket gets a write. |

In every case docpromote never replaces or removes a promoted document, a slot or a live object; what legacy changed is counted in the receipt and named in the private report for disposition.

## Findings for the importer

1. **A document that moves to another person stays with the earlier owner, and is also promoted to the new one** (`DOC_DELTA_OWNER`). When a later refresh moves a file from one legacy candidate to another linked candidate with an empty slot, both people end up with the same document in their own documents (here a civil ID front). The earlier owner's copy is reported only as `gone`, which reads exactly like a cleared column, and nothing in the receipt or the report links it to the new owner's promotion. docpromote does not check whether a digest it promotes is already promoted to another person. If the move in legacy corrected a misattribution, the earlier owner keeps seeing another person's document until someone disposes of it. This is reported to the importer lane as a gap, not fixed here.
2. **Archived and removed people keep every promoted document live** (`DOC_DELTA_DELETED`). They are reported `gone` and left for disposition; nothing is withdrawn automatically.
3. **A rerun of doccopy under a new doccheck writes one checkpoint row** (`DOC_DELTA_RERUN`). It stages nothing again and writes no object; the new row's entries are all `unchanged`. Otherwise the rerun is a no-op row for row.
4. A person-held slot is never compared with legacy, so a replaced legacy file under it is not reported. That follows from `promotedDocuments` reading `outcome = 'promoted'` only.

## Mutation script

`packages/db/test/import-doc-delta-mutations.mjs` is a renamed copy of the signal-safe harness in `docpromote-restart-mutations.mjs` (itself the promote harness's): prefix `ddlt`, run env `DOC_DELTA_RUN`, control env `DOCDELTA_MUT_*`. Only the built modules, the suite, the journeys, the setup control and the mutants are its own. One change: the stalled-probe control's `full` mode runs the whole suite ten times over, because this suite takes a few seconds and one pass could end before the 8 s deadline on a fast host.

Cleanup takes positive ownership, never a prefix:
- The harness runs only against a disposable test target: the loopback binding attested in `TEST_DISPOSABLE_DATABASE_URL`, or the hosted Platform CI scratch service. This is the fixture reset's rule (`helpers/pay-aware-fixture-reset`).
- Before each CREATE, the suite appends `INTENT <name>` to its run's ledger (`DOC_DELTA_LEDGER`, a file in a directory the outermost harness makes). Right after the commit, it appends `CREATED <name>`.
- A sweep drops exactly the recorded, well-formed names of its own run, quoted as identifiers (`helpers/run-database-ledger.mjs`).
- Some entries are ambiguous: a name with no record, even under the run's own prefix; a malformed line; a record with no intent before it; or an intent whose database exists with no record that its CREATE committed. These are left untouched, and the sweep fails, naming each one. To find a name with no record, the sweep also lists the run's exact prefix (`starts_with`), but only to report what it finds; nothing is ever dropped on a prefix match.

Locally, the harness runs with `TEST_DISPOSABLE_DATABASE_URL` set to the scratch server's URL. A local run printed every CONTROL line: a failing setup is not counted as a kill; interruptions at write and at child exit 143 with modules restored and no database left; a copy killed mid-suite, an observation that throws and a probe that never answers are all cleaned up by the owner; a sweep drops only what its run's ledger records as created (an unrecorded database under the run's own prefix, an uncommitted intent, a record with no intent, a malformed line and another run's database all survive, and each ambiguous entry is reported) With an otherwise valid ledger, the recorded database is dropped, and an unrecorded one under the run's prefix is named in the error and survives; zombie-only process groups count as gone and uncertain reads as live; a stuck `end()` is torn down and a URL `query_timeout` does not override the cap; and a sweep that fails during an interruption is reported as failed (exit 1). Every journey passed alone, unmutated, and the whole suite passed again after the mutants.

A local run killed 9 of 9 mutants, each in the build only:

| Mutant | Module | Killed by |
| --- | --- | --- |
| a replaced file is not compared by its bytes | CLI | `DOC_DELTA_REPLACED` |
| a person-held slot is compared as if it were promoted | CLI | `DOC_DELTA_REPLACED` |
| a document legacy no longer selects is not reported | CLI | `DOC_DELTA_DELETED` |
| a run with changed or gone documents ends ok | CLI | `DOC_DELTA_REPLACED` |
| pending lists pairs already promoted | CLI | `DOC_DELTA_REPLACED` |
| an archived row's documents are selected | document mapper | `DOC_DELTA_DELETED` |
| an object two rows claim is selected for both | document mapper | `DOC_DELTA_OWNER` |
| a rerun copy counts its verified rows as staged | copy | `DOC_DELTA_RERUN` |
| the receipt names the gone documents' legacy ids | CLI | `DOC_DELTA_DELETED` |

## How to run

```
npm run build
DATABASE_URL=postgres://... node --test dist/packages/db/test/postgres-import-doc-delta.test.js
DATABASE_URL=postgres://... TEST_DISPOSABLE_DATABASE_URL="$DATABASE_URL" node packages/db/test/import-doc-delta-mutations.mjs
```

Synthetic data only. Never point `DATABASE_URL` at a shared or staging server: the harness creates and drops `ddlt_*` databases on it.

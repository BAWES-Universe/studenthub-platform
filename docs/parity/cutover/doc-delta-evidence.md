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
| `DOC_DELTA_OWNER` | Three moves. 4's civil ID front now sits on 5's row (5 had none) and 4's column is cleared. 7's resume now sits on 6's row, over 6's own promoted resume, and 7's column is cleared. 9's civil ID back is now also claimed by 10's row, while 9's column still names it. | doccheck admits 5's front and 6's new resume under their new owners' legacy ids, and holds 9's and 10's back as `document.sharedObject`. With the importer's fix (see Findings 1), docpromote holds the moved front (`promotedElsewhere 1`, `promoted 0`) because the same file is already promoted to 4, exit 3 `incomplete`, `sincePromoted {changed: 1, gone: 1, moved: 2}`: 6's resume changed; 9's back gone; 4's front and 7's resume moved, the private report naming, by group, the legacy ids that now select each (5 and 6). No second promotion record, no slot for 5 and no second live copy. Only 4 can download the front. 6 keeps their own resume and 7 keeps theirs; the twice-claimed back stays with 9 only. |
| `DOC_DELTA_TWIN` | Generation 1: 4 and 5 name two different objects holding identical bytes (a photo). Generation 2: 5's column is cleared. | Generation 1: doccheck holds nothing (the objects differ), but docpromote holds both pairs (`promotedElsewhere 2`, `promoted 0`), exit 3: no record, no slot, no live object. Generation 2: promoted to 4 only, exit 0. |
| `DOC_DELTA_RELINK` | Generation 1 promotes 4's photo to 4's person. Then 4 is relinked to another person (14's principal); the same accepted copy is promoted again. | docpromote holds the pair for the new person before any staged read (`promotedElsewhere 1`, `promoted 0`), exit 3 `incomplete`, `sincePromoted {changed: 0, gone: 0, moved: 1}`; the private report names 4's photo as moved, to the group `[4]` (the same legacy id, now linked to someone else). No second record; only the earlier person downloads it. |
| `DOC_DELTA_REFILL` | Generation 1 promotes 5's photo to 5's person. In generation 2, 5's photo sits on 6's row and 5's row names a new photo. | 6's pair is held (`promotedElsewhere 1`), and 5's new photo is not promoted over 5's promoted one. Exit 3 `incomplete`, `sincePromoted {changed: 1, gone: 0, moved: 1}`. The private report names 5's photo as changed and as moved, to the group `[6]`. No second record. |
| `DOC_DELTA_RELINK_TWIN` | Generation 1 promotes 4's photo to 4's person. The platform then relinks candidate 4 to 14's principal, and generation 2 adds an unrelated candidate 5 naming a second object with the same bytes. | Neither pair is promoted, exit 3 `incomplete`, `sincePromoted {changed: 0, gone: 0, moved: 1}`. The private report names 4's photo as moved to the group `[4]` only: 5's selection of the same digest is not named as its destination. No second record. |
| `DOC_DELTA_RELINK_REPLACED` | Generation 1 promotes 4's photo to 4's person. The platform then relinks candidate 4 to 14's principal, and generation 2 names a new photo on 4's row. | Exit 3 `incomplete`, `sincePromoted {changed: 1, gone: 0, moved: 1}`. The private report names 4's photo as changed (other bytes) and as moved, to the group `[4]` (its own legacy id), so the ownership change is reported apart from the content change. 4's person keeps the earlier file. |
| `DOC_DELTA_SWAP` | Generation 1 promotes 4's and 5's own photos. Then the platform swaps their links (4's candidate to 5's person and back); the same accepted copy is promoted again. | Both people already hold a photo, so nothing is pending or read (`handled 0`). Exit 3 `incomplete`, `sincePromoted {changed: 0, gone: 0, moved: 2}`. The private report names both earlier copies as moved, each to its own legacy id. No new record. |
| `DOC_DELTA_INELIGIBLE` | Generation 1 promotes 4's photo to 4's person. Then 4 is relinked to a principal whose id the document store cannot own. | That pair is settled `ineligible` from the id alone, with no staged read (`ineligible 1`, `promotedElsewhere 0`, `complete: true`). The run is exit 3 only because the earlier copy is reported `moved`. No new record. |
| `DOC_DELTA_HANDOFF` | The twin world of `DOC_DELTA_TWIN`, then the promotion step called directly for both people, as a run that lost the writer lock and its successor would call it past their CLI checks. Another session holds the digest's lock first. | The first promotion waits on the digest's lock. Once it is released, one person gets the file (`promoted`) and the other is answered `promotedElsewhere`, with nothing recorded for them; a retry is answered the same. |
| `DOC_DELTA_RERUN` | After a replaced photo, an archived person and a moved front in one database, the whole cycle runs again on the same generation with fresh invocation names. | doccheck selects the same set; doccopy completes over the same staged set; docpromote promotes nothing, exits 3 and reports the same counts and the same documents. Every public table is unchanged row for row, clock columns included, **except `legacy_document_copy_checkpoints`**: it gains exactly one row, keyed by the new doccheck's invocation, whose entries are all `unchanged`, and it keeps every earlier row. Neither bucket gets a write. |

In every case docpromote never replaces or removes a promoted document, a slot or a live object; what legacy changed is counted in the receipt and named in the private report for disposition.

## Findings for the importer

1. **A document that moves to another person stays with the earlier owner, and is also promoted to the new one** (`DOC_DELTA_OWNER`). When a later refresh moves a file from one legacy candidate to another linked candidate with an empty slot, both people end up with the same document in their own documents (here a civil ID front). The earlier owner's copy is reported only as `gone`, which reads exactly like a cleared column, and nothing in the receipt or the report links it to the new owner's promotion. docpromote does not check whether a digest it promotes is already promoted to another person. If the move in legacy corrected a misattribution, the earlier owner keeps seeing another person's document until someone disposes of it. Reported to the importer lane as a gap. **Fixed by the importer in the same PR as this evidence's update:** before the walk, under the writer lock, docpromote reads every promoted file by digest. A staged pair whose file is already promoted to another legacy candidate, or that the same selection also names under another legacy id, is held as `promotedElsewhere` (not settled, so the run is incomplete) and never handed to the promotion. After the walk, a promoted document no longer selected for its legacy id whose file is now selected under another legacy id is reported as `moved` (receipt: count; private report: legacy id, kind and `to`, an index into `movedTo`, which lists each destination group of legacy ids once). The ownership checks use membership and set size only, so a large shared-digest bucket costs the same per pair; a unit test runs a 25,000-owner fan-out plus 25,000 gone entries, not `gone`. Which person should keep it is a disposition; nothing is withdrawn automatically.
   After CodeRabbit's review of that fix (#1204, review 6493031176), three more parts: the CLI also holds a file already promoted to another **person** under the same legacy id (legacy relinked the candidate) and reports the earlier copy `moved` (`DOC_DELTA_RELINK`); a held pair spends no document budget, so a re-run stopped by `M4_DOCPROMOTE_MAX_DOCS` still reaches the pairs after it (unit test), while the `M4_DOCPROMOTE_MAX_MS` deadline is checked first and still applies to held pairs; and the promotion step enforces one file, one person at its own commit, under a transaction advisory lock keyed by the digest with an index probe on `legacy_document_promotions` (migration 0666), so a run that lost the writer lock cannot race its successor past the CLI's check (`DOC_DELTA_HANDOFF`).
   After CodeRabbit's review 6496383560 on #1204, two more reporting cases (neither let a second person receive a file), and one guard:
   - A relink is now read from the candidate's current link, not only from a walked hold. `promotedDocuments` returns each promotion's current `legacy_account_links` person; a promoted file whose candidate is linked to someone else is reported `moved` even when that person's slot is already filled and nothing is pending (`DOC_DELTA_SWAP`). An unlinked candidate is not reported moved; unlink-only stays an open item.
   - A promoted file whose old slot was refilled with other bytes, while the file itself is now selected under another legacy id, is reported both `changed` and `moved` (`DOC_DELTA_REFILL`). Before this, it was only `changed`.
   - A promoted file whose candidate is now linked to another person while its slot holds other bytes is reported both `changed` and `moved`, to its own legacy id (`DOC_DELTA_RELINK_REPLACED`, CodeRabbit on train 69 #1228). Before this, it was only `changed`.
   - A relinked candidate's unchanged file is reported `moved` to that candidate alone. Before this, its destination group was every legacy id selecting the digest, so an unrelated candidate holding the same bytes was named too (`DOC_DELTA_RELINK_TWIN`, CodeRabbit review 6506287121 on train 69 #1229).
   - The promotion step's digest-lock probe only sees a promotion committed during its wait under READ COMMITTED. A successor whose promotion session defaults to REPEATABLE READ or SERIALIZABLE now fails closed: nothing is promoted or recorded. Covered by a PROMO-08 test in `legacy-promotion.test.mjs` and its mutant (11 of 11 promotion mutants).
   - CodeRabbit review 6497314246 on #1204: a principal the store cannot own (the store's `ineligible`) was held as `promotedElsewhere` before it reached the store, so it stayed open on every run. The CLI now settles it `ineligible` from the id alone, before the ownership check, using the store's own `ownablePrincipal` (`DOC_DELTA_INELIGIBLE`).
2. **Archived and removed people keep every promoted document live** (`DOC_DELTA_DELETED`). They are reported `gone` and left for disposition; nothing is withdrawn automatically.
3. **A rerun of doccopy under a new doccheck writes one checkpoint row** (`DOC_DELTA_RERUN`). It stages nothing again and writes no object; the new row's entries are all `unchanged`. Otherwise the rerun is a no-op row for row.
4. A person-held slot is never compared with legacy, so a replaced legacy file under it is not reported. That follows from `promotedDocuments` reading `outcome = 'promoted'` only.

## Mutation script

`packages/db/test/import-doc-delta-mutations.mjs` is a renamed copy of the signal-safe harness in `docpromote-restart-mutations.mjs` (itself the promote harness's): prefix `ddlt`, run env `DOC_DELTA_RUN`, control env `DOCDELTA_MUT_*`. Only the built modules, the suite, the journeys, the setup control and the mutants are its own. One change: the stalled-probe control's `full` mode runs the whole suite ten times over, because this suite takes a few seconds and one pass could end before the 8 s deadline on a fast host.

Cleanup takes positive ownership, never a prefix:
- The harness runs only against a disposable test target: the loopback binding attested in `TEST_DISPOSABLE_DATABASE_URL`, or the hosted Platform CI scratch service. This is the fixture reset's rule (`helpers/pay-aware-fixture-reset`).
- Before each CREATE, the suite appends `INTENT <name>` to its run's ledger (`DOC_DELTA_LEDGER`, a file in a directory the outermost harness makes). Right after the commit, it appends `CREATED <name>`.
- A sweep drops exactly the recorded, well-formed names of its own run, quoted as identifiers (`helpers/run-database-ledger.mjs`).
- Some entries are ambiguous: a name with no record, even under the run's own prefix; a malformed line; a record with no intent before it; or an intent whose database exists with no record that its CREATE committed. These are left untouched, and the sweep fails, naming each one. To find a name with no record, the sweep also lists the run's exact prefix (`starts_with`), but only to report what it finds; nothing is ever dropped on a prefix match. The suite's admin connection, which sends each CREATE, carries the tag `<prefix>admin` from the moment it connects, so the sweep first ends any backend with that tag, even one whose CREATE does not show in `pg_stat_activity` yet. The ledger directory is removed only after a clean end; otherwise it is kept and its path printed.

An owner that kills a copy on purpose (its deadline, the mid-suite watch, a stop) first pauses the copy's process group (SIGSTOP). It waits until no backend with the copy's admin tag is still running a statement, and lets the copy run for 25 ms at a time until each committed CREATE has its record. Only then does it send SIGKILL (`quiesceGroup` in the helper). When that quiesce succeeds, the kill cannot land between a CREATE's commit and its record. The owner never ends a CREATE in flight, because that could cut off the very acknowledgement the run needs to write its record. The quiesce has its own deadline: it lets the group run only when it can stop it again before that deadline, and once the deadline passes it sends no further signal. When the quiesce fails or expires, the owner still sends SIGKILL. That kill can land in the window, and the case goes to the operator handoff below. A run's own suite child at its timeout goes through the same quiesce before its kill.

**Operator handoff.** Some cases are still left to a person: a CREATE that committed while its run never received the acknowledgement (its connection was lost, or the run died outside any owner's control), and a deliberate kill that followed a quiesce that failed or passed its deadline. The sweep cannot prove that database is the run's, so it leaves it untouched. The sweep fails with `<name> has no record that its CREATE committed, so it is left untouched (operator: …)`, and the harness keeps the ledger directory and prints its path (`LEDGERS KEPT <dir>`). To clear it, check that no run is still creating that name (its harness has exited and no session runs its CREATE), then drop it by that exact name. Never drop by prefix.

Locally, the harness runs with `TEST_DISPOSABLE_DATABASE_URL` set to the scratch server's URL. A local run printed every CONTROL line: a failing setup is not counted as a kill; interruptions at write and at child exit 143 with modules restored and no database left; a copy killed mid-suite, an observation that throws and a probe that never answers are all cleaned up by the owner; a sweep drops only what its run's ledger records as created (an unrecorded database under the run's own prefix, an uncommitted intent, a record with no intent, a malformed line and another run's database all survive, and each ambiguous entry is reported) With an otherwise valid ledger, the recorded database is dropped, and an unrecorded one under the run's prefix is named in the error and survives; zombie-only process groups, and tasks the kernel is releasing (state `X`), count as gone and uncertain reads as live; a stuck `end()` is torn down and a URL `query_timeout` does not override the cap; and a sweep that fails during an interruption is reported as failed (exit 1). Every journey passed alone, unmutated, and the whole suite passed again after the mutants.

A local run killed 25 of 25 mutants, each in the build only:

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
| an unownable principal is held open instead of settled ineligible | CLI | `DOC_DELTA_INELIGIBLE` |
| a relink with nothing held is not reported | CLI | `DOC_DELTA_SWAP` |
| the candidates' current links are not read | CLI | `DOC_DELTA_SWAP` |
| a refilled slot's moved file is reported only as changed | CLI | `DOC_DELTA_REFILL` |
| a relinked candidate's replaced file is reported only as changed | CLI | `DOC_DELTA_RELINK_REPLACED` |
| a relinked candidate's unchanged file is reported to every selection of its digest | CLI | `DOC_DELTA_RELINK_TWIN` |
| the CLI does not hold a file already promoted elsewhere | CLI | `DOC_DELTA_RELINK` |
| the promoted files are not read before the walk | CLI | `DOC_DELTA_RELINK` |
| the CLI compares legacy ids only, not people | CLI | `DOC_DELTA_RELINK` |
| a relinked candidate's earlier copy is not reported | CLI | `DOC_DELTA_RELINK` |
| the promotion step takes no digest lock | promotion | `DOC_DELTA_HANDOFF` |
| the promotion step promotes a file another person has | promotion | `DOC_DELTA_HANDOFF` |
| the selection's own twins are not compared | CLI | `DOC_DELTA_TWIN` |
| a bucket holding this id and others counts as this id's own | CLI | `DOC_DELTA_TWIN` |
| a moved copy is reported as gone | CLI | `DOC_DELTA_OWNER` |
| a moved copy's destination group is empty | CLI | `DOC_DELTA_OWNER` |

## How to run

```
npm run build
DATABASE_URL=postgres://... node --test dist/packages/db/test/postgres-import-doc-delta.test.js
DATABASE_URL=postgres://... TEST_DISPOSABLE_DATABASE_URL="$DATABASE_URL" node packages/db/test/import-doc-delta-mutations.mjs
```

Synthetic data only. Never point `DATABASE_URL` at a shared or staging server: the harness creates and drops `ddlt_*` databases on it.

## Process ownership (carried from the recruit CLI restart harness)

The harness's owner and stop handler follow the recruit CLI restart harness (`recruit-cli-restart-mutations.mjs`):

- **Retirement and identity.** A suite child is retired at its `exit`, and its `close` only collects output, bounded to 30 s. A copy carries an owner token in its environment (`DOCDELTA_MUT_OWNER`). Once its leader has exited, its group is signalled only while every live member carries that token.
- **Quiesce before every kill.** Every kill is preceded by a quiesce that really paused the group. A quiesce that could pause nothing is followed by a fresh one before any kill. The quiesce ends as soon as the group is gone (`until`), and a failed quiesce fails the run.
- **Self-check sleepers.** They are owned. A copy announces them (`SLEEPER`), and its owner adopts and ends them.
- **Fixtures.** Ownership fixtures are announced (`FIXTURE`, `FIXTUREAPP`). Every drop waits until no backend carries the fixtures' tag, and a drain that cannot be verified names the tag and every fixture.
- **Run registration.** A copy waits until its owner acknowledges each run (`ACK <run>` on its stdin, bounded) before the run starts, so no CREATE starts before the owner's quiesce and sweep know the run.
- **Bounded waits.** The owner's close watch, its readiness waits and its fixture waits are all bounded. A `beforeExit` guard fails a run that ends with work unsettled.
- **Expected failures.** Controls take their own expected failures off the stop record, and never once a stop is under way.

Each rule has a control. A full local run printed 32 CONTROL lines with every mutant killed.

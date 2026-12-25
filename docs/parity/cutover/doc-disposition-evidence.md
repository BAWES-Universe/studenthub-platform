# Documents: what an operator can dispose of today (M-7, synthetic characterization)

This is synthetic evidence of what the operator CLI offers today for the three findings that `docs/parity/cutover/doc-delta-evidence.md` leaves open after #1204 (findings 2 to 4): archived and removed people who keep promoted documents, the checkpoint row a later doccopy adds, and slots a person filled first. It is a characterization of `m4 doccheck`, `doccopy`, `docpromote` and `dispose` as they are on `main`, **not a change to them, not a rehearsal on staging and not release verification**. No legacy copy or bucket is read.

## What runs

1. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
2. **Named reviewer:** GPT Dot (#393).
3. **Real code paths:** every run is `main` from `tools/legacy-import/src/m4-cli.ts` with injected deps, in the operator's documented order (doccheck, doccopy of that check, docpromote of that copy). `m4 dispose` is run through the same CLI, and its input parser (`parseDispositionInput`, `tools/legacy-import/src/m4-dispose.ts`) is called directly. The legacy reader, the legacy, staging and live buckets, the promotion and the person's own document service are set up as in `postgres-import-doc-delta`. The test changes no CLI code, no store and no migration.
4. **Database scope:** each journey runs in a database of its own (`helpers/isolated-import-database`, prefix `ddsp_<run>_` when the harness names a run in `DOC_DISPOSITION_RUN`). It is created, migrated and proven fresh before any write. Every CLI connection and the document store connect only through `own(url)`, and the drop is registered the moment the database exists.
5. **Leaks:** no file carries a person, value, object name or bucket key, and no receipt carries a legacy id or a person.

## What happens today

| Journey | Finding | Result |
| --- | --- | --- |
| `DOC_DISP_GONE` | 2: archived and removed people keep promoted documents live | Generation 2 archives 1 and removes 2's row. Two runs in a row report `sincePromoted {changed: 0, gone: 3}` and end `incomplete` (exit 3). `m4 dispose`, given that docpromote's invocation as the write to cover, refuses with `dispositionWrite` (exit 2) and changes no row. The disposition input accepts no document finding: a `docpromote` mode, a `gone` bucket and a document `kind` are each refused. In generation 3, legacy unarchives 1 and brings 2's row back with the same files. docpromote then ends `ok` (exit 0), handles nothing, and the promotion records are still those of generation 1. In generation 4, 2's photo comes back with other bytes. It is reported `changed` (exit 3), and 2 still downloads the generation 1 photo. |
| `DOC_DISP_COPIES` | 3: a doccopy under a new doccheck adds a checkpoint row | Three more doccheck and doccopy pairs on generation 2 each add exactly one checkpoint row, and every entry in those rows is `unchanged`. A replay of the last copy resumes from its own checkpoint and adds no row. No staging or live object is written. docpromote still accepts the first copy of generation 2 as a no-op. Person 9 is linked after legacy replaced 9's photo in generation 2. docpromote with generation 1's copy is then refused `generationMismatch` (exit 2) before any staged read: nothing is promoted and 9 has no document. Under another refresh lock file than the one the last ok refresh recorded, the current copy is refused `lockMismatch` (exit 2), and nothing is promoted. The generation 2 copy then promotes 9's current photo, which 9 downloads. (Before the importer's fix, the generation 1 copy ended `ok` and gave 9 the replaced photo.) |
| `DOC_DISP_MIDWALK` | the importer's fix, continued | 0 and 9 are linked and generation 1 is checked and copied. Right after docpromote's first promotion (0's photo), legacy replaces 9's photo and a refresh records generation 2. The walk stops before 9's pair: exit 1 `failed`, `m4.generationChanged`, one promotion record (0's), and 9 has no document. The generation 1 copy is refused `generationMismatch` from then on. |
| `DOC_DISP_HELD` | 4: a person-held slot is never compared | 3 uploads their own photo before generation 1, so the slot is `personHeld`, then uploads a newer one. 8's photo is promoted, then 8 replaces it with their own upload. In generation 2 legacy replaces both photos: only 8's is counted `changed`, and nothing is promoted. In generation 3 legacy clears 3's photo: it is still not reported. The records stay those of generation 1, each person downloads their own latest upload, and none of legacy's new bytes reaches the live bucket. |

## Findings for the importer

1. **No document finding can be disposed of.** v1 of `m4 dispose` covers only `stale.candidate_contact` of an incomplete `m4 write`. A docpromote that reports `gone` or `changed` stays `incomplete` on every run, and no operator input can change that. The only way back to an ok docpromote is legacy itself: the person unarchived or the row restored with the same file. This matches M7-DISPOSITIONS.md, where changed documents are not eligible. Gone documents of archived or removed people are not named there and would need their own eligibility, downstream effect and tests.
2. **docpromote takes an earlier generation's copy.** docpromote checks that the accepted copy, its doccheck and its staged rows agree with each other. It does not check that their generation is the mirror's current one. Run against an old copy after a refresh, it ends `ok`, reports nothing, and promotes bytes that legacy has since replaced to a person linked in between. The next run on the current copy reports the change, but by then the person already has the old file. Reported to the importer lane as a gap. **Fixed by the importer:** under the writer lock, docpromote now takes the shared refresh lock and holds it for the whole run. It refuses `refreshNotOk` without an ok refresh report and `generationMismatch` when the accepted copy's generation is not the refresh's current one, before any staged read, and it rereads the report before each promotion: a generation recorded mid-walk stops the walk before the next pair with `m4.generationChanged` (GPT FAIL 6493572945 on #1212 asked for the boundary to hold throughout). `DOC_DISP_COPIES` pins the refusal and `DOC_DISP_MIDWALK` the mid-walk stop. docpromote also refuses `lockMismatch` when the refresh lock it holds is not the one the last ok refresh took, the check doccopy makes through its mirror binding (CodeRabbit on train 69 #1228).
3. **Later copies add one checkpoint row each and nothing else.** No disposition is needed: the rows are bookkeeping, all `unchanged`, and no object is written. They grow by one per doccheck of the same generation.
4. **A person-held slot is final.** Legacy changes under it are never reported or promoted, so no disposition is needed. A person who replaced a promoted document with their own upload is still reported `changed` when legacy later replaces the original. That finding needs no action for the person, whose own upload stays, but it keeps docpromote `incomplete` with no disposition route.

## Mutation script

`packages/db/test/import-doc-disposition-mutations.mjs` is a renamed copy of the signal-safe harness in `import-doc-delta-mutations.mjs`: prefix `ddsp`, run env `DOC_DISPOSITION_RUN`, control env `DOCDISP_MUT_*`. Only the built modules, the suite, the journeys, the setup control and the mutants are its own.

Cleanup takes positive ownership, never a prefix:
- The harness runs only against a disposable test target: the loopback binding attested in `TEST_DISPOSABLE_DATABASE_URL`, or the hosted Platform CI scratch service. This is the fixture reset's rule (`helpers/pay-aware-fixture-reset`).
- Before each CREATE, the suite appends `INTENT <name>` to its run's ledger (`DOC_DISPOSITION_LEDGER`, a file in a directory the outermost harness makes). Right after the commit, it appends `CREATED <name>`.
- A sweep drops exactly the recorded, well-formed names of its own run, quoted as identifiers.
- Some entries are ambiguous: a name with no record, even under the run's own prefix; a malformed line; a record with no intent before it; or an intent whose database exists with no record that its CREATE committed. These are left untouched, and the sweep fails, naming each one. To find a name with no record, the sweep also lists the run's exact prefix (`starts_with`), but only to report what it finds; nothing is ever dropped on a prefix match. The suite's admin connection, which sends each CREATE, carries the tag `<prefix>admin` from the moment it connects, so the sweep first ends any backend with that tag, even one whose CREATE does not show in `pg_stat_activity` yet. The ledger directory is removed only after a clean end; otherwise it is kept and its path printed (CodeRabbit on train 69 #1228).

An owner that kills a copy on purpose (its deadline, the mid-suite watch, a stop) first pauses the copy's process group (SIGSTOP). It waits until no backend with the copy's admin tag is still running a statement, and lets the copy run for 25 ms at a time until each committed CREATE has its record. Only then does it send SIGKILL (`quiesceGroup` in the helper). When that quiesce succeeds, the kill cannot land between a CREATE's commit and its record. The owner never ends a CREATE in flight, because that could cut off the very acknowledgement the run needs to write its record. The quiesce has its own deadline: it lets the group run only when it can stop it again before that deadline, and once the deadline passes it sends no further signal. When the quiesce fails or expires, the owner still sends SIGKILL. That kill can land in the window, and the case goes to the operator handoff below. A run's own suite child at its timeout goes through the same quiesce before its kill. (Brought over from the delta harness after a local run here hit the record window: CodeRabbit on train 69 #1228.)

**Operator handoff.** Some cases are still left to a person: a CREATE that committed while its run never received the acknowledgement (its connection was lost, or the run died outside any owner's control), and a deliberate kill that followed a quiesce that failed or passed its deadline. The sweep cannot prove that database is the run's, so it leaves it untouched. The sweep fails with `<name> has no record that its CREATE committed, so it is left untouched (operator: …)`, and the harness keeps the ledger directory and prints its path (`LEDGERS KEPT <dir>`). To clear it, check that no run is still creating that name (its harness has exited and no session runs its CREATE), then drop it by that exact name. Never drop by prefix.

Locally, the harness runs with `TEST_DISPOSABLE_DATABASE_URL` set to the scratch server's URL. A local run printed every CONTROL line:
- a failing setup is not counted as a kill;
- interruptions at write and at child exit 143, with the modules restored and no database left;
- a copy killed mid-suite, an observation that throws and a probe that never answers are each cleaned up by the owner;
- a sweep drops only what its run's ledger records as created; an unrecorded database under the run's own prefix, an uncommitted intent, a record with no intent, a malformed line and another run's database all survive, and each ambiguous entry is reported. With an otherwise valid ledger, the recorded database is dropped, and an unrecorded one under the run's prefix is named in the error and survives;
- process-group state fails closed;
- a stuck `end()` is torn down, and a URL `query_timeout` does not override the harness cap;
- a sweep that fails during an interruption is reported as failed (exit 1).
- a kill between a CREATE's commit and its record, by the owner of a copy and by a run's own timeout path (`DOC_DISPOSITION_RECORD_DELAY_MS` holds the suite in that window): the record is written first and the sweep is clean;
- `quiesceGroup` past its deadline and near it, and a quiesce whose probe answers after its deadline: it settles at the deadline and sends nothing after the reap begins.
- a child that exits during a delayed quiesce probe: the quiesce ends at the exit (`until`) and sends nothing after it, and a run reports its child closed only once the kill path has settled;
- signals go only to this harness's own groups: every process it starts carries its token (`DOCDISP_MUT_OWNER_TOKENS`), every member of a group is checked for it before any signal, and a foreign, a gone and an unknown group get nothing (GPT FAIL 6506068745).
- cleanup is exit-aware: a control's child or group is signalled only while it is live and ours, never after it exited (its pid may be reused); the quiesce self-checks and the early-exit and foreign-group controls are tracked, so a stop waits for their sleepers to end, and none starts once the harness is stopping; the tagged admin backend is asserted gone while its client is still open, so the sweep is what ended it (CodeRabbit review 6506287121 on train 69 #1229).
- a suite child is retired at its exit, not at its output's close: a close that does not come within 30 s of the exit settles the run anyway, named `unclosed`, and fails it after the sweep. Control: a child whose detached grandchild holds its pipes 3 s after it exits settles at a 500 ms bound with nothing signalled (GPT FAIL 6507252170). A second control kills the child from outside during an in-flight quiesce with its pipes held: nothing is signalled after the exit and the output is still collected. 19 controls.

Every journey passed alone, unmutated, and the whole suite passed again after the mutants.

A local run killed 13 of 13 mutants, each in the build only:

| Mutant | Module | Killed by |
| --- | --- | --- |
| a document legacy no longer selects is not reported | CLI | `DOC_DISP_GONE` |
| a run with gone documents ends ok | CLI | `DOC_DISP_GONE` |
| the disposition input takes any bucket | dispositions | `DOC_DISP_GONE` |
| the disposition input takes any mode | dispositions | `DOC_DISP_GONE` |
| the disposition input takes a document kind | dispositions | `DOC_DISP_GONE` |
| a later copy counts its verified rows as staged | copy | `DOC_DISP_COPIES` |
| a copy of an earlier generation is promoted | CLI | `DOC_DISP_COPIES` |
| docpromote holds any refresh lock | CLI | `DOC_DISP_COPIES` |
| the generation is checked only at admission | CLI | `DOC_DISP_MIDWALK` |
| pending lists pairs already promoted | CLI | `DOC_DISP_COPIES` |
| a person-held slot is compared as if it were promoted | CLI | `DOC_DISP_HELD` |
| a replaced file is not compared by its bytes | CLI | `DOC_DISP_HELD` |
| the receipt names the gone documents' legacy ids | CLI | `DOC_DISP_GONE` |

## How to run

```
npm run build
DATABASE_URL=postgres://... node --test dist/packages/db/test/postgres-import-doc-disposition.test.js
DATABASE_URL=postgres://... TEST_DISPOSABLE_DATABASE_URL="$DATABASE_URL" node packages/db/test/import-doc-disposition-mutations.mjs
```

Synthetic data only. Never point `DATABASE_URL` at a shared or staging server: the harness creates and drops `ddsp_*` databases on it.

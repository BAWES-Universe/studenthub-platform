# Account link churn across the import modes (M-7, synthetic characterization)

This is synthetic evidence of what each import mode that finds its person through an account link does when staff change that link. The modes are `m4 promote` (contacts), `m4 docpromote`, `m4 candidatework`, `m4 payhistory` and `m4 recruit`. It characterizes the current CLI and its stores. It is **not a change to them, not a rehearsal on staging and not release verification**. No legacy copy or bucket is read.

## What runs

1. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
2. **Named reviewer:** GPT Dot (#393).
3. **Real code paths:**
   - Every run is `main` from `tools/legacy-import/src/m4-cli.ts` with injected deps.
   - A synthetic legacy reader answers only the CLI's own statements. The target is `postgresTarget(db.own(url), ...)`.
   - promote and docpromote run after plan, keycheck and write (`M4_ACCEPTED_WRITE`, `M4_EXPECTED_PLAN`), and after doccheck and doccopy (`M4_ACCEPTED_DOCCOPY`, `M4_EXPECTED_STAGED`). The document promotion is `LegacyDocumentPromotion` over `PostgresDocumentPartitions`, with in-memory buckets.
   - The history modes use the fixtures of `postgres-import-delta-deletion` (candidatework, payhistory) and `postgres-import-delta-deletion-recruit` (recruit).
   - Staff change links with `PostgresLegacyLinkStore.unlink` and `.link`, the store the staff screen uses, so every change also writes its link event.
   - The test changes no CLI code, no store and no migration.
4. **Database scope:**
   - Each case runs in a database of its own (`helpers/isolated-import-database`, prefix `lchn_<run>_`, where `<run>` is `LINK_CHURN_RUN` or `local`).
   - The database is created on the `DATABASE_URL` server, migrated, and proven fresh before any write: it has no principal, link or import target.
   - Every CLI connection goes only through `own(url)`, and the drop is registered as soon as the database exists.
   - This makes no claim about the rest of the server.
5. **Shape of every case:** legacy candidate C is linked to principal P; P2 is another principal with no link.
   - **RELINK:** after a complete first run, staff unlink C from P and link it to P2. The mode then runs again.
   - **UNLINK:** after a complete first run, staff unlink C and link no one. The mode then runs again.
   - **MIDRUN:** inside the first run, staff move C from P to P2 after the mode's own link read and before its write. The wrapped read is `candidateLinks()` (candidatework, payhistory), `recruitMaps().people` (recruit), `promoter().pending` (promote) or `pendingDocPromotions` (docpromote). The mode then runs again.
   - In every case, one more run follows the rerun. It must change no row in any public table, and a history mode must publish the same counts again.
   - Each case pins: the exits of all three runs; the rerun's counts (non-zero numbers and false flags only); the refs the rerun's private report names (history modes); every person-bound row by principal after the first run and after the rerun; and the tables the rerun changed.
   - No receipt carries a principal, a legacy candidate id or a legacy ref.

## What each mode does today

| Mode | RELINK (C moved from P to P2 after the import) | UNLINK (C unlinked after the import) | MIDRUN (C moved between the link read and the write) |
| --- | --- | --- | --- |
| candidatework | History stays on P; nothing is imported for P2. The placement is a conflict; sessions and decisions are held (`placement_not_accepted`). Exit 3 on every run. | History stays on P. The placement is `extra`; sessions and decisions are held `no_person`. Exit 3 on every run. | Safe (since the importer's write-time recheck): the work store rereads the person's link `FOR SHARE` in the transaction that writes each placement, session and decision, so the first run refuses C's rows as `linkChanged`, writes nothing of C's to P and **exits 3** (`incomplete`). The rerun imports C's history to P2 and ends 0 `ok`. Before the fix C's history was written to P, and only the same run's legacy totals read-back held the run (exit 3). |
| payhistory | History stays on P; nothing is imported for P2. All 3 transfers are conflicts and all 4 lines `changed`. Exit 3 on every run. | History stays on P. All 3 transfers and 4 lines are `extra`, and all lines are held `no_person`. Exit 3 on every run. | Safe (since the importer's write-time recheck): the store rereads each line's link `FOR SHARE` in its write transaction, so the first run refuses all 3 transfers as `linkChanged`, writes nothing and **exits 3**. The rerun imports C's history to P2 and ends 0 `ok`. Before the fix this was a **GAP**: C's pay history went to P and the run ended 0 `ok`. |
| recruit | History stays on P; nothing is imported for P2. The moved person's suggestion, invitation, application and interest are conflicts and `changed`; the story and interview below them are held. Exit 3 on every run. | History stays on P. The moved person's rows are held `no_person`. Exit 3 on every run. | **Safe (fixed):** the people map is read `FOR SHARE` in a transaction held until the run ends, so the relink waits for the run. C's rows are written to P under the link the run read, and the run ends 0 `ok`. The next run reports them, as after a relink. |
| promote (contacts) | P keeps C's phone, handle and civil ID, and the rerun reports P's promotion as `moved` (`contactsSincePromoted {moved: 1}`). It records a promotion for P2 with every value `taken` (by P), so P2 gets nothing. Exit 3 on every rerun. | P keeps C's phone, handle and civil ID, and the rerun reports P's promotion as `unlinked` (`contactsSincePromoted {unlinked: 1}`): the candidate is linked to nobody. Exit 3 on every rerun. | Safe: the promotion rechecks the link `FOR SHARE` and skips P as `notLinked`. P2, linked meanwhile, is promoted later in the same walk. Exit 0. |
| docpromote | P keeps its promoted copy of C's photo, and the rerun reports it as `moved` (`sincePromoted {moved: 1}`). P2's pair is held as `promotedElsewhere`, so P2 gets nothing and no second person gets the file. Exit 3 on every rerun. | P keeps its promoted copy of C's photo, and the rerun reports it as `unlinked` (`sincePromoted {unlinked: 1}`): the candidate is linked to nobody. Exit 3 on every rerun. | Safe: the promotion rechecks the link and holds P as `notLinked` (exit 3). P2 is promoted later in the same walk, and the rerun ends 0 `ok`. |

In every mode and case, the run after the rerun is a no-op row for row. No mode moves or removes anything already stored when a link changes.

The docpromote RELINK row describes main after the importer's owner-move fix. Before that fix, the rerun promoted C's photo to P2 as well, ended 0 `ok`, and reported nothing.

## Findings for the importer

These were sent to the importer lane as gaps, not fixed here.

1. **The promotions leave a person's contacts and documents with a principal that is no longer linked.** If staff relink because P was the wrong person, P keeps C's civil ID, phone, handle and documents.
   - promote, RELINK and UNLINK: **fixed** (M-7 dispositions v2, A1): P's promotion is now reported as `moved` or `unlinked` and the run ends `incomplete` (exit 3); nothing promoted changes.
   - docpromote, UNLINK: **fixed** (M-7 dispositions v2, A2): P's copy is now reported as `unlinked` and the run ends `incomplete` (exit 3); nothing promoted changes.
   - docpromote, RELINK: P's copy is now reported as `moved` and held for disposition (exit 3), and P2 gets no second copy.
   - The contact pending walk excludes only the principal's own promotions.
   - `m4 dispose` has no route for any of it.
2. **payhistory and recruit could write a person's history to the wrong principal and still end `ok`** (MIDRUN). They read the link once, before the write, and nothing rechecked it at write time. This is CodeRabbit 6491847160's activation-gate concern for recruit's single people-map read, and the same held for payhistory's `candidateLinks()`. Recruit is fixed: `m4 recruit` reads its people map `FOR SHARE` on a session of its own and keeps that transaction open until the target closes, after the receipt. A staff unlink or relink of any candidate the map named waits for the run. Because the hold sits on its own transaction, it does not protect commits by itself (GPT 6517005527). So each recruit write that names a person (a story through its card's person) rereads that person's link `FOR SHARE` inside the transaction that commits the row, before a held row counts as unchanged, and refuses it `linkChanged` when it no longer names the candidate the run read. The run checks the hold after its reconciliation and private report (same session, same transaction id), and a lost hold ends the run failed `recruit.linksLost`. The probe waits on the link session, so the writer is checked again right after it, at the receipt boundary: a writer lost during that wait ends the run failed `m4.writerLost`, never an `ok` receipt (`LINK_CHURN_RECRUIT_WRITERLOST_PROBE`; CodeRabbit 6519095196). Fencing and publishing the receipt file are still not one atomic step. Three journeys end the hold and then move C to P2: right after the people read on a first run (`LINK_CHURN_RECRUIT_HOLDLOST_READ`), the same after a complete run, so C's rows are replays (`_REPLAY`), just before the story write (`_STORIES`), and just before the interview write (`_INTERVIEWS`). An `ok` receipt certifies only the final hold probe; the rows are protected by the per-write recheck. Each asserts that no row of C's is committed after the move, names the rows refused `linkChanged`, the failed exit, and where C's rows sit after the rerun. candidatework did the same write, and only its legacy totals read-back held the run in the same invocation (now fixed, below). The promotions are safe because they recheck the link under `FOR SHARE` inside their own transaction.
   - **Fixed for payhistory:** `importTransfers` now takes each planned line's legacy candidate and rereads those links `FOR SHARE` before writing each transfer; a link that no longer names the planned person refuses the transfer as `linkChanged` (exit 3). An exact replay of a stored transfer is rechecked too before it counts as unchanged (GPT FAIL 6514522582); `LINK_CHURN_PAYHISTORY_REPLAY` moves the link under a replay after a complete import: all 3 transfers are `linkChanged`, exit 3, and the stored history is identical. For the MIDRUN cases the suite now also pins the first run's counts, and, where the run after the rerun publishes other counts than the rerun (the rerun was the first to write), those too.
   - **Fixed for candidatework:** the CLI hands the work import store the people map it read (legacy candidate per principal), and the store rereads that link `FOR SHARE` in the transaction that commits each row, before a held row counts as unchanged: a placement for its person, a session for its placement's person, a decision for its person. A row whose link no longer names that person is refused `linkChanged`, and a run with any `linkChanged` refusal is never `complete` (exit 3). `LINK_CHURN_CANDIDATEWORK_REPLAY` moves the link under a replay after a complete import (the placement is refused, exit 3, the work tables are identical), and `LINK_CHURN_CANDIDATEWORK_BEFORE_SESSIONS` and `_BEFORE_DECISIONS` move it just before the session or decision write (those rows are refused there, and nothing of C's is committed after the move).
3. **History modes report a link change, but never resolve it** (RELINK, UNLINK). Every rerun exits 3 with the same conflicts, extras and holds. History stays visible on P and nothing reaches P2.

## Mutation script

`packages/db/test/import-link-churn-mutations.mjs` is a renamed copy of the signal-safe harness in `import-doc-delta-mutations.mjs`: prefix `lchn`, run env `LINK_CHURN_RUN`, control env `LINKCHURN_MUT_*`. Its own parts are the built modules, the suite, the journeys, the setup control and the mutants. The contact promotion and the pay history store are mutated where the CLI loads them, `packages/db/dist/import/person-contact-promotion.js` and `packages/db/dist/import/legacy-pay-history.js`, through `@studenthub/db/import`; the work import store likewise at `packages/db/dist/postgres-work-import.js` (`@studenthub/db/work`). The old "candidatework completes whatever its legacy totals say" mutant is no longer run: with the write-time recheck no journey of this suite reaches a totals disagreement, so the totals check stays a layered guard behind it.

Cleanup takes positive ownership, never a prefix:

- A deliberate kill (an owner's kill of a copy, a suite child's timeout, a stop) first pauses the target and waits for its runs' tagged admin connection (`<prefix>admin`) to finish any statement. It lets the target run for 25 ms at a time until every committed CREATE has its record, and only then sends SIGKILL (`quiesceGroup` in `helpers/run-database-ledger.mjs`). That guarantee holds only when the quiesce succeeds. The quiesce has its own deadline: it lets the target run only when it can stop it again before that deadline, and once the deadline passes it sends no further signal. When the quiesce fails or expires, the SIGKILL still follows, and it can land between a CREATE's commit and its record. Two cases are left to an operator: a CREATE that committed while its run never got the acknowledgement, and a kill after a quiesce that failed or expired. In both, the database is left untouched and named, and the ledger directory is kept for the operator, who drops it by that exact name once no run can still be creating it.
- The harness runs only against a disposable test target: the loopback binding attested in `TEST_DISPOSABLE_DATABASE_URL`, or the hosted Platform CI scratch service. This is the fixture reset's rule (`helpers/pay-aware-fixture-reset`).
- Before each CREATE, the suite appends `INTENT <name>` to its run's ledger (`LINK_CHURN_LEDGER`, a file in a directory the outermost harness makes). Right after the commit, it appends `CREATED <name>`.
- A sweep drops exactly the recorded, well-formed names of its own run, quoted as identifiers.
- Some entries are ambiguous: a name with no record, even under the run's own prefix; a malformed line; a record with no intent before it; or an intent whose database exists with no record that its CREATE committed. These are left untouched, and the sweep fails, naming each one. To find a name with no record, the sweep also lists the run's exact prefix (`starts_with`), but only to report what it finds; nothing is ever dropped on a prefix match.

Locally, the harness runs with `TEST_DISPOSABLE_DATABASE_URL` set to the scratch server's URL. A local run printed every CONTROL line:
- a failing setup is not counted as a kill;
- interruptions at write and at child exit 143, with modules restored and no database left;
- a copy killed mid-suite, an observation that throws, and a probe that never answers are all cleaned up by the owner;
- a sweep drops only what its run's ledger records as created; an unrecorded database under the run's own prefix, an uncommitted intent, a record with no intent, a malformed line and another run's database all survive, and each ambiguous entry is reported. With an otherwise valid ledger, the recorded database is dropped, and an unrecorded one under the run's prefix is named in the error and survives;
- zombie-only process groups, and tasks the kernel is releasing (state `X`), count as gone, and uncertain reads count as live;
- a stuck `end()` is torn down, and a URL `query_timeout` does not override the cap;
- a sweep that fails during an interruption is reported as failed (exit 1).

Every targeted journey passed alone and unmutated, and the whole suite (24 journeys) passed again after the mutants.

A local run killed 30 of 30 mutants, each in the build only:

| Mutant | Module | Killed by | Assertion |
| --- | --- | --- | --- |
| the contact promotion reads the first recorded link, not the current one | contact promotion | `LINK_CHURN_PROMOTE_MIDRUN` | rows after the first run |
| the document promotion does not recheck the link | document promotion | `LINK_CHURN_DOCPROMOTE_MIDRUN` | rows after the first run |
| contact pending excludes a candidate promoted to anyone | contact promotion | `LINK_CHURN_PROMOTE_RELINK` | rows after the rerun |
| document pending excludes a candidate's kind promoted to anyone | CLI | `LINK_CHURN_DOCPROMOTE_RELINK` | the rerun's counts |
| the recruit people map is read without a row lock | CLI | `LINK_CHURN_RECRUIT_MIDRUN` | the relink waited for the run |
| the recruit people map's transaction ends right after the read | CLI | `LINK_CHURN_RECRUIT_MIDRUN` | the relink waited for the run |
| the recruit invitations / applications write does not recheck the link (two mutants) | recruit store | `LINK_CHURN_RECRUIT_HOLDLOST_READ` | no row of C's committed after the move |
| the recruit interviews write does not recheck the link | recruit store | `LINK_CHURN_RECRUIT_HOLDLOST_INTERVIEWS` | refused `linkChanged` |
| the recruit suggestions write does not recheck the link | recruit store | `LINK_CHURN_RECRUIT_HOLDLOST_READ` | no row of C's committed after the move |
| a recruit story does not recheck its card's person link | recruit store | `LINK_CHURN_RECRUIT_HOLDLOST_STORIES` | refused `linkChanged` |
| the recruit job interest write does not recheck the link | recruit store | `LINK_CHURN_RECRUIT_HOLDLOST_READ` | no row of C's committed after the move |
| a recruit replay counts as unchanged before its link is rechecked | recruit store | `LINK_CHURN_RECRUIT_HOLDLOST_REPLAY` | refused `linkChanged` |
| the recruit link check matches on the candidate alone | recruit store | `LINK_CHURN_RECRUIT_HOLDLOST_READ` | no row of C's committed after the move |
| the recruit CLI gives the store no people map | CLI | `LINK_CHURN_RECRUIT_HOLDLOST_READ` | no row of C's committed after the move |
| a recruit run ignores a lost link hold | CLI | `LINK_CHURN_RECRUIT_HOLDLOST_READ` | the run ends failed `recruit.linksLost` |
| a recruit run ignores a writer lost during the final people probe | CLI | `LINK_CHURN_RECRUIT_WRITERLOST_PROBE` | the run ends failed `m4.writerLost` |
| a recruit application's digest leaves out its person | recruit applications planner | `LINK_CHURN_RECRUIT_RELINK` | report refs |
| a pay history line's digest leaves out its person | pay history planner | `LINK_CHURN_PAYHISTORY_RELINK` | report refs |
| an unlinked candidate still resolves to its last principal | candidate link read | `LINK_CHURN_PAYHISTORY_UNLINK` | report refs |
| the pay history store does not recheck the links | pay history store | `LINK_CHURN_PAYHISTORY_MIDRUN` | rows after the first run |
| the pay history recheck accepts any current link of the candidate | pay history store | `LINK_CHURN_PAYHISTORY_MIDRUN` | rows after the first run |
| an exact pay history replay is unchanged without the recheck | pay history store | `LINK_CHURN_PAYHISTORY_REPLAY` | the replay's write counts |
| the candidatework placement write does not recheck the link | work import store | `LINK_CHURN_CANDIDATEWORK_MIDRUN` | rows after the first run |
| the candidatework session write does not recheck the link | work import store | `LINK_CHURN_CANDIDATEWORK_BEFORE_SESSIONS` | nothing committed after the move |
| the candidatework decision write does not recheck the link | work import store | `LINK_CHURN_CANDIDATEWORK_BEFORE_DECISIONS` | nothing committed after the move |
| the candidatework link check matches on the candidate alone | work import store | `LINK_CHURN_CANDIDATEWORK_MIDRUN` | rows after the first run |
| the candidatework CLI gives the work store no people map | CLI | `LINK_CHURN_CANDIDATEWORK_MIDRUN` | rows after the first run |
| a candidatework run with a linkChanged refusal completes | candidate run | `LINK_CHURN_CANDIDATEWORK_MIDRUN` | exits |
| the candidatework receipt names the linked principals | CLI | `LINK_CHURN_CANDIDATEWORK_RELINK` | no receipt carries a person |

The hold check's own query is not mutated: a lost session sets the lost flag through its error listener first, and that listener cannot be removed (pg throws an unheard error), so it is a layered guard.

The "contact pending excludes" mutant is close to a possible fix for finding 1. It is killed because the suite pins today's behaviour, so a fix will change that expectation on purpose.

## How to run

```
npm run build
DATABASE_URL=postgres://... node --test dist/packages/db/test/postgres-import-link-churn.test.js
DATABASE_URL=postgres://... TEST_DISPOSABLE_DATABASE_URL="$DATABASE_URL" node packages/db/test/import-link-churn-mutations.mjs
```

Both need a PostgreSQL server where the user can create and drop databases. The suite takes about 13 s.

## Process ownership (carried from the recruit CLI restart harness)

The harness's owner and stop handler follow the recruit CLI restart harness (`recruit-cli-restart-mutations.mjs`):

- **Retirement and identity.** A suite child is retired at its `exit`, and its `close` only collects output, bounded to 30 s. A copy carries an owner token in its environment (`LINKCHURN_MUT_OWNER`). Once its leader has exited, its group is signalled only while every live member carries that token.
- **Quiesce before every kill.** Every kill is preceded by a quiesce that really paused the group. A quiesce that could pause nothing is followed by a fresh one before any kill. The quiesce ends as soon as the group is gone (`until`), and a failed quiesce fails the run.
- **Self-check sleepers.** They are owned. A copy announces them (`SLEEPER`), and its owner adopts and ends them.
- **Fixtures.** Ownership fixtures are announced (`FIXTURE`, `FIXTUREAPP`). Every drop waits until no backend carries the fixtures' tag, and a drain that cannot be verified names the tag and every fixture.
- **Run registration.** A copy waits until its owner acknowledges each run (`ACK <run>` on its stdin, bounded) before the run starts, so no CREATE starts before the owner's quiesce and sweep know the run.
- **Bounded waits.** The owner's close watch, its readiness waits and its fixture waits are all bounded. A `beforeExit` guard fails a run that ends with work unsettled.
- **Expected failures.** Controls take their own expected failures off the stop record, and never once a stop is under way.

Each rule has a control. A full local run printed 32 CONTROL lines with every mutant killed.

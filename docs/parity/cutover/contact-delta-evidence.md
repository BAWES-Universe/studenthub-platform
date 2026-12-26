# Person contacts: deltas after promotion (M-7, synthetic characterization)

This is synthetic evidence of what `m4 write` (step `candidate_contact`) and `m4 promote` do when a legacy candidate's contact values change between runs, before or after they were promoted to a linked person. It is a characterization of the current CLI and promotion store, **not a change to them, not a rehearsal on staging and not release verification**. No legacy copy is read.

## What runs

1. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
2. **Named reviewer:** GPT Dot (#393).
3. **Real code paths:** every run is `main` from `tools/legacy-import/src/m4-cli.ts` with injected deps: `keycheck` once, then for each write a `plan` and a `write` bound to that plan's identity (`M4_EXPECTED_PLAN`), and `promote` with `M4_ACCEPTED_WRITE` and `M4_EXPECTED_PLAN`. A synthetic legacy reader answers only the CLI's own statements. The target is `postgresTarget(db.own(url), ...)`. The code under test is `mapLegacyPersonContacts` (`tools/legacy-import/src/m1-contact.ts`), `PostgresPersonContactImportStore` (`packages/db/src/import/person-contact-import.ts`), `PostgresContactPromotion` (`packages/db/src/import/person-contact-promotion.ts`) and the write status and promote gates in the CLI. The test changes no CLI code, no store and no migration.
4. **Database scope:** each journey runs in a database of its own (`helpers/isolated-import-database`, prefix `cdlt_<run>_`, where `<run>` is `CONTACT_DELTA_RUN` or `local`). It is created on the `DATABASE_URL` server, migrated and proven fresh (no principal, no staged contact) before any write. The CLI connects only through `own(url)`. The drop is registered the moment the database exists. Writes land in that database; this is no claim about the rest of the server. The run's temporary directory is named `cdlt-<run>-`, so the harness can remove what a killed run leaves.
5. **Fixture:** one importable candidate with a phone, a profile handle, a civil ID and a verified address, and the country, university and area it references. Every other M-4 table is empty. Linking inserts one principal (whose `email` is the candidate's address) and one staff `legacy_account_links` row.
6. **Shape of every journey:**
   - The baseline write is complete: exit 0, `ok`, nothing stale, and `candidate_contact` has 1 legacy, 1 mapped, 1 inserted.
   - What the person holds is read whole: `person_profiles` phone and handle, the count of `person_civil_ids` rows, `principal_email_verifications` (verified, source), and the `legacy_contact_promotions` outcomes. The staged row is read as its phone, handle, civil number hash, verified-address HMAC and digest.
   - Every public table (`pg_tables`, schema `public`) is compared row for row as text before and after the step under test. The one exception is `legacy_import_last_write`: each write updates it whatever legacy holds, so it is checked apart against that write's invocation and status.
   - Each promote is pinned by exit, status, refusal code and promoted count.
   - No receipt carries the name, address, phone, handle, civil number, birth date, candidate id or principal id.

## What happens today

| Journey | What changes | Outcome |
| --- | --- | --- |
| `CONTACT_DELTA_PROMOTED_CHANGED` | Linked and promoted (exit 0, 1 promoted). Then legacy changes the phone and the address. | Next write: exit 3 `refused_rows`, `candidate_contact` **conflict** naming the candidate, nothing stale. The staged row keeps the promoted values. Promote on the first write: exit 2 `notLatestWrite`. Promote on the new write: exit 2 `acceptedWrite`. The person keeps the promoted phone, handle, civil ID and verified address. No other table changes. |
| `CONTACT_DELTA_PROMOTED_CLEARED` | Linked and promoted. Then legacy clears the phone, handle and civil ID and unverifies the address. | Next write: exit 3 `incomplete`, **stale `candidate_contact` 1** (the private report names the candidate), `candidate_contact` 1 legacy, 0 mapped, no write. The staged row is kept. Promote on the new write: exit 2 `acceptedWrite`. The person keeps every promoted value. No other table changes. |
| `CONTACT_DELTA_UNPROMOTED_CHANGED` | Not linked. Legacy changes the phone, a write runs, legacy changes it again, another write runs. Then the candidate is linked. | Both later writes: exit 3 `refused_rows`, the same conflict. The staged row keeps the **first** phone: neither change is staged. Once linked, promote on the first write: exit 2 `notLatestWrite`; on the latest write: exit 2 `acceptedWrite`. Nothing is promoted, neither the first value nor a later one. No table changes. |
| `CONTACT_DELTA_PROMOTE_RERUN` | Linked; promote, then promote again on the same accepted write. Then legacy changes the phone, a write runs, and promote is re-run. | First promote writes only `legacy_contact_promotions`, `person_civil_ids`, `person_profiles` and `principal_email_verifications`. The re-run: exit 0 `ok`, 0 promoted, nothing skipped, no row changed. After the changed write (exit 3 `refused_rows`), the re-run is exit 2 `notLatestWrite` and changes no row. |

## Findings for the importer

The suspected gap (a later promote overwriting a promoted person's verified address) does not happen in these journeys: a changed contact is held as a conflict in staging, and a promote after it is refused. What the suite does show:
- **One changed contact stops every promotion.** After a write with a contact conflict, the old accepted write is no longer the latest (`notLatestWrite`) and the new one is not `ok` (`acceptedWrite`). The fixture has only one candidate, so this is shown for one; by the gate's code it holds for any other linked person in the same run.
- **"Only the latest staged value is promoted" is not today's behaviour.** A never-promoted contact that changes keeps its first staged value; later values are conflicts and are never staged. Promotion is blocked rather than promoting either value.
- **A cleared contact is reported as stale** and holds the write (exit 3), and the promoted values stay on the person.
- The suite shows no path in the CLI that moves a changed value from legacy to an already-promoted person.

## Mutation script

`packages/db/test/import-m4-contact-delta-mutations.mjs` is a renamed copy of the signal-safe harness in `import-delta-deletion-mutations.mjs`, by way of `import-m4-brand-delta-mutations.mjs` (which carries the three tightenings noted in `brand-delta-evidence.md`): prefix `cdlt`, run env `CONTACT_DELTA_RUN`, and control env `CDLT_MUT_*`. Only the built modules, the suite, the journeys and the mutants are its own.

Since the harness ownership sweep, cleanup takes positive ownership, never a prefix (`helpers/run-database-ledger.mjs`):
- The harness runs only against a disposable test target: the loopback binding attested in `TEST_DISPOSABLE_DATABASE_URL`, or the hosted Platform CI scratch service. This is the fixture reset's rule (`helpers/pay-aware-fixture-reset`).
- Before each CREATE, the suite appends `INTENT <name>` to its run's ledger (`CONTACT_DELTA_LEDGER`, a file in a directory the outermost harness makes and hands to every copy as `CDLT_MUT_LEDGER_DIR`). Right after the commit, it appends `CREATED <name>`. The in-flight control's child records its intent the same way, and the control template (`cdlt_inflight_template_<token>`) is recorded by the harness around its own CREATE.
- A run's sweep ends the backends that carry exactly the run's application name, then drops exactly the recorded, well-formed names of that run, quoted as identifiers, and checks that none of them is left. It passes the run's exact prefix (`<p>_<token>_`) to the helper, which lists it only to name every database under it that the ledger does not account for; nothing is dropped on a prefix match. A scope's sweep does this for each run under the scope that has a ledger. The owner's mid-suite kill waits for the same evidence: a database a ledger of the copy's runs records as created.
- Some entries are ambiguous: a name with no record, even under the run's own prefix; a malformed line; a record with no intent before it; or an intent whose database exists with no record that its CREATE committed. These are left untouched, and the sweep fails, naming each one. A new control shows this: under one run token, the recorded database is dropped, and an unrecorded `cdlt_<token>_…` database, an uncommitted intent, a record with no intent, a malformed line and a neighbouring run's database all survive and are reported. Then, with an otherwise valid ledger, the recorded database is dropped and an unrecorded one under the run's exact prefix is still named and left in place.
- Temporary directories are still removed by the run's own name, as before.

A local run (with `TEST_DISPOSABLE_DATABASE_URL` set to the scratch server's URL) printed 25 CONTROL lines (32 since the quiesce and the exit retirement below, 33 since the watch-failure control, 34 since the failed-spawn control), the same controls as the brand delta harness. It also checked that every journey passes alone, unmutated, that a failing `before()` is never counted as a kill, and that the whole suite passes again after the mutants.

Every deliberate kill in this harness goes through `quiesceGroup` from `helpers/run-database-ledger.mjs`, as in the doc delta, doccopy and promote harnesses. That covers a suite child's timeout or stop, an owner's kill of a copy, and whatever still runs under the copy's scope, found by lineage. The kill first stops what it kills and waits until no `<prefix>admin` statement is running. While a database exists for an intent with no `CREATED` record, it lets the run go on for 25 ms so it can write the record. Without this, a kill between a CREATE's commit and its record leaves a database the sweep must refuse; the M-6 chain restart harness, a copy of this lineage, hit exactly that in CI (#1227). Five controls cover it (25 to 30 CONTROL lines):
- two record-window controls (`CONTACT_DELTA_RECORD_DELAY_MS` holds the suite between commit and record), one for the harness's own suite child and one for an owned copy;
- a late-probe control: a 300 ms deadline and a 1.5 s probe, which must settle at the deadline, send nothing once the kill starts, and still clean up;
- the helper's two deadline self-checks;
- exit before close: a suite child whose detached grandchild keeps its pipes open, ended before its timer fires, or by an outside SIGKILL while a quiesce's delayed probe is pending, must receive nothing after its exit;
- owner token: on a fake process table, a relayed group, and a copy's saved group after its leader's exit, are signalled only when every member carries the token; a foreign member, an unreadable one, or no known scope sends nothing.

A suite child is retired at its `exit`, not its `close`. Node reaps it at `exit`, and `close` can come much later while a process that inherited its stdio holds the pipes open. From `exit` on, its timer is cleared, a stop no longer reaches it, an in-flight quiesce finds no pid to signal, and no final SIGKILL is sent. A close that never comes is named and fails the run. A relayed nested copy's group is signalled only while its leader is the reported process and every live member carries that copy's token (its scope in the harness's `*_MUT_LINEAGE`). After a copy has exited, its own saved group is signalled only on that same check.

A local run killed 11 of 11 mutants, each in the build only. Since #1197 the promote guards compare a write's status with the status the run wants (`wanted`, which is `ok` unless the dispose gate applies), so the three promote-gate mutants target that text. The run was made on this suite merged with #1197:

| Mutant | Module | Killed by |
| --- | --- | --- |
| a changed contact counts as unchanged | contact staging store | `CONTACT_DELTA_PROMOTED_CHANGED` |
| a write with conflicts counts as ok | M-4 run | `CONTACT_DELTA_PROMOTED_CHANGED` |
| write exits 0 whatever its status | CLI | `CONTACT_DELTA_PROMOTED_CHANGED` |
| a promote ignores a later write | CLI | `CONTACT_DELTA_PROMOTED_CHANGED` |
| a promote accepts a write that is not ok | CLI | `CONTACT_DELTA_PROMOTED_CLEARED` |
| a cleared candidate still maps a contact | contact mapper | `CONTACT_DELTA_PROMOTED_CLEARED` |
| no staged contact is ever stale | CLI | `CONTACT_DELTA_PROMOTED_CLEARED` |
| a stale contact does not hold the write | CLI | `CONTACT_DELTA_PROMOTED_CLEARED` |
| a changed, never-promoted contact is promoted from a stale write | CLI | `CONTACT_DELTA_UNPROMOTED_CHANGED` |
| a promoted person is pending again | contact promotion store | `CONTACT_DELTA_PROMOTE_RERUN` |
| a re-run after a changed write is let through | CLI | `CONTACT_DELTA_PROMOTE_RERUN` |

Not mutated: the once-only check inside `promote()` (`alreadyPromoted`). `pending()` already leaves out promoted people, so removing that check alone changes nothing these journeys can see.

## What this does not cover

- More than one candidate in a run (the "every promotion stops" finding is read from the gate's code, not shown with a second person).
- A contact changed in the app between runs, or an address verified through sign-in before promotion.
- Civil ID review flags, undecryptable staged civil IDs, or a changed digest key.
- Anything on staging or against a legacy copy.

A failed record-window watch fails its run. The watch is awaited before the run settles, and its failure is part of the run's result, raised by the run's own cleanup (before, it went only to the stop's failure list, so a normally completing run with a failed watch passed). A watch-failure control (`*_MUT_FAIL_WATCH`) makes the watch fail at once on a normally completing run, and checks that the run fails naming it, which brings the harness to 33 CONTROL lines. A suite child that cannot be spawned at all is terminal at once (its error with no pid, or its close with no exit), so the watch stops and closes its client and `suiteChild` settles with the original spawn error. A failed-spawn control shows that within a 10 s bound (34 CONTROL lines). It calls `suiteChild` directly, so it covers the child and its watch settling, not the run's sweep; a child that never started creates nothing to sweep. The watch-failure control also checks that the child itself completed normally (exit 0, no signal, no error).

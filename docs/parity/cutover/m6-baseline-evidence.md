# M-6 synthetic full baseline: every import mode in PLAN order, twice (synthetic characterization)

This is synthetic evidence of one full importer pass over one legacy-shaped fixture, then a second full pass on the same rows. It runs every M-1 to M-5 operator mode in the order of `docs/lanes/cutover/PLAN.md` item 2. It is a characterization of the current CLI and stores, **not a change to them, not the M-6 rehearsal on the staging copy and not release verification**. No legacy copy is read.

## What runs

1. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
2. **Named reviewer:** GPT Dot (#393).
3. **Real code paths:** every mode is `main` from `tools/legacy-import/src/m4-cli.ts` with injected deps. The target is `postgresTarget(db.own(url), ...)`. A synthetic legacy reader answers the CLI's own statements, the mirror identity and the row counts. The legacy, staging and live document buckets are in memory. Document promotion uses the real `LegacyDocumentPromotion` over `PostgresDocumentPartitions`. The test changes no CLI code, no store and no migration.
4. **Order, each pass:**
   - `keycheck`, `plan`, `write`. That is M-4 catalogues, companies and stores with their id maps, plus M-1 people and staged contacts.
   - `promote` on that write. In the first pass the two candidates are linked by staff before it.
   - `linkreport` (M-3).
   - `doccheck`, `doccopy`, `docpromote` (M-2).
   - `staffwork`, `candidatework`, `recruit`, `payhistory` (M-5).

   The dispose gate is not run.
5. **Database scope:** one database of its own (`helpers/isolated-import-database`, prefix `m6_baseline_`). It is created on the `DATABASE_URL` server, migrated and proven fresh before any write. The CLI and the document promotion connect only through `own(url)`, and the drop is registered the moment the database exists. Writes land in that database; this is no claim about the rest of the server.
6. **Fixture**, all synthetic:
   - One country, university and area. Company 7 and its store 10.
   - Candidates 41 and 42, each with a phone, handle, civil ID and verified address. Candidate 41 also has a profile photo object.
   - Legacy staff 9, who resolves to a principal with an issuer-verified address and a staff grant on the operator. Staff 9 has one closed work session and one standup answer to the one question.
   - One approved hour for 41 at store 10, with its feedback and the legacy day total.
   - One complete transfer, with one paid line for 41.
   - One recruit request for company 7. Each child names 41 or 42: a suggestion, a story, an invitation, an application, an interview, a job in the area, a job interest, and a checklist item and tick.
   - Every other source table is empty.

## What the first pass does today

Every mode exits 0 with status `ok`. Each receipt block is pinned whole (`FIRST` in the suite).
- **write:** country, university, area, company and store each 1 inserted; candidate and candidate_contact each 2 inserted. Nothing vanished or stale. The one rule is `catalogue.areaDetailsSkipped` 1: legacy has no area details columns to carry.
- **promote:** 2 promoted, each with phone, handle, civil ID and address.
- **linkreport:** 2 imported, 2 linked, every rule 0.
- **doccheck / doccopy / docpromote:** 2 candidates and 1 document mapped, checked, staged and promoted into 41's empty slot. doccopy's staged set and docpromote's input are exactly doccheck's accepted set. The live bucket holds one object.
- **staffwork:** staff 9 resolved. Question, session, answer and hours each 1 inserted. `complete` and `clean`.
- **candidatework:** 41 placed at store 10, with 1 session and 1 decision. The day total and legacy hour totals match. 42 is linked with no hours (`unplaced` 1). `complete` and `clean`.
- **payhistory:** 1 transfer and 1 line written and reconciled. Legacy totals match. `complete` and `clean`.
- **recruit:** the request, job, checklist item and tick are imported. `complete` but **`clean: false`**, for the reason below.

The first pass writes exactly the tables named in `WRITTEN`, with those row counts:
- the import tables and the id map;
- the people, profiles, civil IDs, verifications and promotions;
- the document partition, slot, id, reservation and authority rows;
- the work, pay history and recruit tables;
- `legacy_import_target`, which keycheck stamps with the civil key check once (migration 0656);
- `legacy_import_last_write`.

## Why recruit is not clean (finding for the importer)

`lookups.people` is `{ looked: 2, mapped: 0 }`. As a result:
- the suggestion, invitation, application, interview and job interest are each issue `no_person`;
- the story is `unresolved_card`.

Recruit looks people up as `legacy_id_maps` rows with `legacy_table = 'candidate' AND entity = 'person'`. M-1 maps each imported candidate as `('candidate', id)` with entity `person_snapshot`, and the map's key is `(legacy_table, legacy_id)`. The suite pins those two rows. So on this path the two imported, linked candidates can never map to a person. The recruit dry runs seed `person` rows by hand.

By contrast, candidatework, payhistory and docpromote resolve people through `legacy_account_links`, and they are clean here. The finding went to the importer lane. This suite pins today's behaviour and seeds no person map.

## What the second pass does today

Every mode exits 0 with status `ok`. Each block is pinned whole (`SECOND`):
- the write finds every step unchanged;
- promote finds nothing pending;
- linkreport is the same;
- doccopy finds its document unchanged;
- docpromote selects 1 and handles 0;
- every staff, candidate, pay and recruit row is unchanged;
- the candidatework and payhistory legacy totals checks are clean again.

Comparing every public table row for row as text, the second pass changes only two tables:
- `legacy_document_copy_checkpoints` gains one row. It belongs to the second doccheck, and its one entry is `unchanged`; the first row stays.
- `legacy_import_last_write` now holds the second write's invocation, `ok`.

The live document bucket is unchanged. No receipt carries a name, address, phone, handle, civil number, company or store name, text or legacy uuid.

## What this does not cover

- No mutation harness: like the M-5 dry runs (#1015), this is a single characterization journey. The per-mode suites carry the mutants.
- Rule cases inside each mode (rejected values, duplicates, missing objects, unlinked people, holds): the per-mode dry runs cover those.
- Fulltimers, contacts, brands and malls, and parent and child companies and transfers.
- The dispose gate, M-7 deltas between passes, and anything on staging or against a legacy copy.

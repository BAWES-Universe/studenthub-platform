# M-7: company contact access after a legacy refresh (characterization)

Suite: `packages/db/test/postgres-import-m4-contact-access-delta.test.ts` (tokens `CONTACT_ACCESS_*`).
Mutation harness: `packages/db/test/import-m4-contact-access-delta-mutations.mjs`.

This pins what `m4 write` does today with legacy `company_contact.allow_access`, and with legacy store managers, across two refreshes. It is a characterization of today's CLI. It changes no importer code and decides nothing about the fix. Synthetic data only: no legacy copy is read, and nothing here is a rehearsal on staging.

## Setup

- One top-level company (7101) and one store (7201). The store names p1 as its manager (`store.store_manager_uuid`), and the legacy `store_manager` table has a manager of its own (m1) for the store.
- Legacy person p1 is the company's contact (link l1, `allow_access = 0`).
- Legacy person p2 is its member (link l2, `allow_access = 1`). In legacy, p2 signs in to the company.

Each journey does the following:
1. A key check, then a complete baseline `plan` + `write`.
2. One legacy change.
3. A second and a third `plan` + `write` on the same rows.

Each journey runs in a database of its own (prefix `cacc_<run>_`), created, migrated and proven fresh before any write, and dropped afterwards. The suite pins:
- the exit code and receipt status of each write;
- the vanished and stale counts;
- the `company_contact` step's counts, rule codes, ids and write outcomes;
- the company contacts, grants and store manager access by legacy id;
- the contact id map rows;
- every other public table, row for row.

No receipt carries a link id, person id or name.

## Findings

| Journey | Legacy change | Second write | What the platform keeps |
|---|---|---|---|
| `CONTACT_ACCESS_MEMBERS` | none (baseline) | ok, exit 0 | l1 is a live contact. l2 is only reported under `contact.access`: no grant, no person, no store manager access. |
| `CONTACT_ACCESS_TURNED_ON` | l1 `allow_access` 0 → 1 | **incomplete, exit 3**, `stale.company_contact = 1` | l1 stays a live contact, unchanged. It is reported under `contact.access`, the private report names it as stale, and no grant is made. |
| `CONTACT_ACCESS_TURNED_OFF` | l2 `allow_access` 1 → 0 | ok, exit 0 | l2 is inserted as a new contact, with its channel and id map row. |
| `CONTACT_ACCESS_UNKNOWN` | l1 `allow_access` 0 → null | **incomplete, exit 3**, `stale.company_contact = 1` | l1 stays a live contact. It is reported under `contact.badAccess`, and the private report names it as stale. |
| `CONTACT_ACCESS_DELETED` | l1 hard-deleted | incomplete, exit 3, `vanished.company_contact = 1` | l1 stays a live contact. The private report names it as vanished only, never as stale too. |

In every journey the third write changes nothing. It reports the same as the second, except in `CONTACT_ACCESS_TURNED_OFF`: there the exit, the status and the rows stay the same, and l2, inserted by the second write, now counts as unchanged (`unchanged: 2`).

1. **Legacy members and store managers are never imported as access.**
   - The access contract (A2/O4) says `company_contact` rows with `allow_access = 1` import as grants. The cutover plan says they, and store managers, "come with the grant import (M-3)".
   - M-3 is only the link report ("nothing here links anyone"), and no step writes a grant or a `store_manager_access` row.
   - M-4 reads neither the legacy `store_manager` table nor `store.store_manager_uuid` (`M4_SOURCES`). The suite records every legacy SELECT, and none of them names either, so the fixture's manager rows give no `store_manager_access` row.
   - So at cutover, every legacy company member and store manager would have no StudentHub access until someone invites or grants them again. The write still ends `ok`: `contact.access` is a report rule, not a hold.
2. **A contact whose access legacy turns on stays a plain contact.** Before the importer's stale company contact check (#1253), the write passed: The link is still in legacy, so it is not vanished. No check compares the plan's access split with the id map, so it is not stale either. The receipt is `ok` and promotion is not held. The only sign is the link id under `contact.access` in the private report, mixed with every other member.
3. **A contact whose access becomes unknown stays live.** Before #1253, the write passed too: The same applies: the link is quarantined in the plan (`contact.badAccess`), but the imported contact is neither stale nor removed, and the write is `ok`.
4. A member whose access is turned off becomes a new contact, as the mapper's rules say. A hard-deleted link is vanished and holds the write, as the M-7 deletion check documents; the contact itself stays live.

Findings 2 and 3 had the same shape as the brand-link gap the M-7 stale check covers (`brand_company`). The importer's check (#1253) now covers them: an imported company contact whose link legacy still has, but no longer plans as a contact, is `stale.company_contact`, the private report names its link id, and the write is incomplete (exit 3) with nothing changed. The suite pins that. The rest of the fix design belongs to the importer lane, together with finding 1 (whether M-4 or a separate step writes the member grants and store manager access, and how a refresh revokes them).

## Mutation harness

There are nine mutants, each written into the build only. Each is killed by its named journey's own pinned assertion:
- a member link is imported as a contact;
- an explicit 0 is read as unknown access;
- an unknown access value is imported as a contact;
- a new contact is reported as unchanged;
- no mapped id is ever vanished;
- a write with vanished or stale rows counts as ok;
- a contact still planned counts as stale (#1253's planned filter dropped);
- a vanished contact counts as stale too (#1253's vanished filter dropped);
- a stale company contact leaves the write ok.

The lifecycle, sweep, interruption and ownership controls are those of the brand delta harness (a renamed copy: prefix `cacc`, env `CONTACT_ACCESS_RUN` and `CACC_MUT_*`):
- Ownership ledger: the suite writes `INTENT` and `CREATED` lines through `isolatedImportDatabase`, and the sweep drops only what the ledger records.
- `quiesceGroup` before every deliberate kill.
- A suite child is retired at its `exit`, not its `close`.
- Owner-token checks before signalling a copy's group.

The record-window watch is awaited before a run settles, and its failure fails that run through the run's own cleanup, not only through a stop. A watch-failure control shows this on a normally completing run.

A local run on PostgreSQL 16 printed 34 CONTROL lines and killed 9 of 9 mutants. A suite child that cannot be spawned is terminal at once, so the watch stops and `suiteChild` settles with the spawn error. The failed-spawn control calls `suiteChild` directly, so it covers the child and its watch settling, not the run's sweep (a child that never started creates nothing to sweep). The watch-failure control also checks that the child itself completed normally (exit 0, no signal, no error). Every journey passed alone, unmutated, first. Nothing was left under the `cacc` prefix and no ledger directory remained.

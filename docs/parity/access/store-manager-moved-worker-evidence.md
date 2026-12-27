# Store manager hours for a worker who moved (comparison cell B18)

Pinned synthetic evidence for B18 in the legacy member capability comparison: a store manager's hour reads, decisions and exports cover only the sessions recorded at their own store, also for a worker who has since moved to another store of the same company. This is evidence, not release verification.

## What legacy did

The legacy manager app's `CandidateWorkingHourController` (ListDate, ListHour, BAWES-Universe/studenthub @ 55119d3) started from a candidate whose current store was the manager's store. Once a worker moved, the old store's manager lost the worker's hours at that store, and the new store's manager saw everything the worker had logged.

## What StudentHub does

Every session keeps the store it was recorded at (`work_sessions.store_id` cannot change after insert, migration 0501), and every store read filters on that column. So the old store's manager keeps the worker's hours from their time there and never sees the new store's hours, and the new store's manager sees only the hours since the move. This is the accepted broader outcome named in B18.

## The suite

`packages/db/test/postgres-work-store-moved-worker-acceptance.test.ts` uses the time approvals suite's fixture and the real gateway over a database of its own. Amal is placed at Marina from the 1st to the 14th of last month, then at Avenues from the 15th. She logs hours at Marina on the 10th and at Avenues on the 20th. Mona manages Marina and Ali manages Avenues.

- `WORK_STORE_MOVED_WORKER_HOURS`:
  - Each manager's queue, showing every status, lists only their own store's session, and neither can open the other store's queue (403).
  - Through their own store, the other store's session gives the same not-found page as hours that don't exist.
  - A decision on the other store's session is refused (409) and writes nothing.
  - Each manager decides their own store's session, and the decision is stored at that store. The company's owner sees both.
- `WORK_STORE_MOVED_WORKER_EXPORTS`:
  - Store screens show no export buttons, but the company hours exports (`work-log-detailed` and `work-log-summary`) still answer a store manager. A request for their own store, or for the whole company, gives a file with one line: their own store's session.
  - A request for the other store is refused (404) and audited as `refused_authorization`, with no file.
  - The owner's file holds both stores.

## Checked by hand against two mutants of the shared session filter (`sessionWhere` in `packages/db/src/postgres-work-store.ts`)

- The store filter replaced by the legacy rule (the person's current placement is at the store): both tests fail.
- The store filter removed: both tests fail.

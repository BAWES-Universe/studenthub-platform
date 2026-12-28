# Legacy access import evidence

The journeys use synthetic data on an isolated PostgreSQL database. They exercise an importer and gateway build. They do not record a business decision, authorize deployment or pass a release gate. [The comparison](legacy-member-capability-comparison.md) documents permissions that require review.

## What the checks exercise

| Journey in `packages/db/test/postgres-import-m4-access-offers.test.ts` | Observable result |
|---|---|
| `OFFERS_BASELINE` | A member and manager can share an ID. A pointer with no manager row is a staff item on its own store (`access.pointerOnly`), never claimable. A manager with a parent-company source is placed on the child. Deleted contacts are excluded. Only staff see review names. Offers, reports and receipts exclude contact details, and every report and receipt file the journey wrote is checked for fixture names and addresses. No email is queued. |
| `OFFERS_EXPIRY` | Offers are written with a 30-day window. Past it, an offer is neither listed, accepted nor declined. The next write withdraws it as `expired` and opens an `access.offerExpired` staff item, and a claim made inside the window is untouched. Replays keep the staff item. A changed legacy row makes a fresh offer with a new window. |
| `OFFERS_LAPSE_SOURCE` | The expiry is recorded against its source (`legacy_access_expiries`, append-only), in the write that sees it, even when that write routes the source to staff for another reason (staff-only policy). A policy change back to offers, and a duplicate peer that joins and leaves, keep the source with staff under `access.offerExpired`; the record cannot be deleted. Only a changed source row (digest, company or store) makes a fresh offer. |
| `OFFERS_LAPSE_RESTORE` | The first write after a lapse already sees a changed source: the lapse is still recorded from the lapsed offer, and the changed source gets a fresh offer. Restoring the original source sends it back to staff under `access.offerExpired`. A claim made inside the window, and its grant, are untouched throughout. |
| `OFFERS_IDENTITY` | A negative OIDC answer, legacy verification, another address, a changed address and a wrong key fail closed. All three non-accepted write statuses block both paths. So does an `ok` write that did not reconcile legacy access (as an older importer would stamp), and an `ok` write not yet activated after its receipt (migration 0417). Only the latest `ok` write that reconciled access can be activated, and activating it again changes nothing. Two accepts give one grant, one event and one correlated audit. |
| `OFFERS_SIGNOFF` | The CLI records decisions only in the fixture, with the dormant gate (`ACCESS_DECISIONS_ENABLED`, pinned `false`) injected open. Without it `m4 accessdecision` refuses `decisionUnpinned` and touches no target (`tools/legacy-import/test/m4-cli.test.ts`). Missing decisions, changed D1 and a change back to the original role all block authorization without matching D3. Policy changes replace open records but preserve assignments. |
| `OFFERS_ASSIGN` | Review IDs cannot be claimed. Non-staff and self-assignment fail. A target change, a lost permission and a used token fail. A subsequent verification holds an assigned record. With a company conflict in the same write, the run ends `refused_rows`, still counting the held record, and `m4 dispose` and `m4 promote` both refuse it. |
| `OFFERS_AUTHORITY` | Staff cannot give subtree scope. An authorized admin assigns an offer to a different account. Dismissal survives a replay and remains in history when data changes. |
| `OFFERS_ROUNDTRIP` | Review, offer and review link across tables. Verification changes work under both policies. Declining is durable and historical evidence survives a replacement. |
| `OFFERS_GROUPS` | A matching manager wins before company grouping. The group grows from one to two to three, shrinks, moves and splits. The pointer can return. |
| `OFFERS_RESTORE` | Removing access withdraws the offer. Restoration links the old tail. The independent contact hold blocks use. Invalid and long addresses never enter matching. |
| `OFFERS_HELD` | Source, address, flag, placement, group, deletion and revocation changes hold the write with exit 3. Replay compares every public table except the separately checked invocation stamp. |
| `OFFERS_SERIAL` | Concurrent accounts with the same verified address and double-clicked accepts serialize. A wider existing grant is preserved. When a parent grant already covers a child, the child’s direct grant stays unchanged. |
| `OFFERS_LOCKS` | Two orphan inserts fail. Removing the pointer of a live offer fails. A pause, removal of a store and deletion of an organization block grants. |
| `OFFERS_RESTART` | A terminated writer between two pointer inserts leaves no partial state. A new invocation recovers both records. A concurrent withdrawal prevents a claim. |

`postgres-legacy-access-http.test.ts` exercises the gateway on loopback with real PostgreSQL sessions and HTML forms. It checks cross-account access, the second accept, a signed staff assignment, changed target, replay, events and staff-only evidence. OIDC facts are synthetic. No external identity provider is contacted.

The pure mapper suite covers exact flag values, malformed IDs, address normalization, pair precedence and keyed digests. The email test pins the original M-1 bytes. The gateway tests check the dependency boundary, exact form fields, origin, CSP, escaping, error states, authority and optional configuration. The contact delta suite separately checks the existing contact split. The disposition suite rejects a legacy access hold.

## Reproduction

Use Node 22.8.0 or later and PostgreSQL 17. Point `DATABASE_URL` and `TEST_DISPOSABLE_DATABASE_URL` at the same disposable loopback fixture with permission to create scratch databases. Do not use a shared application database. Install with `npm ci --ignore-scripts` and run `npm run build` from the repository root.

```sh
node --test dist/tools/legacy-import/test/m4-{access-offers,cli,dispose,run}.test.js
node --test dist/apps/gateway/test/legacy-access-{offers,review}.test.js dist/packages/db/test/legacy-email.test.js
node --test --test-concurrency=1 dist/packages/db/test/postgres-import-m4-access-offers.test.js dist/packages/db/test/postgres-legacy-access-http.test.js
node apps/gateway/test/legacy-access-mutations.mjs
node packages/db/test/import-m4-access-offers-mutations.mjs
```

Run each mutation harness alone in its build directory. The database harness requires each unmodified journey to pass alone, verifies the named assertion for each mutation, and repeats the suite after restoration. Its run ledger records each database before and after creation. The lifecycle controls exercise interruption, ownership, quiescence, retirement at process exit and failed cleanup. A setup failure cannot count as a kill. The gateway harness uses a private build copy.

## Operational limits

The source schema was checked against the public PHP migrations and data map. No live mirror was queried. The manager migration [defines no soft-delete or status field](https://github.com/BAWES-Universe/studenthub/blob/55119d36b87b9255eec51ecb865398c04bccbda0/console/migrations/m240422_190025_manager.php#L21-L38). Verify the cutover schema against that assumption before rehearsal.

The access pages trust one handoff (migration 0417), not the write status alone. The access import records the invocation it reconciled, in its own transaction. `m4 write` publishes its `ok` receipt with `access: "pending"`, activates that invocation, then publishes the receipt again with `access: "activated"`. The durable handoff row is the authority, never the receipt. An `ok` write receipt is never "off": `pending` (a receipt left by an interruption after it) and `unknown` (the activation, or the receipt after it, failed; the run exits 1, keeps status `ok`, and names the code and `access=` on its error line) both mean unknown until reconciled. `m4 accessstatus` (with `M4_ACCESS_WRITE`, the write settings and the writer lock) reconciles one write without replaying it. If that write is still the latest `ok` write and reconciled, it runs the same idempotent activation, which keeps a committed `activated_at`. Otherwise the write is `superseded` and can never be activated. It refuses a receipt from another destination or build, without a plan, or that cannot be read (`accessWriteReceipt`). It then rewrites that write's `ok` receipt with the result, dropping the run's code when the result is `activated` and keeping it when `superseded`, and publishes its own receipt. `m4 promote` and `m4 dispose` refuse a write receipt whose access is `pending` or `unknown`, or that carries a code (`accessUnreconciled`). Cases: `ACCESS_HANDOFF` (activation fails before it commits), `ACCESS_HANDOFF_COMMITTED` (the activation commits and the next receipt write fails: the receipt on disk says `pending`, then `accessstatus` recovers it, and a later write makes it `superseded`) and `ACCESS_HANDOFF_ORDER` (`pending` is on disk when the activation commits) in `m4-cli.test.ts`. `OFFERS_IDENTITY` runs `accessstatus` against PostgreSQL for a committed activation, an uncommitted one and a superseded write.

The effective policy remains staff-only while any approval is missing. Even staff cannot assign until D2 is explicitly recorded and D3 matches the current D1 revision. Rehearsal must use an accepted write. Contact promotion does not activate access. A held assignment needs operator investigation. The existing disposition command cannot waive it. The importer refuses a changed digest key to preserve the meaning of existing HMACs. Rotating keys would require a separately reviewed migration.

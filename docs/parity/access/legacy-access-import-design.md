# Design: importing legacy company members and store managers as access (M-4 / M-7)

Status: proposal for review (GPT Dot on desk #393, then the importer lane). Docs only: nothing here is built.
Owner: access lane, for the offers table, the claim and the grant write. The M-4 step that reads legacy belongs to the importer lane.
Why: `docs/parity/cutover/contact-access-delta-evidence.md`, finding 1. No step imports legacy company members (`company_contact.allow_access = 1`) or store managers as access. At cutover, each of them would have no StudentHub access until someone invites or grants them again.

## 1. What legacy holds

| Source | Columns read | Meaning in legacy |
|---|---|---|
| `company_contact` | `company_contact_uuid`, `contact_uuid`, `company_id`, `allow_access`, `updated_at` (all read by M-4 today) | `allow_access = 1`: the contact signs in to the employer app for this company. Employer pages resolve "my company plus my sub-companies" (`company/models/Company.php:103-130`, organizations doc §3). |
| `contact` | `contact_uuid`, `contact_email`, `contact_email_verification`, `deleted` (`contact_email_verification` is new; the rest are read today) | The person and their sign-in address. |
| `store_manager` (not read today) | `store_manager_uuid`, `store_id`, `company_id`, `email`, `email_verification`, `updated_at` | A manager-app sign-in for one store. `company_id` is the **parent** company for a sub-company store (OR-F9), so it is never used to place the grant. |
| `store` | `store_manager_uuid` (not read today) | An older pointer from a store to the `contact_uuid` of its manager. |

No credential column is read: no password hash, auth key, reset token or OTP (data map: DROP). No name is read for identity.

## 2. What it becomes

The import writes **offers**, not grants. A grant needs a principal, and a legacy member has none until they sign in with Universe. Nothing links a legacy contact to a principal today: `legacy_account_links` is for candidates only.

New table `legacy_access_offers`. Migration from the access lane's range, owned by the access lane, written by the importer's step through a store in `packages/db/src/access`:

| Column | Value |
|---|---|
| `id` | uuid |
| `source` | `member` (a `company_contact` link), `store_manager` (a `store_manager` row) or `store_pointer` (a `store.store_manager_uuid`) |
| `legacy_id` | the link uuid, the `store_manager_uuid`, or `<store_id>:<contact_uuid>` |
| `org_id` | the company, from the id map (`company`) for a member. For a store offer, **the store's own company**, from the id map (`store`), never `store_manager.company_id` |
| `store_id` | for a store offer, from the id map (`store`), otherwise null |
| `role`, `scope` | member: `org-owner`, `subtree` (see §6 Q1); store offer: `store-manager`, `self` |
| `email_hmac` | the HMAC of the legacy address, only when legacy marks it verified. It uses the same digest key and the same normalisation as M-1's verified address (`normaliseVerifiedEmail`, `emailDigest`). It is never the address itself |
| `digest` | of the source row's fields above, so a re-run can tell a change |
| `state` | `open`, `claimed` (with `claimed_by`, `claimed_at`, `grant_ref`), `withdrawn` (with `withdrawn_at`, reason code) |

Rules for the mapper (pure, importer's `m4-access-offers.ts`):
- An offer is made only when:
  - the link's company was imported;
  - for a store offer, the store was imported and is not removed;
  - legacy has not deleted the contact (`contact.deleted = 0`);
  - legacy has a verified address.
- Otherwise the row is reported and makes no offer. Each case has its own rule code:
  - `access.noCompany`
  - `access.noStore`
  - `access.personDeleted`
  - `access.unverified`
  - `access.emailDuplicate`, when two offers on one company share an address HMAC; neither is made.
- One person on several companies gives one offer per link, as contacts do today. There is no default company (OR-F3).
- `store_manager` and `store.store_manager_uuid` for the same store and address give one offer. The pair is reported as `access.storeDuplicate` and kept once.

## 3. How an offer becomes a grant (identity)

An offer is claimed by exactly one of the following. A name is never used, and there is no fuzzy match.
1. **Verified address, with an explicit accept.** The person signs in with Universe, and their current Universe address must be verified by Universe itself (`email_verified = true` from OIDC). A `legacy_import` verification does not count. On "Your access", they see each open offer whose `email_hmac` equals the HMAC of their address: the company (and store) and the access it gives. They accept or decline each one, and nothing is granted without the accept.
   - This is the same proof a native company invitation relies on today (`emailMatches` against the Universe address), so it adds no weaker path.
   - It does not join identities on email at import time. The data map forbids that ("no identity joins"), and at import the offer is not tied to anyone.
2. **Staff, on the Access pages.** For an offer with no verified address (`access.unverified`), or a person whose Universe address differs, staff assign the offer to a principal they have identified, with a reason. This mirrors the M-3 staff link for candidates.

Both write through the existing grant transaction, as the Access page and invitation accept do:
- `grants`, or `store_manager_access` for a store offer;
- `authorization_mutation_audit` and `access_grant_events`, with the reason "legacy access, imported" and the offer id.

The offer is set to `claimed` in the same transaction. A claim re-checks the company's liveness and, for a store, the store's status. It never changes `ROLES`, `GRANT_SCOPES`, the grants CHECKs, `resolveActiveContext` or the audit constraint: `org-owner`, `subtree` and `store-manager` already exist.

**No notices.** The import and every re-run write no outbox row, email or notification. An offer is visible only to a signed-in person whose verified address matches, and to staff. Whether to tell legacy members before cutover is a comms decision, outside this design.

## 4. Refreshes (M-7) and idempotency

The id map (`legacy_id_maps`) keys each offer by `legacy_id`, with its `digest`. On a later `m4 write`, with the writer held:

| Legacy change | Offer `open` | Offer `claimed` |
|---|---|---|
| unchanged | unchanged | unchanged |
| a new member or manager | inserted | — |
| changed (another store, another verified address, access unknown) | the old offer is withdrawn (`changed`) and a new one inserted, reported | **held**: reported as `stale.legacy_access` |
| access turned off (`allow_access` 1 → 0), link or manager row hard-deleted, person deleted, company or store removed | withdrawn (`revoked`), reported | **held**: reported as `stale.legacy_access` |

- A held row is never revoked by the import. The grant may already be in use, and an owner may have changed it since. The write ends `incomplete` (exit 3), the private report names the legacy ids, and promotion is held. This matches the brand-link and person-contact stale checks.
- Revoking or keeping the grant is an operator disposition (`m4 dispose`, the M-7 disposition design), or an owner or staff action on the Access pages.
- An open offer can be withdrawn by the import without a hold, because nobody holds anything through it.
- A third write on the same rows changes nothing.
- The member half shares its source rows with the importer's coming `stale.company_contact` check (findings 2 and 3). A link whose access turns on is then both stale as a contact and a new offer. The two checks report it independently.

## 5. Proof (dry run, gate `dryRun`)

`packages/db/test/postgres-import-m4-access-offers.test.ts` runs through the operator CLI in a database of its own (`isolatedImportDatabase`), on the ownership ledger, with these journeys:
- Baseline:
  - a member, a store manager (`store_manager` row) and a store pointer each give one offer;
  - an unverified address, a deleted person and a sub-company store manager each go where §2 says. The sub-company manager's offer is on the store's own company, not the parent.
- Claim:
  - a matching Universe-verified address sees and accepts the offer, and the grant and the audit rows are written in one transaction;
  - a `legacy_import`-only verification, a different address and a decline each grant nothing;
  - a staff assignment writes the grant with its reason.
- Each §4 row, for an open and a claimed offer, with the exit code, the counts, the offer states and every public table pinned row for row.
- No receipt or offer row carries an address, name or legacy credential. No outbox row is written.
- The mutation harness is a renamed copy of the brand delta harness: ownership ledger, quiesce, exit-time retirement and owner token. Each rule above has a mutant killed by its own pinned assertion.
- `postgres-import-m4-contact-access-delta.test.ts` is re-pinned: the `MEMBERS` journey then shows the offers.

## 6. Questions for review

1. **Role for a legacy member.** Legacy gives a contact with access the whole employer app for their company and its sub-companies, so `org-owner` with `subtree` is the nearest equivalent. The alternative is `recruiter` (fewer rights, and an owner promotes them later).
2. **Verified address as the claim.** Is the explicit-accept claim on a Universe-verified address acceptable, given the data map's "no identity joins" rule? The argument above is that it is the native invitation's own proof, applied after import, not a join made at import. If not, the claim is staff-only, and staff assign every offer.
3. **Who builds what.** This proposes:
   - the access lane: the migration, the offers store, the claim on "Your access", the staff assignment, the grant write and the suite;
   - the importer lane: the mapper (`m4-access-offers.ts`), the run step, the receipt and report fields, and the `stale.legacy_access` hold.
4. **Before 1 January.** Offers can be claimed as soon as the M-4 write that makes them is promoted, so members can get their access before the switch.

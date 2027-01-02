# Design: importing legacy company members and store managers as access (M-4 / M-7)

**Proposed for review. All three decisions are open.** This records how the import protects access while D1 (member role and scope), D2 (claim policy) and D3 (capability sign-off) are undecided. Until all three have current, consistent references, M-4 routes eligible rows to staff and both grant paths refuse. A user may only claim when the recorded D2 allows offers.

The [contact access delta](../cutover/contact-access-delta-evidence.md) describes the previous gap. Users who could sign in to an employer or manager app had no equivalent access after import. The [capability comparison](legacy-member-capability-comparison.md) describes what each proposed grant exposes. It does not establish sign-off.

## 1. What legacy holds

| Source | Columns read | Meaning in legacy |
|---|---|---|
| `company_contact` | `company_contact_uuid`, `contact_uuid`, `company_id`, `allow_access`, `updated_at` | `allow_access = 1`: the contact signs in to the employer app for this company. Employer pages resolve "my company plus my sub-companies" (`company/models/Company.php:103-130`, organizations doc §3). |
| `contact` | `contact_uuid`, `contact_name`, `contact_email`, `contact_email_verification`, `deleted` | The person and their sign-in address. |
| `store_manager` | `store_manager_uuid`, `store_id`, `company_id`, `name`, `email`, `email_verification`, `updated_at` | A manager-app sign-in for one store. `company_id` is the **parent** company for a sub-company store (OR-F9), so it is never used to place the grant. |
| `store` | `store_manager_uuid` | An older pointer from a store to the `contact_uuid` of its manager. |

No credential column is read: no password hash, auth key, reset token or OTP (data map: DROP). No name is read for identity.

## 2. What it becomes

The import writes **offers** and **review items**, not grants. A grant needs a principal, and a legacy member has none until they sign in with Universe. Nothing links a legacy contact to a principal today: `legacy_account_links` is for candidates only.

New table `legacy_access_offers`. Migration from the access lane's range, owned by the access lane, written by the importer's step through a store in `packages/db/src/access`:

| Column | Value |
|---|---|
| `id` | uuid |
| `source` | `member` (a `company_contact` link), `store_manager` (a `store_manager` row) or `store_pointer` (a `store.store_manager_uuid`) |
| `legacy_table`, `legacy_id` | the source table and the link uuid, the `store_manager_uuid`, or `<store_id>:<contact_uuid>` |
| `org_id` | the company, from the id map (`company`) for a member. For a store offer, **the store's own company**, from the id map (`store`), never `store_manager.company_id` |
| `store_id` | for a store offer, from the id map (`store`), otherwise null |
| `role`, `scope` | **not set by the import.** They are written at grant time from the D1 decision and the D3 sign-off (§6, §7). Until D1, D2 and D3 are recorded, no grant is written, whatever the offer |
| `email_hmac` | the HMAC of the legacy address, only when legacy marks it verified. It uses the same digest key and the same normalisation as M-1's verified address (`normaliseVerifiedEmail`, `emailDigest`). It is never the address itself |
| `digest`, `group_digest` | domain-separated HMACs of source fields and of sorted retained identities respectively |
| `invocation` | the import write that created this row |
| `expires_at` | 30 days after the offer is written (migration 0415). An open offer past it is neither listed, accepted nor declined, and the next M-4 write hands it to staff (§4) |
| `state` | `open`, `claimed` (with `claimed_by`, `claimed_at`, `grant_ref`), `declined` (with `declined_by` and `declined_at`), `withdrawn` (with `withdrawn_at`, `withdrawn_reason` and `replaced_by`, below) |

Rules for the mapper (pure, importer's `m4-access-offers.ts`):
- An offer is made only when:
  - the link's company was imported;
  - for a store offer, the store was imported and is not removed;
  - the person is live in legacy. Which check applies depends on the source:
    - a `member` or `store_pointer` offer names a `contact_uuid`, so `contact.deleted = 0`;
    - a `store_manager` row has no contact. Its liveness is the row itself: it is live while legacy still has it, and a hard delete makes it gone (§4). If the legacy schema gives `store_manager` its own soft-delete or status column, that column applies too. The importer confirms this against the legacy schema before building, and the mapper's tests pin whichever applies;
  - legacy has a verified address;
  - the address normalises: `normaliseVerifiedEmail` returns a value (non-ASCII addresses and addresses over 254 characters return null), so `emailDigest` can hash it.
- Otherwise the row makes no offer, and is reported with its own rule code:
  - `access.noCompany`
  - `access.noStore`
  - `access.personDeleted`
  - `access.unverified`
  - `access.unnormalisable`, a verified address that `normaliseVerifiedEmail` turns to null. Its `email_hmac` is null, `emailDigest` is never called on it, and it is never an offer.
  - `access.emailDuplicate`, when two eligible rows on one company share an address HMAC; neither is made an offer.
- `access.unverified`, `access.unnormalisable`, `access.pointerOnly` and `access.emailDuplicate` rows (a live person on a live company or store, but no address a claimant may match) become **review items** instead (below). The other codes make nothing: there is nobody to give access to.
- Planning reads no destination. It reports eligibility, binds the source digests and rules into a keyed plan identity and never predicts the claim policy. A write reads the effective policy once under the writer lock, records it as `accessPolicy` in its receipt and validates the live mappings before applying company duplicate rules. Only a current, fully signed-off `offer` permits an offer.
- Under `staffOnly`, a row that would have been an offer (live, imported, with a verified address and no duplicate) becomes a review item with reason **`access.staffOnlyPolicy`**. No offer is written.

New table `legacy_access_review`, a **staff-only queue**, separate from the offers. It is the only record staff work from, and no claimant path can read or act on it:

| Column | Value |
|---|---|
| `id` | uuid, from its own sequence space (it is never an offer id) |
| `source`, `legacy_table`, `legacy_id`, `org_id`, `store_id`, `digest`, `group_digest`, `invocation` | as for an offer |
| `reason` | `access.unverified`, `access.unnormalisable`, `access.pointerOnly` (a verified `store_pointer` with no matching `store_manager` row: legacy managers signed in only as `store_manager` rows, so the pointer alone never becomes an offer, under any policy), `access.emailDuplicate`, `access.staffOnlyPolicy` (a verified row routed to staff because the claim policy is `staffOnly`), or `access.offerExpired` (an offer left unclaimed past `expires_at`, §4; it takes the place of an offer only, so every other reason wins). Exactly one reason per item; the mapper picks the first that applies in that order. `access.pointerOnly` needs migration 0414 |
| `email_hmac` | **none.** The item carries no address digest, so no lookup can match it to a signed-in person |
| `contact_display` | the legacy name and address as legacy holds them, so staff can identify the person. Readable only through the staff store below, and never hashed or compared |
| `state` | `open`, `assigned` (with `assigned_to`, `assigned_by`, `assigned_at`, `evidence`, `grant_ref`), `dismissed` (with `dismissed_by`, reason code), `withdrawn` (with `withdrawn_at`, `withdrawn_reason` and `replaced_by`, below) |

- Its store lives in `packages/db/src/access/legacy-access-review.ts` and is exported only to staff server actions on the Access pages, behind the staff gate those pages already use. No role, scope or capability is added. Nothing in the "Your access" page, the offers store or any claimant action imports it, and a check in the suite fails if one does.
- **History and the current record.** Neither table ever deletes a row. A `withdrawn` offer or review item is history:
  - `withdrawn_reason` is `changed` (its source changed), `policy` (the claim policy changed), `group` (its duplicate group changed), `revoked` (legacy no longer gives the access) or, for an offer only, `expired` (unclaimed past `expires_at`);
  - `replaced_by` names the offer or review item inserted in its place, in either table. A `revoked` row has none at first, because nothing replaces it. If legacy later gives the access back (`allow_access` 1 → 0 → 1, say), the write that inserts the new current row also sets the revoked row's `replaced_by` to it, in the same transaction. That is the only change ever made to a withdrawn row.
  - So a source row's history can be followed from its first record to its current one by `replaced_by`. The same rows are also read by `(legacy_table, legacy_id)` in `created_at` order, which is how the staff page and the proof read them.
- **Exactly one current record per source row.** For each `(legacy_table, legacy_id)`, at most one row across both tables is *current*. That means an offer that is `open`, `declined` or `claimed`, or a review item that is `open`, `assigned` or `dismissed`. Withdrawn rows are not current, and any number of them may exist.
  - The database enforces it with a small table, `legacy_access_current` (`(legacy_table, legacy_id)` primary key, `kind` offer or review, `record_id`). Deferred foreign keys connect each live row to its pointer in both directions. Both changes must commit together.
  - Only a current row is actionable: a claimant sees and accepts only a current open offer, and staff may assign a current open record and dismiss only a current open review. Every action re-reads `legacy_access_current` under its row lock.
- One person on several companies gives one offer per link, as contacts do today. There is no default company (OR-F3).
- `store_manager` and `store.store_manager_uuid` for the same store and address give one offer. The manager wins first. The pointer contributes only `access.storeDuplicate`. A pointer that is retained (no matching manager) is a staff item, `access.pointerOnly`: the legacy manager app's identity is `common\models\StoreManager` and its store is `store_manager.store_id` (studenthub 55119d3, `manager/config/main.php:28`), so `store.store_manager_uuid` was never a sign-in. Company duplicate groups are then formed from the retained sources, pointers included, so a member sharing a pointer's address also goes to staff. Repeat the collapse on every refresh, including when a manager changes address or disappears.

## 3. How an offer becomes a grant (identity)

Access comes from exactly one of two separate records, each with its own path. A name is never used to match, and there is no fuzzy match.
1. **An offer, by verified address, with an explicit accept (only if D2 allows it).** The person signs in with Universe, and their current Universe address must be verified by Universe itself (`email_verified = true` from OIDC). A `legacy_import` verification does not count. On "Your access", they see each open offer whose `email_hmac` equals the HMAC of their address: the company (and store) and the access it gives. They accept or decline each one, and nothing is granted without the accept.
   - Claims require `verified`, `source = 'oidc'` and `email = principal_email_key(principals.email)` together. The shared `emailVerifiedSql` permits legacy verification elsewhere and is intentionally unchanged. A decline is current and hidden. Only a source, policy or group change can replace it.
   - The gateway uses the optional `M4_CONTACT_DIGEST_KEY`. Missing disables the section. Malformed configuration prevents startup. The importer persists a domain-separated key fingerprint. A mismatch suppresses offers and logs `access.digestKeyMismatch`. The M-1 lookup HMAC is unchanged. The source, group, fingerprint and plan use separate labels.
   - It does not join identities on email at import time. The data map forbids that ("no identity joins"), and at import the offer is not tied to anyone.
2. **A review item, by staff disposition only.** A review item is never shown to, matched for, or claimable by a signed-in person, even one whose verified Universe address equals the legacy address. Staff open the queue on a staff Access page, identify the person outside the system (for example a call to the company's owner), and either:
   - **assign** the item to an existing principal, with an evidence note (what identified them) and a reason; or
   - **dismiss** it, with a reason code.
   This mirrors the M-3 staff link for candidates. The same staff path can also assign an open offer whose owner's Universe address differs from the legacy one.

Staff must pass `mayOpenAccessAdmin`. Assignment also requires `grantCatalogue` for the exact role and scope or `mayManageStoreAccess` for that store. Self-assignment is forbidden. A signed, single-use confirmation binds the request and preview. A change of authority is rechecked under lock.

Both grant paths use one transaction with the existing tree, company and sorted principal lock order. They check the current pointer, record state, account pause, active store, live organization, current decisions and latest import status. A grant already held at the same or wider scope needs only the receipt of acceptance or assignment. A new grant writes all of the following together.


- `grants`, or `store_manager_access` for a store offer;
- `authorization_mutation_audit` and `access_grant_events`, with the reason "legacy access, imported" and the offer or review item id (and, for a staff assignment, the staff principal and the evidence note).

The offer is set to `claimed`, or the review item to `assigned`, in the same transaction. A claim re-checks the company's liveness and, for a store, the store's status. It never changes `ROLES`, `GRANT_SCOPES`, the grants CHECKs, `resolveActiveContext` or the audit constraint: `org-owner`, `subtree` and `store-manager` already exist.

**No notices.** The import and every re-run write no outbox row, email or notification. An offer is visible only to a signed-in person whose verified address matches, and to staff. A review item is visible to staff only. Whether to tell legacy members before cutover is a comms decision, outside this design.

## 4. Refreshes (M-7) and idempotency

- **Expiry.** An open offer past `expires_at` is withdrawn (`expired`) and replaced by a review item with reason `access.offerExpired`. That item stays while the source row is unchanged, whatever the policy, so an expired offer never reopens by itself; a changed legacy row is new evidence and is re-derived by §2 with a fresh 30-day window. The expiry is a fact about the source, not about whichever item is current: the write that sees the offer lapse records it in `legacy_access_expiries` (offer id, source table and id, digest, company, store, invocation; append-only), whatever reason that write derives, and from the lapsed offer's own source, before that write's result is applied: so a write that sees the lapse together with a changed or removed source still records it, and a later restoration of the original source stays with staff. Claimed and assigned records, and their grants, are never touched by a lapse. A lapsed offer on an unchanged source is withdrawn as `expired` even when the same write derives another staff reason (policy, duplicate group); the staff item keeps that reason. One clock decides a write: its transaction start (`now()`) is both when its offers lapse and every retirement's `withdrawn_at`. Offers written before migration 0415 count their 30 days from `created_at`. A staff dismissal stands through a reason-only change (policy or duplicate group); only a change to, or the removal of, its own source re-derives it.

  **Mixed versions (rollout and rollback).** Migration 0415 enforces the lapse in the database, so no build can undo it: a lapsed open offer can be neither claimed nor declined (`legacy access offer lapsed`), an open offer retired at or after its deadline must have its lapse recorded by commit (a deferred check), and no offer can be written for a source with a recorded lapse (`legacy access offer source lapsed`). An older gateway therefore fails closed on a lapsed offer, and an older importer's write fails rather than reverting an expiry. An importer that predates the 0417 handoff is never activated, so access stays off under it. Rolling back the code keeps 0415, its ledger and its guards; rolling back the migration is not supported once an offer has lapsed. Every later write applies `access.offerExpired` to a source whose digest, company and store match a recorded expiry, so no change of queue reason (policy, duplicate group) can renew the invitation. A review item whose reason changes is re-derived (`policy`), so the item names the reason in force. Claimed, declined and withdrawn offers never expire. A pending invitation that never lapsed would let a reassigned mailbox claim years later (independent Opus review, condition 5.1).

The ledger is `legacy_access_current` plus the keyed source and group digests on each record. `legacy_id_maps` resolves companies and stores only for this step. A contact may already occupy the member link key there. The following transitions run under the M-4 writer lock.

**Open rows are re-derived, never patched.** For every open offer or open review item whose source digest changed, or whose claim policy changed (below), the write runs the §2 rules again on the current legacy row under the **currently recorded** claim policy. The result replaces the open row:
- the same record, with the same reason and digest: unchanged;
- anything else: the open row is set to `withdrawn` (`withdrawn_reason` `changed`, `policy` for a policy change, or `group` for a duplicate group change), the §2 result is inserted, the withdrawn row's `replaced_by` names it, and `legacy_access_current` points at it, all in one transaction. The withdrawn row stays as history. That is an offer only if the policy is `offer` and the row is eligible; otherwise a review item with its §2 reason (`access.unverified`, `access.emailDuplicate` or `access.staffOnlyPolicy`); or nothing, for a row §2 makes nothing of.

No refresh ever writes an offer while the policy is `staffOnly`.

**Duplicate groups are re-derived together.** `access.emailDuplicate` depends on the other rows of the same company with the same address HMAC, not on a row's own digest. So the write also keys each eligible row by its **group** (company, plus address HMAC), and when a group's membership changes (a row is added, removed, moved to another company, or gains or loses that address), every open row in the group is re-derived as above:
- a second row joining a group that had one open offer: the offer is withdrawn (`group`), and both rows become `access.emailDuplicate` review items;
- a group falling back to one row: its `access.emailDuplicate` item is withdrawn (`group`), and the row is re-derived (an offer under `offer`, an `access.staffOnlyPolicy` item under `staffOnly`);
- a claimed offer or an assigned item in a group that changes is not re-derived. It is **held** as `stale.legacy_access`, like any other change under it.

| Legacy change | Offer `open` or review item `open` | Offer `claimed` or review item `assigned` |
|---|---|---|
| unchanged | unchanged | unchanged |
| a new member or manager | the §2 result inserted, under the recorded policy | — |
| the legacy address becomes verified, or loses its verification | re-derived under the recorded policy, reported. Newly verified: one offer under `offer`, one `access.staffOnlyPolicy` item under `staffOnly`. Newly unverified: one `access.unverified` item, under either policy | **held**: reported as `stale.legacy_access` |
| changed (another store, another verified address, access unknown) | re-derived under the recorded policy: the old row is withdrawn (`changed`) and the §2 result inserted, reported | **held**: reported as `stale.legacy_access` |
| access turned off (`allow_access` 1 → 0), link or manager row hard-deleted, person deleted, company or store removed | withdrawn (`revoked`, with no `replaced_by`), and the source has no current record, reported | **held**: reported as `stale.legacy_access` |

- A held row is never revoked by the import. The grant may already be in use, and an owner may have changed it since. The write ends `incomplete` (exit 3), the private report names the legacy ids, and promotion is held. This matches the brand-link and person-contact stale checks.
- Owners or staff review an existing grant through Access. The current `m4 dispose` handles only stale candidate contacts. It cannot clear an access hold, and changing a grant alone cannot clear the import discrepancy.
- An open or declined offer or open review item can be withdrawn by the import without a hold, because nobody holds anything through it. A dismissed review item is current: it stays dismissed unless its row changes, in which case it is withdrawn (`changed`) and re-derived like an open one, and its dismissal stays in the history.
- A third write on the same rows changes nothing.
- A change of claim policy re-derives every open row, as above. In effect, `staffOnly` to `offer` withdraws each open `access.staffOnlyPolicy` item (`policy`) and inserts its offer, and `offer` to `staffOnly` withdraws each open offer and inserts its `access.staffOnlyPolicy` item. An `access.unverified` or `access.emailDuplicate` item is re-derived to itself and stays. An assigned item or a claimed offer is not moved, and its grant is not touched.
- The member half shares its source rows with the importer's `stale.company_contact` check (findings 2 and 3). A link whose access turns on is then both stale as a contact and independently mapped for access. The two checks report it independently.

## 5. Proof (dry run, gate `dryRun`)

`packages/db/test/postgres-import-m4-access-offers.test.ts` runs through the operator CLI in a database of its own (`isolatedImportDatabase`), on the ownership ledger, with these journeys:
- Baseline:
  - a member, a store manager (`store_manager` row) and a store pointer each give one offer;
  - an unverified address, a deleted person and a sub-company store manager each go where §2 says. The sub-company manager's offer is on the store's own company, not the parent.
- Claim:
  - a matching Universe-verified address sees and accepts the offer, and the grant and the audit rows are written in one transaction;
  - a `legacy_import`-only verification, a different address and a decline each grant nothing;
  - a staff assignment writes the grant with its reason.
- **Unverified, end to end (no self-claim, then staff).** Legacy has a member whose address is not verified:
  1. the write makes a review item (`access.unverified`) and no offer;
  2. that person signs in with a Universe-verified address equal to the legacy one: "Your access" shows nothing, and a claimant action called directly with the review item's id is refused (`notFound`), with no grant and no audit row;
  3. a principal who is not staff cannot list or assign the queue;
  4. staff assign the item to that principal with an evidence note: the grant, the audit row with the staff principal and the evidence, and `assigned` are written in one transaction;
  5. a third write changes nothing, and a refresh that verifies the address holds the write as `stale.legacy_access` instead of making an offer.
- **Claim policy `staffOnly` (D2 unrecorded or refused), end to end.** Legacy has a live member with a verified address and no duplicate:
  1. the write makes no offer, and exactly one review item with reason `access.staffOnlyPolicy`; the receipt records the policy;
  2. a second and a third write on the same rows replay to the same single item (same id, same reason, same digest), with no offer and no second item;
  3. that person signs in with the matching Universe-verified address: "Your access" shows nothing, and a direct claim with the item's id is refused (`notFound`);
  4. a staff assignment before all three decisions are recorded refuses (`access.notSignedOff`) and writes nothing; the item stays `open`;
  5. once all three decisions are recorded (in the test, by the fixture's decision rows), the same staff assignment writes the grant with the D1 role, the audit row with the staff principal and evidence, and `assigned`, in one transaction;
  6. setting the policy to `offer` afterwards leaves the assigned item and its grant as they are.
- A policy switch on an open item, both ways, moves it as §4 says, with nothing left in the other record.
- **Open-row transitions on refresh** (next to the assigned case in step 5 above, which is held). Each is pinned with the receipt counts, the withdrawn row's reason, and the one row inserted:
  - an open `access.unverified` item whose address becomes verified, under `staffOnly`: it is withdrawn (`changed`), exactly one `access.staffOnlyPolicy` item is inserted, and **no offer** is written;
  - the same under `offer`: the item is withdrawn, and exactly one offer is inserted;
  - an open `access.staffOnlyPolicy` item, or an open offer, whose address loses its verification: it is withdrawn, and exactly one `access.unverified` item is inserted, under either policy;
  - an open row whose source changes otherwise (another store, another verified address): it is re-derived under the recorded policy, and under `staffOnly` the result is again an item, never an offer;
  - a replay of each changes nothing.
- **Review to offer to review, round trip** (GPT review 6518261452), under the `offer` policy:
  1. a member with an unverified address gives review item A (`access.unverified`), current;
  2. the address becomes verified: A is `withdrawn` (`changed`, `replaced_by` offer B), offer B is inserted and current;
  3. the address loses its verification: B is `withdrawn` (`changed`, `replaced_by` C), review item C (`access.unverified`) is inserted and current;
  4. after each step, the source has exactly one current row (`legacy_access_current` names it), and every earlier row is still there, `withdrawn`, with its reason and `replaced_by`. Following `replaced_by` from A gives A, then B, then C;
  5. a claimant's "Your access" lists B only while B is current; after step 3 a direct accept of B is refused (`notFound`), and staff can act on C but not on A;
  6. an unchanged replay after step 3 inserts nothing, withdraws nothing, and leaves `legacy_access_current` as it was.
- **Revoke and restore** (CodeRabbit review 6518296105). A member's open offer D; legacy turns `allow_access` 1 → 0: D is withdrawn (`revoked`, no `replaced_by`) and the source has no current record; legacy turns it back to 1: offer E is inserted and current, and D's `replaced_by` now names E, in the same transaction. Reading by `legacy_id` gives D then E, and following `replaced_by` from D gives E. An unchanged replay changes nothing.
- **Duplicate group changes** (CodeRabbit 5062250048). Each is pinned with the receipt counts, the withdrawn rows and the rows inserted:
  - under `offer`, a company with one open offer for an address gains a second link with the same verified address: the offer is withdrawn (`group`), and exactly two `access.emailDuplicate` items are current, with no offer;
  - one of the two links is then removed from legacy: the removed link's item is withdrawn (`revoked`), the other's item is withdrawn (`group`), and exactly one offer is inserted for it; under `staffOnly`, it is one `access.staffOnlyPolicy` item instead;
  - the second link moves to another company: both groups are re-derived, and each company ends with one row for the address;
  - a group change under a claimed offer holds the write as `stale.legacy_access`, and changes nothing;
  - a replay of each changes nothing.
- **Unnormalisable address.** A verified legacy address that `normaliseVerifiedEmail` turns to null (a non-ASCII address, and one over 254 characters) gives one `access.unnormalisable` review item with a null `email_hmac`, no offer under either policy, and no throw from `emailDigest`.
- **Store manager liveness.** A `store_manager` row is live while legacy has it (with its soft-delete or status column, if the schema has one), and a hard delete withdraws its open offer or holds its claimed one; no `contact.deleted` check is applied to it.
- A staff dismissal leaves no grant, and the item stays dismissed on an unchanged re-run.
- Without the complete set of decisions, an accept and a staff assignment both refuse (`access.notSignedOff`) and write nothing.
- Each §4 row, for an open and a claimed offer, with the exit code, the counts, the offer states and every public table pinned row for row.
- No receipt or offer row carries an address, name or legacy credential. No outbox row is written.
- The mutation harness is a renamed copy of the brand delta harness: ownership ledger, quiesce, exit-time retirement and owner token. Each rule above has a mutant killed by its own pinned assertion.
- `postgres-import-m4-contact-access-delta.test.ts` is re-pinned: the `MEMBERS` journey then shows the offers.

## 6. Open decisions and questions

No migration, environment setting or seed chooses a value. **The operator entry is dormant:** `tools/legacy-import/m4 accessdecision` refuses every run (`refused.decisionUnpinned`) because `ACCESS_DECISIONS_ENABLED` is pinned `false` in code, not by an env setting. It stays dormant until a reviewed design names who may record a decision: authenticated operator admins checked under the writer lock, each row recording its operator, and a D3 signer other than the D1 recorder. The [recorder design](legacy-access-recorder-design.md) is built (migration 0416, the gateway authorize page and `M4_ACCESS_AUTHORIZATION`) with the gate still pinned `false`; enabling it is a separate change. Since migration 0420, operator staff (a staff grant at subtree scope on `root`) may record D1 and D2. Only the operator admin signs off D3, which names the latest D1 and D2. All of it happens on `root` only (recorder design §8). Until then the claim policy stays `staffOnly` and no grant is written. Scratch suites inject the gate. Once enabled, the entry uses the write destination, operator, key, build and single-writer checks. It takes the write settings without an expected plan, plus the one-time `M4_ACCESS_AUTHORIZATION` from the authorize page, `M4_ACCESS_DECISION`, `M4_ACCESS_VALUE`, `M4_ACCESS_DESK_URL` (a comment on desk issue #1293, the successor of the full desk PR #393; #393 comments stay valid; migration 0418 accepts both in the decision and authorization CHECKs) and `M4_ACCESS_LINEAR_ID`. The highest revision of each decision is current. D3 must repeat the current D1 value and reference its exact revision. Even changing D1 back requires a fresh D3. D1 and D3 also gate the fixed store grant. An unreadable or missing choice cannot authorize anything. Its refusals, each writing nothing and leaving the authorization unused: `refused.decision` (a missing or malformed token or decision), `refused.decisionAuthorization` (unknown, used, expired, another target or operator organization, a mismatched decision, value or link, or a sign-off of a replaced D1), `refused.decisionOperator` (no longer an operator admin, checked by the CLI and again by the insert trigger), `refused.decisionSigner` (a sign-off by the D1's own recorder) and `refused.decisionValue` (a value the table refuses).

- **D1. Role for a legacy member.** Undecided. The candidates are `org-owner` with `subtree` (legacy gives a contact with access the whole employer app for their company and its sub-companies) and `recruiter` (fewer rights; an owner promotes them later). Store offers are `store-manager` with `self`, which also needs D3. D1 is decided from the §7 comparison, and the narrowest role that covers what legacy members actually did is preferred.
- **D2. Verified address as a claim.** Undecided. Is an explicit accept on a Universe-verified address acceptable, given the data map's "no identity joins" rule? The case for it: it is the native invitation's own proof, applied after import, not a join made at import. If it is refused, or until it is recorded, the claim policy is `staffOnly`: no offer is written, every verified row is a review item with reason `access.staffOnlyPolicy`, and staff may grant access only once D2 is explicit and the other two decisions agree.
- **D3. Capability sign-off.** See §7. Until it is recorded, no grant is written by either path.
- **Accepted import.** A claim or assignment requires the singleton `legacy_import_last_write` to be `ok` and the legacy access handoff (migration 0417) to name that same invocation as both reconciled and activated, under shared row locks in the grant transaction. The access import stamps the reconciled invocation in its own transaction and clears any activation. `m4 write` activates it only after the `ok` receipt is published (as `access: "pending"`). The handoff row is the authority: a missing or failed final receipt means unknown until reconciled, and `m4 accessstatus` reconciles it from that row without replaying the write (evidence doc). So neither an importer that skips the access step nor a write interrupted between `ok` and its receipt can enable access. A later clean full write accepts unchanged records created earlier. An interrupted write stays `started`, or `ok` but not activated. An incomplete or refused write blocks every grant. Refused rows outrank held access: a write with a conflict or refusal ends `refused_rows` even when a record is also held as `stale.legacy_access`, so neither `m4 dispose` nor `m4 promote` accepts it. The existing contact-only promotion command has no role in activating offers.

## 7. Legacy-to-Platform capability comparison (required before any grant)

Before any grant is written, the access lane writes `docs/parity/access/legacy-member-capability-comparison.md`. It has one row per action a legacy company member (employer app) or store manager (manager app) can take, with:
- the legacy evidence (controller and action, and the scope check it uses: own company, sub-companies, one store);
- the Platform capability that covers it, and which role and scope hold that capability (from `ROLES` and the capability map, read only);
- for each candidate role in D1: covered, not covered, or **broader** (the role grants something legacy did not).

Every "broader" cell is listed, with what it would expose.

Explicit sign-off is required before any role broader than what legacy granted is used: Khalid's, recorded on the desk (issue #1293, the successor of #393) and in Linear. Without matching sign-off the item stays with staff and cannot be assigned. The comparison changes no role or capability: `ROLES`, `GRANT_SCOPES` and the capability map are read, never edited.

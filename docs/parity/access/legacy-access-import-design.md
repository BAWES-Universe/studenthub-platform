# Design: importing legacy company members and store managers as access (M-4 / M-7)

Status: proposal for review (GPT Dot on desk #393, then the importer lane). Docs only: nothing here is built.

Three things are **open decisions**, not defaults (§6): the role a legacy member gets (D1), whether a verified address may be claimed by its owner at all (D2), and the sign-off of a capability comparison (D3, §7). Until D1 and D3 are recorded, neither path below writes a grant. The import may still write offers and review items, which hold no access.
Owner: access lane, for the offers table, the claim and the grant write. The M-4 step that reads legacy belongs to the importer lane.
Why: `docs/parity/cutover/contact-access-delta-evidence.md` (added by #1250, which lands with or before this design), finding 1. No step imports legacy company members (`company_contact.allow_access = 1`) or store managers as access. At cutover, each of them would have no StudentHub access until someone invites or grants them again.

## 1. What legacy holds

| Source | Columns read | Meaning in legacy |
|---|---|---|
| `company_contact` | `company_contact_uuid`, `contact_uuid`, `company_id`, `allow_access`, `updated_at` (all read by M-4 today) | `allow_access = 1`: the contact signs in to the employer app for this company. Employer pages resolve "my company plus my sub-companies" (`company/models/Company.php:103-130`, organizations doc §3). |
| `contact` | `contact_uuid`, `contact_name`, `contact_email`, `contact_email_verification`, `deleted` (`contact_email_verification` is new; the rest are read today, `M4_SOURCES.contact` in `tools/legacy-import/src/m4-run.ts`) | The person and their sign-in address. |
| `store_manager` (not read today) | `store_manager_uuid`, `store_id`, `company_id`, `name` (nullable, `string(100)`), `email`, `email_verification`, `updated_at` (data map `fields.csv`, migration `m240422_190025_manager.php`) | A manager-app sign-in for one store. `company_id` is the **parent** company for a sub-company store (OR-F9), so it is never used to place the grant. |
| `store` | `store_manager_uuid` (not read today) | An older pointer from a store to the `contact_uuid` of its manager. |

No credential column is read: no password hash, auth key, reset token or OTP (data map: DROP). A name (`contact.contact_name`, `store_manager.name`) is read only for a review item's `contact_display`, never for matching. A `store_pointer` source takes its name from the `contact` row it points to.

## 2. What it becomes

The import writes **offers** and **review items**, not grants. A grant needs a principal, and a legacy member has none until they sign in with Universe. Nothing links a legacy contact to a principal today: `legacy_account_links` is for candidates only.

New table `legacy_access_offers`. Migration from the access lane's range, owned by the access lane, written by the importer's step through a store in `packages/db/src/access`:

| Column | Value |
|---|---|
| `id` | uuid |
| `source` | `member` (a `company_contact` link), `store_manager` (a `store_manager` row) or `store_pointer` (a `store.store_manager_uuid`) |
| `legacy_table`, `legacy_id` | the source's table (`company_contact`, `store_manager` or `store`) and its id: the link uuid, the `store_manager_uuid`, or `<store_id>:<contact_uuid>` |
| `org_id` | the company, from the id map (`company`) for a member. For a store offer, **the store's own company**, from the id map (`store`), never `store_manager.company_id` |
| `store_id` | for a store offer, from the id map (`store`), otherwise null |
| `role`, `scope` | **not set by the import.** They are written at grant time from the D1 decision and the D3 sign-off (§6, §7). Until both are recorded, no grant is written, whatever the offer |
| `email_hmac` | the HMAC of the legacy address, only when legacy marks it verified. It uses the same digest key and the same normalisation as M-1's verified address (`normaliseVerifiedEmail`, `emailDigest`). It is never the address itself |
| `digest` | of the source row's fields above, so a re-run can tell a change |
| `state` | `open`, `claimed` (with `claimed_by`, `claimed_at`, `grant_ref`), `declined` (with `declined_by`, `declined_at`), `withdrawn` (with `withdrawn_at`, `withdrawn_reason` and `replaced_by`, below) |

Rules for the mapper (pure, importer's `m4-access-offers.ts`):
- An offer is made only when:
  - the link's company was imported;
  - for a store offer, the store was imported and is not removed;
  - the person is live in legacy. Which check applies depends on the source:
    - a `member` or `store_pointer` offer names a `contact_uuid`, so `contact.deleted = 0`;
    - a `store_manager` row has no contact. Its liveness is the row itself: it is live while legacy still has it, and a hard delete makes it gone (§4). The data map declares no soft-delete or status column on `store_manager`. If the runtime schema has one, it applies too. The importer confirms this against the legacy schema before building, and the mapper's tests pin whichever applies;
  - legacy has a verified address;
  - the address normalises: `normaliseVerifiedEmail` returns a value, so `emailDigest` can hash it. It returns null for a non-ASCII address and for one over 254 characters, and such a row is `access.unnormalisable` (below).
- Otherwise the row makes no offer, and is reported with its own rule code:
  - `access.noCompany`
  - `access.noStore`
  - `access.personDeleted`
  - `access.unverified`
  - `access.unnormalisable`, a verified address that `normaliseVerifiedEmail` turns to null. Its `email_hmac` is null, `emailDigest` is never called on it, and it is never an offer.
  - `access.emailDuplicate`, when two eligible rows on one company share an address HMAC; neither is made an offer.
- `access.unverified`, `access.unnormalisable` and `access.emailDuplicate` rows (a live person on a live company or store, but no address a claimant may match) become **review items** instead (below). The other codes make nothing: there is nobody to give access to.
- The **claim policy** says whether a verified row may become an offer. It has two values, `offer` and `staffOnly`, and is stored as a single row with the decision reference that set it (desk #393 comment and Linear issue). The import reads it at the start of each write and records it in the receipt. Only `offer` lets an offer be written, and `offer` can be set only by recording D2 as allowed. While D2 is unrecorded or refused, the policy is `staffOnly`. That is the no-self-claim case, not an implementation of D2.
- Under `staffOnly`, a row that would have been an offer (live, imported, with a verified address and no duplicate) becomes a review item with reason **`access.staffOnlyPolicy`**. No offer is written.

New table `legacy_access_review`, a **staff-only queue**, separate from the offers. It is the only record staff work from, and no claimant path can read or act on it:

| Column | Value |
|---|---|
| `id` | uuid, from its own sequence space (it is never an offer id) |
| `source`, `legacy_table`, `legacy_id`, `org_id`, `store_id`, `digest` | as for an offer |
| `reason` | `access.unverified`, `access.unnormalisable`, `access.emailDuplicate`, or `access.staffOnlyPolicy` (a verified row routed to staff because the claim policy is `staffOnly`). Exactly one reason per item; the mapper picks the first that applies in that order |
| `email_hmac` | **none.** The item carries no address digest, so no lookup can match it to a signed-in person |
| `contact_display` | the legacy name and address as legacy holds them, so staff can identify the person: `contact.contact_name` for a `member` or `store_pointer`, `store_manager.name` for a `store_manager` (the address alone when the name is null). Readable only through the staff store below, and never hashed or compared |
| `state` | `open`, `assigned` (with `assigned_to`, `assigned_by`, `assigned_at`, `evidence`, `grant_ref`), `dismissed` (with `dismissed_by`, reason code), `withdrawn` (with `withdrawn_at`, `withdrawn_reason` and `replaced_by`, below) |

- Its store lives in `packages/db/src/access/legacy-access-review.ts` and is exported only to staff server actions on the Access pages, behind the staff gate those pages already use. No role, scope or capability is added. Nothing in the "Your access" page, the offers store or any claimant action imports it, and a check in the suite fails if one does.
- **History and the current record.** Neither table ever deletes a row. A `withdrawn` offer or review item is history:
  - `withdrawn_reason` is `changed` (its source changed), `policy` (the claim policy changed), `group` (its duplicate group changed) or `revoked` (legacy no longer gives the access);
  - `replaced_by` names the offer or review item inserted in its place, in either table. A `revoked` row has none at first, because nothing replaces it. If legacy later gives the access back (`allow_access` 1 → 0 → 1, say), the write that inserts the new current row also sets the revoked row's `replaced_by` to it, in the same transaction. That is the only change ever made to a withdrawn row.
  - So a source row's history can be followed from its first record to its current one by `replaced_by`. The same rows are also read by `(legacy_table, legacy_id)` in `created_at` order, which is how the staff page and the proof read them.
- **Exactly one current record per source row.** A source row is identified by `(legacy_table, legacy_id)`, as the id map identifies rows: `legacy_table` is `company_contact` for a `member`, `store_manager` for a `store_manager` and `store` for a `store_pointer`, so ids from different tables never collide. For each source row, at most one row across both tables is *current*. That means an offer that is `open`, `claimed` or `declined`, or a review item that is `open`, `assigned` or `dismissed`. Withdrawn rows are not current, and any number of them may exist.
  - The database enforces it with a small table, `legacy_access_current` (primary key `(legacy_table, legacy_id)`, `kind` offer or review, `record_id`). Both record tables carry `legacy_table` too. It is written in the same transaction that inserts a current row or withdraws one.
  - Only a current row is actionable: a claimant sees and accepts only a current open offer, and staff act only on a current review item. Every action re-reads `legacy_access_current` under its row lock.
- One person on several companies gives one offer per link, as contacts do today. There is no default company (OR-F3).
- `store_manager` and `store.store_manager_uuid` for the same store and address give one offer. The pair is reported as `access.storeDuplicate` and kept once. The order of the rules:
  1. **The store pair collapses first.** Where a `store_manager` row and a `store_pointer` name the same store and the same address HMAC, the `store_manager` row is the **retained source**. The pointer is reported as `access.storeDuplicate` and makes no offer and no review item.
  2. **Then the company duplicate rule** (`access.emailDuplicate`) runs on the retained sources only. A collapsed pair therefore counts once, and never sends itself to review. It is still a duplicate of any other retained row on the same company with the same HMAC.
  3. **On a refresh**, the collapse is re-run first, and the retained source is the one re-derived (§4). If the `store_manager` row goes away or its address changes, the pointer becomes the retained source, or a source of its own if the addresses now differ, and is re-derived with its group. Where §4 allows re-derivation (an open or declined offer, or an open or dismissed review item), the old current record is withdrawn (`changed` or `group`), and the pointer's `access.storeDuplicate` report ends. A **claimed** offer or an **assigned** item is never withdrawn this way: it keeps the §4 hold (`stale.legacy_access`, exit 3), and the pointer is not re-derived until that hold is disposed of.

## 3. How an offer becomes a grant (identity)

Access comes from exactly one of two separate records, each with its own path. A name is never used to match, and there is no fuzzy match.
1. **An offer, by verified address, with an explicit accept (only if D2 allows it).** The person signs in with Universe, and their current Universe address must be verified by Universe itself (`email_verified = true` from OIDC). A `legacy_import` verification does not count. `emailVerifiedSql` accepts any verified source, `legacy_import` included, so the claim checks its own condition: the principal's current address has a verification with `source = 'oidc'`. On "Your access", they see each open offer whose `email_hmac` equals the HMAC of their address: the company (and store) and the access it gives. They accept or decline each one, and nothing is granted without the accept.
   - The claim compares HMACs, so the gateway needs the same digest key as M-4 (`M4_CONTACT_DIGEST_KEY`), which it does not have today. It gets an optional key of its own, checked at start against the key fingerprint M-4 records, and without it the offer path is off (every row stays with staff).
   - **A decline is kept.** Declining sets the offer to `declined` (with `declined_by` and `declined_at`). A declined offer is current, so `legacy_access_current` still names it, but it is no longer listed on "Your access" and cannot be accepted. An unchanged re-run re-derives it to the same record and leaves it `declined`, so the offer is never recreated. Only a change of its source (a new digest, policy or group, as §4 says) withdraws it (`changed`, `policy` or `group`) and re-derives it. A new offer made that way is a different offer, and the decline stays in the history.
   - This is the same proof a native company invitation relies on today (`emailMatches` against the Universe address), so it adds no weaker path.
   - It does not join identities on email at import time. The data map forbids that ("no identity joins"), and at import the offer is not tied to anyone.
2. **A review item, by staff disposition only.** A review item is never shown to, matched for, or claimable by a signed-in person, even one whose verified Universe address equals the legacy address. Staff open the queue on a staff Access page, identify the person outside the system (for example a call to the company's owner), and either:
   - **assign** the item to an existing principal, with an evidence note (what identified them) and a reason; or
   - **dismiss** it, with a reason code.
   Plain staff can give company roles only at `self` scope, so if D1 is `org-owner` with `subtree`, the assignment is made by an operator admin. This mirrors the M-3 staff link for candidates. The same staff path can also assign an open offer whose owner's Universe address differs from the legacy one.

Both paths write through the existing grant transaction, as the Access page and invitation accept do, and only once D1 and D3 are recorded:

- `grants`, or `store_manager_access` for a store offer;
- `authorization_mutation_audit` and `access_grant_events`, with the reason "legacy access, imported" and the offer or review item id (and, for a staff assignment, the staff principal and the evidence note).

The offer is set to `claimed`, or the review item to `assigned`, in the same transaction. A claim re-checks the company's liveness and, for a store, the store's status. It never changes `ROLES`, `GRANT_SCOPES`, the grants CHECKs, `resolveActiveContext` or the audit constraint: `org-owner`, `subtree` and `store-manager` already exist.

**No notices.** The import and every re-run write no outbox row, email or notification. An offer is visible only to a signed-in person whose verified address matches, and to staff. A review item is visible to staff only. Whether to tell legacy members before cutover is a comms decision, outside this design.

## 4. Refreshes (M-7) and idempotency

Offers and review items are **not** in the id map. `legacy_id_maps` has primary key `(legacy_table, legacy_id)`, and `company_contact` ids already map to contacts there, so a link whose access goes 0 → 1 would collide with an offer keyed the same way. Instead, each source row's current record is found through `legacy_access_current` by `(legacy_table, legacy_id)`, and its change is detected by the record's own `digest`. On a later `m4 write`, with the writer held:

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
- Revoking or keeping the grant is an operator disposition (`m4 dispose`, the M-7 disposition design), or an owner or staff action on the Access pages.
- An open or declined offer, or an open review item, can be withdrawn by the import without a hold, because nobody holds anything through it. A dismissed review item is current: it stays dismissed unless its row changes, in which case it is withdrawn (`changed`) and re-derived like an open one, and its dismissal stays in the history.
- A third write on the same rows changes nothing.
- A change of claim policy re-derives every open row, as above. In effect, `staffOnly` to `offer` withdraws each open `access.staffOnlyPolicy` item (`policy`) and inserts its offer, and `offer` to `staffOnly` withdraws each open offer and inserts its `access.staffOnlyPolicy` item. An `access.unverified` or `access.emailDuplicate` item is re-derived to itself and stays. An assigned item or a claimed offer is not moved, and its grant is not touched.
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
  4. a staff assignment before D1 and D3 are recorded refuses (`access.notSignedOff`) and writes nothing; the item stays `open`;
  5. once D1 and D3 are recorded (in the test, by the fixture's decision rows), the same staff assignment writes the grant with the D1 role, the audit row with the staff principal and evidence, and `assigned`, in one transaction;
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
- **Decline is kept.** A person declines offer F: F is `declined` and current, "Your access" no longer lists it, and an accept of F is refused. A second and a third write on unchanged rows leave F `declined`, insert no offer, and leave `legacy_access_current` naming F. A later change of F's source withdraws F (`changed`) and re-derives it, and F stays in the history as declined then withdrawn.
- **Store pair, then company duplicates.** A `store_manager` row and a store pointer for the same store and verified address give exactly one current offer (the `store_manager` row's), the pointer is reported `access.storeDuplicate`, and no `access.emailDuplicate` item is made. A third retained row on the same company with that address then makes both retained rows `access.emailDuplicate` items. Removing the `store_manager` row makes the pointer the retained source, but it still shares the company and the address with the third row, so the pointer and the third row are two `access.emailDuplicate` items, with no offer. Removing the third row as well leaves the pointer alone in its group: its item is withdrawn (`group`) and re-derived, as an offer under `offer`. A replay of each step changes nothing. If the manager's offer had been **claimed** before the manager row was removed, the write is held as `stale.legacy_access` instead, and nothing is re-derived.
- **Source tables do not collide.** A `company_contact` link and a `store_manager` row given the same id string each get their own current record, keyed by `(legacy_table, legacy_id)`, and a change to one does not touch the other.
- **Names for staff.** A review item shows `contact.contact_name` for a member, `store_manager.name` for a manager, and the address alone when the manager's name is null.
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
- Before D1 and D3 are recorded, an accept and a staff assignment both refuse (`access.notSignedOff`) and write nothing.
- Each §4 row, for an open and a claimed offer, with the exit code, the counts, the offer states and every public table pinned row for row.
- No receipt or offer row carries an address, name or legacy credential. No outbox row is written.
- The mutation harness is a renamed copy of the brand delta harness: ownership ledger, quiesce, exit-time retirement and owner token. Each rule above has a mutant killed by its own pinned assertion.
- `postgres-import-m4-contact-access-delta.test.ts` is re-pinned: the `MEMBERS` journey then shows the offers.

## 6. Open decisions and questions

These are decisions to record, not defaults to build. Nothing that depends on one is implemented until it is recorded on desk #393 and in Linear.

- **D1. Role for a legacy member.** Undecided. The candidates are `org-owner` with `subtree` (legacy gives a contact with access the whole employer app for their company and its sub-companies) and `recruiter` (fewer rights; an owner promotes them later). Store offers are `store-manager` with `self`, which also needs D3. D1 is decided from the §7 comparison, and the narrowest role that covers what legacy members actually did is preferred.
- **D2. Verified address as a claim.** Undecided. Is an explicit accept on a Universe-verified address acceptable, given the data map's "no identity joins" rule? The case for it: it is the native invitation's own proof, applied after import, not a join made at import. If it is refused, or until it is recorded, the claim policy is `staffOnly`: no offer is written, every verified row is a review item with reason `access.staffOnlyPolicy`, and only staff grant access, once D1 and D3 are recorded.
- **D3. Capability sign-off.** See §7. Until it is recorded, no grant is written by either path.
- **Who builds what.** This proposes:
   - the access lane: the migration, the offers store, the claim on "Your access", the staff assignment, the grant write and the suite;
   - the importer lane: the mapper (`m4-access-offers.ts`), the run step, the receipt and report fields, and the `stale.legacy_access` hold.
- **Before 1 January.** Once D1 to D3 are recorded, offers can be claimed, and review items assigned, as soon as the latest M-4 write that made them completed `ok` (`legacy_import_last_write`). Promotion walks only linked people, so it cannot gate this, and the claim and the staff assignment check that status instead, so members can get their access before the switch.

## 7. Legacy-to-Platform capability comparison (required before any grant)

Before any grant is written, the access lane writes `docs/parity/access/legacy-member-capability-comparison.md`. It has one row per action a legacy company member (employer app) or store manager (manager app) can take, with:
- the legacy evidence (controller and action, and the scope check it uses: own company, sub-companies, one store);
- the Platform capability that covers it, and which role and scope hold that capability (from `ROLES` and the capability map, read only);
- for each candidate role in D1: covered, not covered, or **broader** (the role grants something legacy did not).

Every "broader" cell is listed, with what it would expose.

Explicit sign-off is required before any role broader than what legacy granted is used: Khalid's, recorded on desk #393 and in Linear. If a role would be broader and no sign-off is given, the narrower role is used, or the item stays with staff. The comparison changes no role or capability: `ROLES`, `GRANT_SCOPES` and the capability map are read, never edited.

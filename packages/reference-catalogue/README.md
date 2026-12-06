# Reference catalogue

`@studenthub/reference-catalogue` provides catalogue types, validation, a service
and an in-memory store. Its [package manifest](package.json) exposes the package
root; [src/index.ts](src/index.ts) re-exports the types, service, memory store,
bank-payment details and currency details modules.

## Model and service

[src/types.ts](src/types.ts) defines `CATALOGUE_TYPES`: `country`, `currency`,
`bank`, `tag`, `brand`, `mall`, `university`, `major`, `degree`, `degree-group`
and `area`. `CatalogueItem` carries an ID, type, name, optional code, active or
deleted status, creation/update timestamps and an optional deletion timestamp.
`CatalogueActor` supplies the principal reference, organization ID and role.
`CatalogueStore` is the asynchronous persistence interface; `CataloguePage<T>`
returns items and a nullable `nextCursor`.

[src/catalogue.ts](src/catalogue.ts) implements `ReferenceCatalogue`, taking a
`CatalogueStore` and an optional clock:

- `list` returns active entries ordered by normalized name and ID. Pages default
  to 25 entries, accept 1–100 entries and use validated, type-bound base64url
  cursors. `resolveHistorical` can resolve deleted entries by type and UUID.
- `create`, `update` and `remove` require `staff` or `admin`. Removal is soft
  deletion. Creation accepts an optional caller-supplied UUID; update/removal
  accept `expectedUpdatedAt` for a conditional write. A stale active entry
  produces `catalogue_item_changed` (409); a missing/deleted target produces
  `catalogue_item_not_found` (404).
- `normalizeCatalogueInput` accepts only `name` and optional `code`. Names are
  trimmed, whitespace-collapsed and NFKC-normalized, with length/control-character
  checks. Codes are trimmed and uppercased, with 1–32 allowed ASCII characters.
  `catalogueSortKey` applies NFKC normalization and English-locale lowercasing.
- `submit` permits only candidates and only `university` or `major` proposals.
  `submissions` and `moderate` require staff/admin. Submissions move from pending
  to approved or rejected; approval creates a catalogue item. The service encodes
  submission cursors using submission time and ID. PostgreSQL orders and filters
  submission pages by those values; the in-memory store has the gap described below.

`CatalogueError`, also in [src/catalogue.ts](src/catalogue.ts), carries a code
and an HTTP-style status (400, 403, 404, 409 or 503). Authorization in this
service uses the supplied actor; request authentication is handled by consumers.

## In-memory implementation

[src/memory-store.ts](src/memory-store.ts) implements `InMemoryCatalogueStore`
with separate maps for items, submissions, bank details and currency details.
Active names are unique per catalogue type according to `catalogueSortKey`.
Item updates and soft deletes check an optional expected version and advance
`updatedAt` by at least one millisecond. Historical lookup retains deleted items.
Moderation accepts only pending submissions; duplicate pending names of the
same type are rejected.

Submission pagination has a known gap: `listSubmissions` sorts by submission
time and ID, but its shared `afterKey` helper selects the normalized name for
named rows. That filter does not match the service's time-based cursor, so later
pages can repeat rows. The PostgreSQL store compares submission time and ID
for both filtering and ordering
([src/memory-store.ts](src/memory-store.ts),
[src/catalogue.ts](src/catalogue.ts),
[PostgresCatalogueStore](../db/src/postgres-catalogue-store.ts)).

This store has process-local state. It strips actor/organization metadata from
the returned domain records. Its detail writers store frozen values directly;
the service supplies validation and the active-bank/active-currency checks.
Direct store calls therefore do not provide the service's authorization rules
([src/memory-store.ts](src/memory-store.ts), [src/catalogue.ts](src/catalogue.ts)).

## Currency details

[src/currency-details.ts](src/currency-details.ts) defines `CurrencyDetails`:
`currencyId`, `symbol`, `decimalPlaces` and `updatedAt`.
`normalizeCurrencyDetails` requires exactly `symbol` and `decimalPlaces`.
The symbol is NFKC-normalized and trimmed, must contain 1–8 Unicode code points
and cannot contain control/format characters. Decimal places must be an integer
from 0 through 4. `canWriteCurrencyDetails` permits only `admin`.

In [src/catalogue.ts](src/catalogue.ts), `setCurrencyDetails` validates the input
and requires an active currency. `currencyDetails` requires an existing currency
and stored details, but does not itself enforce an actor role or require active
status. Missing details produce `currency_details_not_found` (404).

## Bank-payment-details shape

[src/bank-payment-details.ts](src/bank-payment-details.ts) defines
`BankPaymentDetails`: `bankId`, `swiftCode`, `ibanBankCode`, `abkCode`,
`transferType` and `updatedAt`. Input to `normalizeBankPaymentDetails` must
contain exactly the four detail fields, all strings:

| Field | Normalization and validation |
| --- | --- |
| `swiftCode` | Trim/uppercase; 8 or 11 characters matching the module's SWIFT pattern |
| `ibanBankCode` | Trim/uppercase; exactly four ASCII letters/digits |
| `abkCode` | Trim/uppercase; decimal string from 0 through 100 without leading zeros |
| `transferType` | Trim; one of `local`, `international`, `within_bank` (`BANK_TRANSFER_TYPES`) |

`canWriteBankPaymentDetails` permits only admin. The service's
`setBankPaymentDetails` requires an active bank; `bankPaymentDetails` can read
details for an existing historical bank and does not itself check the actor's
role. Absent details produce `bank_payment_details_not_found` (404)
([src/catalogue.ts](src/catalogue.ts)). These methods read/write metadata through
the store; they do not initiate transfers.

## Persistence and consumers

- [PostgresCatalogueStore](../db/src/postgres-catalogue-store.ts) implements
  `CatalogueStore` using `catalogue_items`, `catalogue_submissions`,
  `catalogue_bank_payment_details` and `catalogue_currency_details`. It enforces
  active/type checks in detail upserts, conditional item versions in SQL and
  submission moderation inside a transaction. It accepts a pool or pool config;
  `close` ends only a pool it created. The
  [database catalogue entry point](../db/src/catalogue/index.ts) exports it.
- [catalogue-runtime.ts](../../apps/gateway/src/catalogue-runtime.ts) constructs
  the PostgreSQL-backed service when database configuration exists.
  [catalogue-http.ts](../../apps/gateway/src/catalogue-http.ts) adapts it to
  catalogue item, submission, currency-detail and bank-detail HTTP requests.
  Catalogue listing precedes actor authorization there; other operations obtain
  an authorized actor before calling the service.
- [reference-data-page.ts](../../apps/gateway/src/reference-data-page.ts) uses
  the types, input normalizer and service for staff/admin reference-data pages,
  including preview/confirmation and conditional item changes.
- [profile-records-runtime.ts](../../apps/gateway/src/profile-records-runtime.ts)
  uses `ReferenceCatalogue.list` to supply ID/name options for profile records.
  [profile wiring](../../apps/gateway/src/wiring/profile.ts) separately calls
  the PostgreSQL store's `listActive` to supply bank choices for the profile UI.

## Verification

Run from the repository root. The build/typecheck scripts are defined in the
[root manifest](../../package.json); test sources are
[catalogue.test.ts](test/catalogue.test.ts),
[currency-details.test.ts](test/currency-details.test.ts) and
[bank-payment-details.test.ts](test/bank-payment-details.test.ts).

| Command | Result for this documentation change |
| --- | --- |
| `npm ci` | Passed |
| `npm run build` | Passed |
| `npm run typecheck` | Passed |
| `node --test dist/packages/reference-catalogue/test/*.test.js` | Passed: 22 tests |
| `npm run test:db` | Not run: no disposable PostgreSQL 17 was provisioned for this documentation change |

The database implementation has separate tests in
[postgres-reference-catalogue.test.ts](../db/test/postgres-reference-catalogue.test.ts),
[postgres-catalogue-currency-details.test.ts](../db/test/postgres-catalogue-currency-details.test.ts)
and [postgres-catalogue-bank-payment-details.test.ts](../db/test/postgres-catalogue-bank-payment-details.test.ts).
Local package tests are not evidence of a database integration or live acceptance run.

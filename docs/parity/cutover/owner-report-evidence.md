# Legacy access: companies and stores left without an owner (synthetic evidence)

Before access from legacy is enabled, an operator needs to know which imported companies and stores nobody could run: no one holds a grant on them, and no open offer or staff review item would give one. `tools/legacy-import/m4 ownerreport` answers that from the staging target. It is read-only, and it is **not** authorization to run it on staging or real data.

## What runs

1. **Revision:** the PR head, stacked on the legacy access offer expiry change (migration `0415_legacy_access_offer_expiry`).
2. **Named reviewer:** GPT Dot (#393).
3. **Real code paths:** `main` from `tools/legacy-import/src/m4-cli.ts` with `postgresTarget` on the journey's own database. The rules are `readOwnerReport` in `packages/db/src/import/owner-report.ts`, one `REPEATABLE READ READ ONLY` transaction with a 120 s statement timeout. An offer's expiry is judged against the transaction's start (`now()`), so both queries use one moment, and the planner can hash the offer lookups (with a volatile clock they ran per row and were quadratic at legacy volume; found by the invoices lane's volume run).
4. **Database scope:** each journey runs in a database of its own (`helpers/isolated-import-database`, prefix `ownr_<run>_`, where `<run>` is `OWNER_REPORT_RUN` or `local`), created on the `DATABASE_URL` server, migrated and proven fresh. Under the mutation harness the suite records each database in the run's ownership ledger (`OWNER_REPORT_LEDGER`) before and after its CREATE, and tags its admin connection, so the harness drops exactly what the run made.
5. **Fixture:** synthetic only. Thirteen imported companies (one under another), eight imported stores (one deleted), grants for owners, a recruiter and a finance member, store managers (one revoked), and offers and review items in every state, one offer expired.

## Rules

| Rule | Covered when any of these reaches the company or store | Otherwise reported |
| --- | --- | --- |
| `owner.company` | an `org-owner` or `recruiter` grant on the company; a `subtree` grant of either role on a parent above it; an open, unexpired company offer; an open or assigned company review item | the company's legacy id |
| `owner.store` | a live store manager on the store; an open, unexpired offer for that store; an open or assigned review item for that store. A company-level grant or offer does not count | the store's legacy id (active stores only) |
| `owner.storeAndCompany` | never covered on its own: it is the subset of `owner.store` | the store's legacy id, when the store is reported under `owner.store` and every legacy company merged into its organization is reported under `owner.company` |

## Journeys

| Journey | What it shows |
| --- | --- |
| `OWNER_REPORT_COVERAGE` | Companies 104 (self-scoped recruiter above), 105 (finance only), 107 (expired offer), 108 (claimed offer, no grant), 111 (dismissed item), 112 (withdrawn offer) and 113 (nothing) are ownerless; 101, 102, 103 (under a subtree owner), 106, 109 and 110 are not. Stores 202 (revoked manager), 203 (none, company owned), 207 (company offer only) and 208 (expired store offer) are ownerless; 202 and 208 are also unreachable through their company. The deleted store is not counted. The receipt carries counts only, no output names a person, address, principal or organization id, and every table is unchanged. |
| `OWNER_REPORT_REFUSED` | Another `M4_TARGET_ID` is refused `target`; a target without the `0415` migration row is refused `schema`. Neither carries counts. |

Unit tests in `tools/legacy-import/test/m4-cli.test.ts` cover the receipt (counts only), the private report's ids, every refusal and a failed read (`m4.owner.reportFailed`, exit 1).

## Mutation check

`packages/db/test/import-m4-owner-report-mutations.mjs` (a renamed copy of the legacy access offers harness, with its lifecycle, ownership ledger, quiesce, owner token and interruption controls) runs each journey alone unmutated first, then 15 mutants, each killed by its pinned assertion:

- a self-scoped grant above reaches children; a subtree grant above does not; any role counts;
- an expired, claimed or withdrawn company offer counts; a dismissed company item counts; a store offer counts for its company;
- a revoked store manager counts; a company offer counts for its stores; an expired store offer counts; a deleted store is reported; a store under an owned company is listed as unreachable;
- the receipt carries the ids; the report reads on another target; the report runs without the access schema.

Result: 15/15 killed, 34 controls passed, and the restored suite passes.

## Boundaries

- Read-only. No grant, offer or review item is written, and nothing is sent to anyone.
- The receipt has counts and rule codes only. Legacy ids go only in the private report (mode 600, staging host only).
- Running it on staging is a separate operator step and is not authorized by this PR.

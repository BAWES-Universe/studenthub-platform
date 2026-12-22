# Brand links: deltas and deletions between writes (M-7, synthetic characterization)

This is synthetic evidence of what `m4 write` does to brand links, with the stale-link report from #1185, when a legacy brand's company changes between two writes. A brand can move to another company, lose its company, be hard-deleted, or be added. It is a characterization of the current CLI, **not a change to it, not a rehearsal on staging and not release verification**. No legacy copy is read.

## What runs

1. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
2. **Named reviewer:** GPT Dot (#393).
3. **Real code paths:** every run is `main` from `tools/legacy-import/src/m4-cli.ts` with injected deps: `keycheck` once, then for each write a `plan` and a `write` bound to that plan's identity (`M4_EXPECTED_PLAN`). A synthetic legacy reader answers only the CLI's own statements. The target is `postgresTarget(db.own(url), ...)`. The steps under test are `catalogue.brand` and `brand_company` (`mapLegacyBrandLinks` in `tools/legacy-import/src/m4-stores.ts`, `PostgresStoreImportStore.importBrandLinks` in `packages/db/src/import/store-import.ts`). The test changes no CLI code, no store and no migration. The stale report (`stale` in the receipt and the private report) comes from #1185, which this PR lands after.
4. **Database scope:** each journey runs in a database of its own (`helpers/isolated-import-database`, prefix `bdlt_<run>_`, where `<run>` is `BRAND_DELTA_RUN` or `local`). It is created on the `DATABASE_URL` server, migrated and proven fresh (no id map row, no brand link) before any write. The CLI connects only through `own(url)`. The drop is registered the moment the database exists. Writes land in that database; this is no claim about the rest of the server. The run's temporary directory is named `bdlt-<run>-`, so the harness can remove what a killed run leaves.
5. **Fixture:** two top-level companies, A (7001) and B (7002). Brand `bdlt-b1` belongs to A and `bdlt-b2` to B. No store names a brand, so only the brand link step reads `company_id`. Every other M-4 table is empty.
6. **Shape of every journey:**
   - The baseline write is complete: exit 0, `ok`, nothing vanished or stale, and `organization_brands` links b1 to A and b2 to B.
   - Legacy then changes, and the second write (a fresh `plan`, then `write`) is checked.
   - Links are read as `[brand legacy id, company legacy id]` pairs through the id map. The `brand` and `brand_company` id map rows are compared whole.
   - Every public table (`pg_tables`, schema `public`) is compared row for row as text between the baseline and the second write, and between the second and third writes. The one exception is `legacy_import_last_write`. Each write updates that row whatever legacy holds, so it is checked apart: after each write it holds that write's invocation and status.
   - A third write on the same legacy rows reports the same outcome and changes no row.
   - No receipt carries a brand id, company id or name.

## What the second write does today

| Journey | Legacy change | Second write |
| --- | --- | --- |
| `BRAND_DELTA_MOVED` | b1's `company_id` becomes B | exit 3 `refused_rows`. `brand_company`: 2 legacy, 2 mapped, 1 unchanged, **conflict `bdlt-b1`**. `catalogue.brand`: 2 unchanged. Nothing vanished, and no link is stale (the plan still links b1). b1 stays linked to A: the conflict is held, not overwritten. No other table changes. |
| `BRAND_DELTA_CLEARED` | b1's `company_id` becomes null | exit 3 `incomplete`. **Stale `brand_company` 1**; the private report names `bdlt-b1`. `brand_company`: 2 legacy, 1 mapped, rule `brand.noCompany` naming `bdlt-b1`, write 1 unchanged. `catalogue.brand`: 2 unchanged. Nothing vanished. b1 stays linked to A, and its `brand_company` id map row is unchanged. No other table changes. |
| `BRAND_DELTA_DELETED` | b1 hard-deleted | exit 3 `incomplete`. Vanished `catalogue.brand` 1 and **stale `brand_company` 1**; the private report names `bdlt-b1` under both. `brand_company`: 1 legacy, 1 mapped, 1 unchanged. b1's link to A stays, and the `brand` and `brand_company` id map rows are unchanged. No other table changes. |
| `BRAND_DELTA_ADDED` | new brand `bdlt-b3` for A | exit 0 `ok`, nothing vanished or stale. `catalogue.brand` and `brand_company` each: 3 legacy, 3 mapped, 1 inserted, 2 unchanged. b3 is linked to A. Only `catalogue_items` (1 row), `legacy_id_maps` (2 rows: `brand` and `brand_company`) and `organization_brands` (1 row) change, by added rows only. The third write finds all three unchanged. |

In every case, a later write never deletes or changes a stored link.

## Findings for the importer

On `main` before #1185, two cases were not fully reported. This suite found both, and #1185 fixed them in the CLI:
- A cleared company was silent: exit 0 `ok`, with the stale b1→A link in place and only the plan rule naming it. It is now a stale `brand_company` link, and the write exits 3.
- A hard-deleted brand's leftover link was reported nowhere, because `brand_company` is not in `M4_ID_MAPPED`. It is now also reported as stale.

## Mutation script

`packages/db/test/import-m4-brand-delta-mutations.mjs` works as follows:
- Each child run is the suite file itself (not under `--test`), with a run token of its own (`BRAND_DELTA_RUN`, `r` and ten hex digits). It is killed with SIGKILL at a 180 s timeout.
- After each child, every database under `bdlt_<token>_` and every temporary directory under `bdlt-<token>-` is dropped, and the drop is checked.
- On SIGINT or SIGTERM, the harness puts back the mutated module and sweeps its runs before it exits.
- Before any mutant, each journey must pass alone, unmutated.
- A control replaces the suite's `before()` check with a failing one, and the result must never count as a kill.
- Each mutant is scored with the #934 classifier: status 1, exactly one failing test and it is the named one, a `testCodeFailure` with `ERR_ASSERTION`, and the pinned message.
- After the mutants, the whole suite passes unmutated again.

A local run killed 11 of 11 mutants, each in the build only:

| Mutant | Module | Killed by |
| --- | --- | --- |
| a changed link digest counts as unchanged | store import store | `BRAND_DELTA_MOVED` |
| a changed link is not held as a conflict | store import store | `BRAND_DELTA_MOVED` |
| the link digest leaves out the company | brand link mapper | `BRAND_DELTA_MOVED` |
| a write with conflicts counts as ok | M-4 run | `BRAND_DELTA_MOVED` |
| write exits 0 whatever its status | CLI | `BRAND_DELTA_MOVED` |
| a brand with no company is still linked | brand link mapper | `BRAND_DELTA_CLEARED` |
| no mapped id is ever vanished | M-4 run | `BRAND_DELTA_DELETED` |
| a write with vanished or stale rows counts as ok | CLI | `BRAND_DELTA_DELETED` |
| a stale link does not hold the write | CLI | `BRAND_DELTA_CLEARED` |
| no brand link is ever stale | CLI | `BRAND_DELTA_CLEARED` |
| a new link is reported as unchanged | store import store | `BRAND_DELTA_ADDED` |

Not mutated: "every mapped link is stale". The baseline write already fails on it, so it would never reach a targeted assertion.

This harness is smaller than the signal-safe copy in `import-delta-deletion-mutations.mjs`. It has no in-flight `CREATE DATABASE` or ownership controls.

## What this does not cover

- Stores that name a moved, cleared or deleted brand (`store.brandOtherCompany`, `brand_not_linked`). The fixture has no store with a brand.
- Two legacy brands that share one catalogue item (`brand_taken`, `adopted`).
- A link changed in the app between writes.
- Anything on staging or against a legacy copy.

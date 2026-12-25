# A-06 imported company data on the company admin page (dormant opt-in): synthetic acceptance evidence

This is synthetic acceptance evidence for a dormant opt-in, run against fixtures. It is **not release verification**, and it does not turn anything on. Row A-06 stays "built" in the release matrix until the separate release check signs it off. Reading imported company data in a deployment is a separate activation gate. That gate is for the orchestrator, GPT or the owner, and this note does not pass it.

## What changed

- `apps/gateway/src/wiring/organizations.ts`: `ORGANIZATION_SNAPSHOTS` chooses where the company pages read imported legacy company data from.
  - Unset, empty or `unconfigured` (the default): `UnconfiguredApprovedOrganizationAdapter`, exactly as before. Nothing imported is read.
  - `imported`: `PostgresImportedOrganizationSnapshots` (`@studenthub/db/import`), over a pool of its own that closes with the other organization pools. It reads `legacy_company_snapshots`, which the M-4 import writes.
  - Any other value stops startup with "ORGANIZATION_SNAPSHOTS must be unconfigured or imported". The value is read before any pool is made.
- `apps/gateway/test/wiring-runtime.test.ts` (`PREP_WIRING_ORG_SNAPSHOTS`) checks three things:
  - three bad values stop startup;
  - unset, empty and `unconfigured` give the same services and the same 34 pools;
  - `imported` adds one pool, and every pool closes exactly once.
- No deployment configuration sets the variable.

## Template

1. **Journey and row:** A-06 legacy parity, the company admin page (`/workspace/companies/:orgId/admin`): "legacy company status values compared with the override and the history", from the A-06 evidence's Still needed list.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(... createRuntimeLoginFromEnv(env).application)` with `SAFE_WRITE_SIGNING_KEY` set, and `ORGANIZATION_SNAPSHOTS` as each journey says. Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`. The caller is a root admin (StudentHub `admin`, scope `subtree`).
5. **Import:** synthetic legacy `company` rows are imported once through the M-4 operator CLI: plan, then keycheck, then write with the plan's hash. The rows are:
   - an override of 10;
   - an override of 9 (as text);
   - no override (0) with a positive candidate count;
   - no override with zero counters;
   - an override legacy never used (7, which M-4 imports as no value);
   - no override and no counters;
   - a parent with approved to hire, hourly rate `1.500`, commission `10.00` and currency ` kwd `;
   - its sub-company with no terms of its own;
   - one more override of 9, for the status change journey.
   The rows are synthetic and no legacy copy is read.
6. **Database scope:** the suite runs in a database of its own (`helpers/isolated-import-database`, named `orgsnap_<run>_<pid>_<random>`, where `<run>` is the harness's `ORGSNAP_RUN` or `orgsnap`; it was `orgsnap_acceptance_<run>_…` before the ownership sweep, renamed so that each run has one exact prefix for the ledger helper). The database is created on the `DATABASE_URL` server, proven new and empty, migrated, and dropped afterwards. Every write the suite causes lands in that database; this is not a claim about anything else on the server. The M-4 output directory is a temp directory named after the run token, removed by the suite's after hook or, for a child killed first, by the harness's sweep.

## What the journeys assert

7. **Status** (`ORGSNAP_ACCEPT_STATUS`, `imported`). Each company's admin page shows its status, and the status form selects its imported override:
   - 10: Active, override Active;
   - 9: Under review, override Under review;
   - 0 with a positive counter: Active, no override;
   - 0 with zero counters: Inactive, no override;
   - 7: Inactive, no override;
   - no override and no counters: Not set.

   Reading the six pages changes no table (snapshots of every enumerated public table).
8. **Terms** (`ORGSNAP_ACCEPT_TERMS`, `imported`):
   - The parent's page shows approved to hire Yes, hourly rate `1.5`, commission `10` and currency `KWD`.
   - The sub-company's page shows approved to hire No, its parent's rate `1.5` and commission `10`, and no currency.
9. **Change** (`ORGSNAP_ACCEPT_CHANGE`, `imported`, on its own company with an imported override of 9):
   - Before any change, the page shows Under review and no history.
   - The admin previews and confirms Active. The review's current value is "Not set", because it names the platform's own stored status, of which there is none yet (the imported override is not a stored status). The page then shows Active and one history line, "Not set → Active".
   - Clearing the status (review current value "Active") leaves the page at Inactive, with no override selected, and the history lines "Active → Not set", "Not set → Active". A cleared status no longer applies the imported override, and the company's zero counters decide.
10. **Off** (`ORGSNAP_ACCEPT_OFF`, unset and `unconfigured`): the same imported companies (the override of 10 and the parent with terms) show status Not set, no override, approved to hire No and empty terms. Nothing imported is shown.
11. **Finding, not changed here:** with the opt-in on, the status review and the history name the platform's stored status ("Not set") as the current value, while the page shows the imported status (Under review). Legacy had no such split. Whether the review should show the imported value is for the organizations owner to decide before activation.
12. **Still needed:**
    - an approved import of real legacy data and the activation gate;
    - the company directory and company card with the opt-in on (this suite opens only the admin page);
    - a real browser check;
    - the operator's sign-off for the release row.

## Output and run

- **Test:** `packages/db/test/postgres-organization-snapshots-acceptance.test.ts` (tokens `ORGSNAP_ACCEPT_*`), in the existing `npm run test:db` group. Each test stands alone.
- **Mutations:** `packages/db/test/organization-snapshots-acceptance-mutations.mjs`. It is a renamed copy of the A-07 legacy harness, through its copy for A3 (`access-contacts-legacy-acceptance-mutations.mjs`). It keeps that harness's mechanisms: the #934 classifier, the failing-setup control, each journey run alone first, the signal-safe stop, owned copies, and the cleanup and process controls. They are described under "Legacy catalogue rows on the pages" in `docs/parity/access/reference-data-acceptance-evidence.md`. Its sweep also removes the suite's M-4 temp directory for the swept run token. Its cleanup now takes positive ownership: the suite records each database in its run's ledger (`ORGSNAP_LEDGER`, `INTENT` before the CREATE, `CREATED` after the commit), the sweep drops only those exact names, and an ambiguous entry is left and named (see "Harness ownership" in `docs/parity/cutover/delta-deletion-evidence.md`, the same lifecycle). It runs only against a disposable target (`TEST_DISPOSABLE_DATABASE_URL`, or the hosted CI scratch service). A 24th control shows that an unrecorded `orgsnap_<token>_…` database survives a sweep and is named, also when the rest of the ledger is valid. Like that harness, it needs Linux with a readable procfs. Seven mutants, all killed (author-run, locally):
  - the opt-in is ignored (wiring);
  - an unset variable reads the imported snapshots (wiring);
  - the imported override is ignored (organizations package);
  - the activity counters are ignored (organizations package);
  - a cleared status falls back to the imported override (organizations package);
  - a sub-company does not inherit its parent's terms (organizations package);
  - M-4 keeps the legacy currency code as typed (M-4 mapping).
- **Commands** (local PostgreSQL 16, Node 22):
  - `npm run build`
  - `node --test dist/apps/gateway/test/wiring-runtime.test.js`: 7/7
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-organization-snapshots-acceptance.test.js`: 4/4
  - `DATABASE_URL=… TEST_DISPOSABLE_DATABASE_URL=… node packages/db/test/organization-snapshots-acceptance-mutations.mjs`: 7/7 killed, 25 controls (the 25th stops a copy while the in-flight control holds its CREATE; the run's backends are ended and confirmed gone before the hold is released), each journey passes alone Since then every deliberate kill (a suite child's timeout or stop, an owner's kill of a copy and of what runs under its scope, by lineage) goes through `quiesceGroup` first, so a kill between a CREATE's commit and its record cannot leave a database the sweep must refuse. Five controls cover it, for 30 in all: record windows for the suite child and for an owned copy (`ORGSNAP_RECORD_DELAY_MS`), a late probe, and the helper's two deadline self-checks. Later still, a suite child is retired at its `exit` rather than its `close` (a process holding its pipes can delay `close`), and a copy's group, relayed or its own after the copy has exited, is signalled only when every live member carries the copy's token; two more controls (exit before close, owner token) bring it to 32.
  - `node apps/gateway/test/wiring-mutations.mjs`: unchanged, all killed

# A-05 Staff company directory: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row A-05 stays "built" in the release matrix until the separate release check signs it off.

The suite came from SHU-945 (#1030). This note and its mutation harness (SHU-967) add the evidence the suite did not carry. Mutant verdicts follow GPT's strict rule: each mutant is pinned to the assertion it should break. This note does not approve dispatch, parity, activation or release.

## Template

1. **Journey and row:** A-05, `/organizations`, served at `/workspace/companies`. StudentHub staff and admin (and a company's own admin, for its own company) can:
   - list top-level companies in the context they act in, sorted by name, with each company's count of sub-companies;
   - search by name and filter by approved to hire and by currency, with the form keeping the selection;
   - export the list they see as a CSV that only they can download.
2. **Revision:** main at `7c62f7a6`. The suite and the mutation run below are at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry points:** these run through `createGatewayServer(createRuntimeLoginFromEnv(env).application)` with `SAFE_WRITE_SIGNING_KEY` set:
   - `GET /workspace/companies?org_id=…&role=…[&q=…&approved=…&currency=…]`, as HTML and as JSON (`accept: application/json`);
   - `POST /exports/company-directory?…` (form post, same origin);
   - `GET /exports/<id>` (the CSV download).

   Cookie sessions are stored in `login_sessions`, put there by `PostgresLoginStore.sessions.put`.
5. **Fixture:**
   - **Database scope:** the suite itself (unchanged from #1030) runs in the database it is given. It takes that database's root admin, or makes one if none exists. It also writes into the shared catalogue, adding synthetic `KWD` and `BHD` currency items. Every name it writes carries a fresh UUID, so its assertions only read its own rows. The mutation harness never shares a database: it gives every child run (baseline, each alone check, the control, each mutant, and the restored run) a new database from `helpers/isolated-import-database.ts`, with the prefix `directory_mutation_`. That database is migrated, passed as `DATABASE_URL`, and dropped in an outer `finally`, even when setup fails.
   - **Organizations:** every company sits under the operator root (StudentHub). Some are given a sub-company.
   - **Directory fields:** approved to hire and currency are set through the real safe writes (`buildOrganizationApprovedToHireWrite` and `buildOrganizationCommercialTermsWrite`, preview then confirm), by the root admin.
   - **Readers:**
     - operator staff (root, subtree);
     - operator staff with `self` scope only;
     - a company admin (own company, subtree);
     - a company owner;
     - a person with no grant;
     - nobody signed in.
6. **Normal path:**
   - **Search** (`DIRECTORY_ACCEPT_SEARCH`):
     - Staff search by a fresh suffix and see "Companies 1–2 of 2", A before B. Each row links to that company's workspace.
     - A shows one sub-company and B shows none. The sub-company is not listed on its own.
     - The search box keeps the query, and the export form carries the same filters.
     - The JSON answer has `total` 2 and entries `[A, B]`. A search that matches nothing says "No companies match these filters."
     - The watched rows are unchanged afterwards (`organizations`, `organization_approved_to_hire`, `organization_commercial_terms`, and the actor's `exports`).
   - **Filters** (`DIRECTORY_ACCEPT_FILTERS`):
     - A is approved and uses KWD. B is not approved and uses BHD.
     - `approved=yes`, `approved=no`, `currency=BHD` and `currency=bhd` each show only the matching company, with its Yes or No and its currency.
     - The form keeps each selection, and a lower-case currency is shown upper-cased.
     - KWD with `approved=no` matches nothing.
   - **Company admin** (`DIRECTORY_ACCEPT_COMPANY_ADMIN`): a company's admin sees "Companies 1–1 of 1", their own company with its one sub-company. They do not see a sibling company or the sub-company on its own line. The root context answers 403 "This company list isn’t available."
   - **Export** (`DIRECTORY_ACCEPT_EXPORT`):
     - The export form on the list creates exactly one `exports` row: kind `company-directory`, the requester, 2 rows, `created`.
     - The download is `text/csv; charset=utf-8`, named `company-directory.csv`. Its header is `Name,Status,Approved to hire,Currency,Account manager name`, and it has one line for each company.
     - Another staff member and a signed-out caller get the JSON 404 for the same link.
7. **Denied and invalid paths:**
   - **Invalid** (`DIRECTORY_ACCEPT_INVALID`):
     - Each of these gets 400 "That search isn’t valid": a missing context, an unknown parameter, a repeated `q`, a 101-character search, an unknown status, `approved=maybe`, a two-letter currency, a bad manager id, and `page=0`.
     - These export requests get the JSON 404 and store nothing: one with a page, an `org-owner` context, a non-form body, and an unknown export kind.
   - **Denied** (`DIRECTORY_ACCEPT_DENIED`):
     - Signed out gets 401 "Let’s get you signed in."
     - A person with no grant and a company owner each get 403 "This company list isn’t available" in an `org-owner` context.
     - Operator staff with `self` scope cover no company, and see "No companies match these filters."
     - A person with no grant who asks for an export gets the JSON 404, and exactly one `refused_authorization` row with 0 rows and no file is recorded.
     - A foreign origin, a cross-site fetch and a signed-out export each get the JSON 404 and store nothing.
8. **Existing paths, run unchanged:** `apps/gateway/test/company-directory.test.ts` and its `company-directory-mutations.mjs`.
9. **Observed while building the harness:** these mutants were tried and left out as equivalent, because another layer refuses the same request:
   - A 101-character search allowed by the page's parser: the repository's `validDirectoryFilters` still refuses it, so the answer stays 400.
   - `page=0` allowed by the parser: the repository still answers `invalid`, so the answer stays 400.
   - The repository's currency comparison without its own upper-casing: the page's parser has already upper-cased the code.
10. **Still needed:**
    - the status and account-manager filters, and paging past 20 companies, in a synthetic PG journey;
    - legacy parity against legacy's company list on real rows;
    - the imported data shape (organization snapshots are unconfigured until an approved import exists);
    - an Arabic reader and a real browser check;
    - the operator's sign-off for the release row.

## Output and run

- **Test:** `packages/db/test/postgres-company-directory-acceptance.test.ts`, with tokens `DIRECTORY_ACCEPT_*`. It runs in the existing `test:db` group by its name, and is now listed in `tools/test-runner/baseline.json` (dbTests).
- **Mutations:** `packages/db/test/company-directory-acceptance-mutations.mjs`, listed in dbMutationTests.
  - **What counts as killed:** all of these must hold:
    - the child exits normally with status 1;
    - exactly one test fails, and it is the named one;
    - its TAP record is `failureType: 'testCodeFailure'` with an assertion error;
    - the error carries the mutant's pinned text;
    - its stack passes through the pinned built suite line.
  - **Alone gate:** before any mutant, each journey that a mutant targets runs alone, unmutated, filtered by name, in its own new database. It must exit 0 with `# pass 1`.
  - **Control:** the harness makes the suite's own `before` throw. It checks that the resulting `hookFailed` is not counted.
  - **Baseline:** the baseline and restored runs must report `# pass 6`.
  - **The mutants:**
    - the search matches every company;
    - sub-companies are listed beside their parent;
    - the list is sorted backwards;
    - sub-companies are not counted;
    - the approved-to-hire filter is ignored;
    - the currency filter is ignored;
    - a lower-case currency is kept as typed;
    - an uncovered context reads as not found;
    - another person downloads the export;
    - the CSV names the account manager column differently;
    - a repeated parameter is read as its first value;
    - a signed-out caller is refused as forbidden;
    - a company owner opens the directory;
    - a refused export leaves no record.
- **Commands,** with a disposable local PostgreSQL 16:
  - `npm run build`;
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-company-directory-acceptance.test.js`: 6/6, and each test passes alone;
  - `DATABASE_URL=… node packages/db/test/company-directory-acceptance-mutations.mjs`: 14/14 killed, control not counted;
  - 0 leftover `directory_mutation_%` databases.
- **Scope:** no product source, routes, wiring, packages, the suite itself or the matrix row changed. No production data, credentials or hosts are used.

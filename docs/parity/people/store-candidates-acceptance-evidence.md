# M-02 a store manager's candidates: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. The people release rows stay "built" in the release matrix until the separate release check signs them off.

## Template

1. **Journey and row:** M-02 (legacy `/store/:storeId/candidates` and `/store/:storeId/candidates/:id`), served at `GET /workspace/stores/:storeId/candidates` (the people placed at the store, those working now first) and `GET /workspace/stores/:storeId/candidates/:personId` (one person's placements at the store). Only the caller's own live store manager access opens them. The pages show the person's name and the placement dates; the list and the detail link carry the person's id. The person page links the documents page (M-05) while the person works there now or starts later.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer` with `createRuntimeLoginFromEnv(env).application` (`WORK_LANE_ENABLED=true`) and `createRuntimeCandidateDocumentsFromEnv(env)` on synthetic file storage (wired only so the Documents link can show; no document is uploaded), over a migrated PostgreSQL fixture, with synthetic 32-byte `SAFE_WRITE_SIGNING_KEY` and `DOCUMENT_SIGNING_KEY`. The fixture is a database of the suite's own (`helpers/isolated-import-database`, prefix `people_acceptance_`): created on the `DATABASE_URL` server, proven new and empty (no grant, placement or store manager), migrated, and used by every fixture write, the login store and the gateway. Document storage is a new temporary folder, provisioned empty with `FileDocumentStore.create`. Each gateway's login runtime, documents runtime and server are closed by cleanups registered as soon as each is acquired. Teardown closes the login store's pool, drops only that database, and removes that folder, each even if the step before fails. Every write the suite causes lands in that database or that folder, including the `root` organization and the login store's expired-session sweep. This scopes the suite's own connections and files; it is not a claim about anything else on that server.
   - **Fixtures:** `root` (StudentHub); Sultan Co (`P`) with stores Avenues and Marina. Store manager access rows (fixture inserts into `store_manager_access`): one manager of Avenues, one of Marina. Grants: StudentHub staff (`root`, subtree), a `P` owner with subtree, and a candidate (`root`, self) who is placed at Avenues; a fresh signed-in caller with no grant (starting state asserted). Placements are made by the work lane's own `PlacementService` as StudentHub staff, each with a synthetic pay contract. At Avenues: Amal ended and then working now, Abeer ended, Cara starting later. At Marina: Badr working now. Names are the principals' display names; Abeer's carries markup, quotes and `&`.
   - **Compared tables:** "unchanged" below means the row count and an order-independent md5 of `work_assignments`, `store_manager_access`, `principals`, `grants`, `organizations`, `organization_stores` and `login_sessions` are the same before and after. No other table is compared.
   - **Dates:** the gateway decides each status on its own Kuwait clock. Every placement edge is at least five days from the fixture's date, and each page read checks the gateway's Kuwait date before and after is within five days of it.
5. **List** (`M02_ACCEPT_LIST`):
   - Avenues' manager gets 200 with the breadcrumb to My stores and Avenues, and exactly three linked rows in this order: Amal ("Working now"), Abeer (her period), Cara (her period). Nothing of Badr, his id or Marina.
   - Marina's manager's own list shows Badr and not Amal.
   - Unchanged.
6. **Person page** (`M02_ACCEPT_DETAIL`):
   - Avenues' manager opening Amal gets 200 with her name as the title, the breadcrumb back to the list, a Documents link, and two rows newest first: from her start date "Working now", then her earlier period "Ended".
   - Cara's page says "Starts later" and has a Documents link. Abeer's page has her name escaped, "Ended", and no Documents link.
   - Badr (placed only at Marina) and a person never placed get the shared unknown-path 404, byte for byte the same as an unknown store.
   - Unchanged.
7. **Denied paths** (`M02_ACCEPT_DENIED`):
   - Marina's manager, the company owner (with subtree), StudentHub staff, Amal herself and the caller with no grant each get that same 404, byte for byte, for Avenues' list and Amal's page.
   - A query string gets 400 with no names.
   - Signed out, both pages get 401; an unknown session gets the same status and the same bytes.
   - Unchanged.
8. **Switched off** (`M02_ACCEPT_OFF`): without `WORK_LANE_ENABLED`, both pages answer 503 "Candidates unavailable" to the store's manager, with no names.
9. **Not covered here:**
   - the 500-placement cap and its notice;
   - revoked access, a removed store and a deleted company (covered for the store page by the A4 suite, not re-run here);
   - Arabic copy (the pages are English only);
   - a real browser check, and the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-store-candidates-acceptance.test.ts` (tokens `M02_ACCEPT_*`), in the existing `npm run test:db` group, listed in `tools/test-runner/baseline.json`. Each test stands alone.
- Mutations: `packages/db/test/store-candidates-acceptance-mutations.mjs` (a DB mutation script, listed in the baseline). It uses the exact failure classifier from #934: a mutant counts as killed only when the child exits normally with status 1, exactly one test fails, that failure is the named test's own `testCodeFailure` with `ERR_ASSERTION`, and its error line is the assertion the mutant targets. A setup or hook failure, a timeout, a signal, a spawn error or another test's failure is not a kill; a control run with a failing setup checks this. Nine mutants, all killed (author-run, locally):
  - an ended placement counts as working now;
  - people are listed by name only;
  - placements are listed oldest first;
  - a placement starting later shows as ended;
  - the person's name is not escaped;
  - an ended placement keeps its Documents link;
  - any store the person manages opens another (killed where an unknown store then answers 200);
  - a query string is taken;
  - a signed-out visitor is not sent to sign in.
- With the work lane switched off, the page's own check and the missing work services both end in the same 503, so no single mutant serves the page; the suite pins that outcome.
- Commands, with a disposable local PostgreSQL 16 (the `pg_c_utf8` collation shim in `template1`):
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-store-candidates-acceptance.test.js`: 4/4
  - `DATABASE_URL=… node packages/db/test/store-candidates-acceptance-mutations.mjs`: 9/9 killed
- No product source, routes, wiring, packages or matrix rows changed. No production data, credentials or hosts are used.

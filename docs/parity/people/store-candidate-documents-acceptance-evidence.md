# M-05 a placed person's documents for their store's manager: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. The people release rows stay "built" in the release matrix until the separate release check signs them off.

## Template

1. **Journey and row:** M-05 (legacy `/store/:storeId/candidates/:id/documents`), served at `GET /workspace/stores/:storeId/candidates/:personId/documents` (the photo and the CV: on file or missing, format and size), `POST …/documents/:type/open` (303 to a 60-second signed link) and `GET /workspace/stores/documents/delivery?t=…` (the bytes). Sight is the caller's own live store manager access to that store, for a person working there now or starting later. Civil ID images are never offered.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer` with `createRuntimeLoginFromEnv(env).application` (`WORK_LANE_ENABLED=true`) and `createRuntimeCandidateDocumentsFromEnv(env)` (synthetic file storage, `DOCUMENT_STORAGE=synthetic-file`), over a migrated PostgreSQL fixture, with synthetic 32-byte `SAFE_WRITE_SIGNING_KEY` and `DOCUMENT_SIGNING_KEY`. The fixture is a database of the suite's own (`helpers/isolated-import-database`, prefix `people_acceptance_`): created on the `DATABASE_URL` server, proven new and empty (no grant, placement or store manager), migrated, and used by every fixture write, the login store and the gateway. Document storage is a new temporary folder, provisioned empty with `FileDocumentStore.create`. Each gateway's login runtime, documents runtime and server are closed by cleanups registered as soon as each is acquired. Teardown closes the login store's pool, drops only that database, and removes that folder, each even if the step before fails. Every write the suite causes lands in that database or that folder, including the `root` organization and the login store's expired-session sweep. This scopes the suite's own connections and files; it is not a claim about anything else on that server.
   - **Fixtures:** `root` (StudentHub); Sultan Co (`P`) with stores Avenues and Marina. Store manager access rows (fixture inserts into `store_manager_access`): two managers of Avenues, one of Marina, and a fourth Avenues manager whose access the last test revokes. Grants: StudentHub staff (`root`, subtree), a `P` owner (self), and two candidates (`root`, self); a fresh signed-in caller with no grant (starting state asserted). Placements at Avenues are made by the work lane's own `PlacementService` as StudentHub staff, each with a synthetic pay contract: Amal working now, Badr ended, Cara starting later. Names are the principals' display names; Cara's carries markup, quotes and `&`. Amal uploads a photo (JPEG), a CV (PDF) and a civil ID front (PNG) through her own `/profile/documents/:slot/upload` form.
   - **Compared tables:** "unchanged" below means the row count and an order-independent md5 of `work_assignments`, `store_manager_access`, `store_document_views`, `principals`, `grants`, `organizations` and `organization_stores`, and a sha256 of the storage's `state.json`, are the same before and after. No other table is compared.
   - **Dates:** sight uses the gateway's own Kuwait clock. Every placement edge is at least five days from the fixture's date, and the sight-dependent reads check the gateway's Kuwait date before and after is within five days of it.
5. **Documents page** (`M05_ACCEPT_LIST`):
   - Avenues' manager gets 200 for Amal: "Documents for Amal Saleh", the store in the breadcrumb, the photo "On file", "JPEG image" and its size with an Open form, the CV "On file", "PDF" and its size with an Open form, exactly two Open forms, no civil ID row or link, and the note that civil ID images are not shown to stores.
   - The same manager gets 200 for Cara (starting later): her name escaped, both documents "Missing", nothing to open.
   - Unchanged.
6. **Open** (`M05_ACCEPT_OPEN`):
   - Opening the photo gets 303 to `/workspace/stores/documents/delivery?t=<payload>.<mac>`, and `store_document_views` gains one `issue` row for that manager, person, store and type.
   - The same link for the other Avenues manager gets 404 and records nothing. For the manager it serves 200, `image/jpeg`, the uploaded bytes exactly, and records one `deliver` row.
   - Opening Amal's civil ID front, Cara's missing CV, and Badr's CV (ended placement) each get 404 with no link; unchanged across those three.
7. **Denied paths** (`M05_ACCEPT_DENIED`):
   - An unknown person gets 404. Marina's manager, the company owner, StudentHub staff, Amal herself and the caller with no grant (for Amal), and Avenues' manager for Badr (ended), each get that same status and the same bytes for the page, and 404 with no link for the open.
   - A query string gets 404.
   - Signed out, the page gets 401; an unknown session gets the same status and the same bytes.
   - A cross-site open by Avenues' manager gets 403 with no link.
   - Unchanged.
8. **Revoked** (`M05_ACCEPT_REVOKED`): the fourth Avenues manager gets 200 for Amal; after their `store_manager_access` row is revoked, the page gives the same 404 bytes as an unknown person and the open gets 404.
9. **Not covered here:**
   - link expiry (60 seconds) and R2 storage;
   - the store's candidates list and person pages around this one (M-02);
   - an audit write failing (the page's 503);
   - a real browser check, and the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-store-candidate-documents-acceptance.test.ts` (tokens `M05_ACCEPT_*`), in the existing `npm run test:db` group, listed in `tools/test-runner/baseline.json`. Each test stands alone; Amal's uploads are made once per run, by whichever test runs first.
- Mutations: `packages/db/test/store-candidate-documents-acceptance-mutations.mjs` (a DB mutation script, listed in the baseline). It uses the exact failure classifier from #934: a mutant counts as killed only when the child exits normally with status 1, exactly one test fails, that failure is the named test's own `testCodeFailure` with `ERR_ASSERTION`, and its error line is the assertion the mutant targets. A setup or hook failure, a timeout, a signal, a spawn error or another test's failure is not a kill; a control run with a failing setup checks this. Nine mutants, all killed (author-run, locally):
  - an ended placement still gives sight;
  - any store the person manages gives sight of another;
  - a query string is taken;
  - a cross-site open is taken;
  - every format shows as Other;
  - missing documents show as on file;
  - a signed link serves any manager of the store;
  - any document type can be opened;
  - an issue is recorded as a delivery.
- A signed-out request is refused twice (no cookie, then no live session behind it), so no single mutant lets it through; the suite pins the 401. Opening a civil ID image is refused by the store delivery's type check and again by the `store_document_views` CHECK constraint; the type-check mutant is killed on the pinned 404 status.
- Commands, with a disposable local PostgreSQL 16 (the `pg_c_utf8` collation shim in `template1`):
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-store-candidate-documents-acceptance.test.js`: 4/4
  - `DATABASE_URL=… node packages/db/test/store-candidate-documents-acceptance-mutations.mjs`: 9/9 killed
- No product source, routes, wiring, packages or matrix rows changed. No production data, credentials or hosts are used.

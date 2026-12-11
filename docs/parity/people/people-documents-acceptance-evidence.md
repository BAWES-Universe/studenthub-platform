# A-03 a person's documents for staff: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. The people release rows stay "built" in the release matrix until the separate release check signs them off.

## Template

1. **Journey and row:** A-03 (legacy `/people/candidate-documents/:id`), served at `GET /workspace/people/:personId/documents` (each document type with its state, format and size) and `POST /workspace/people/:personId/documents/:type/open` (303 to a short signed link, `/workspace/civil-ids/delivery?t=…`). Only operator staff and the operator admin may open them; only the photo and the CV open here.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer` with `createRuntimeLoginFromEnv(env).application` and `createRuntimeCandidateDocumentsFromEnv(env)` (synthetic file storage, `DOCUMENT_STORAGE=synthetic-file`), over a migrated PostgreSQL fixture. The test sets synthetic keys: a 32-byte `SAFE_WRITE_SIGNING_KEY` and a 32-byte `DOCUMENT_SIGNING_KEY` in the runtime env, and a 32-byte `CIVIL_ID_ENCRYPTION_KEY` in the process environment while the runtime is built (the staff documents page is wired with the civil ID review, which reads that key there), restored afterwards. The fixture is a database of the suite's own (`helpers/isolated-import-database`, prefix `people_acceptance_`): created on the `DATABASE_URL` server, proven new and empty, migrated, and used by every fixture write, the login store and the gateway. Document storage is a new temporary folder, provisioned empty with `FileDocumentStore.create`. Teardown closes the login store's pool, drops only that database, and removes that folder, each even if the step before fails. Every write the suite causes lands in that database or that folder, including the `root` organization and the login store's expired-session sweep. This scopes the suite's own connections and files; it is not a claim about anything else on that server.
   - **Fixtures:** the operator organization `root`; operator staff and the operator admin (subtree); two candidates; a staff member granted only for themselves; a company's own staff member; a fresh signed-in caller with no grant. Both candidates save their name through the real profile editor. One uploads a photo (JPEG), a CV (PDF) and a civil ID front (PNG) through their own `/profile/documents/:slot/upload` form.
5. **Documents page** (`A03_ACCEPT_LIST`):
   - Operator staff and the admin each get 200 with "Documents for <name>". The photo shows "On file", "JPEG image" and its byte size, and the CV "On file", "PDF" and its size, each with an Open form. The civil ID front shows "On file", "PNG image" with no Open form, and the civil ID back "Missing" with no form.
   - The other candidate's page shows the photo and CV missing, with nothing to open.
   - A query string and an unknown person each get 404.
   - `principals`, `grants`, `person_profiles`, `authorization_mutation_audit` and the storage's `state.json` hash the same before and after.
6. **Open** (`A03_ACCEPT_OPEN`):
   - Staff opening the photo get 303 to `/workspace/civil-ids/delivery?t=<payload>.<mac>`. That link serves the uploaded bytes exactly (200) to that staff member, and gets 404 for the admin.
   - Opening the civil ID front, and opening the other candidate's missing photo, each get 404. The tables and the storage hash the same across those two refusals.
7. **Denied paths** (`A03_ACCEPT_DENIED`):
   - The candidate (for their own page), the self-scoped staff member, the company's staff member and the fresh caller with no grant (starting state asserted, separate from every target) each get 404 for the page, with no "On file" text, and 404 with no link for the open.
   - Signed out, the page and the open get 401; an unknown session gets the same status and the same bytes.
   - A cross-site open by staff gets 403 with no link.
   - The tables and the storage hash the same.
8. **Not covered here:**
   - civil ID photos, which open only from the civil ID review;
   - whether a successful open or delivery records a view (not asserted here);
   - link expiry (60 seconds) and R2 storage;
   - a real browser check, and the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-people-documents-acceptance.test.ts` (tokens `A03_ACCEPT_*`), in the existing `npm run test:db` group, listed in `tools/test-runner/baseline.json`. Each test stands alone; the fixtures' names and uploads are made once per run, by whichever test runs first.
- Mutations: `packages/db/test/people-documents-acceptance-mutations.mjs` (a DB mutation script, listed in the baseline). It uses the exact failure classifier from #934: a mutant counts as killed only when the child exits normally with status 1, exactly one test fails, that failure is the named test's own `testCodeFailure` with `ERR_ASSERTION`, and its error line is the assertion the mutant targets. A setup or hook failure, a timeout, a signal, a spawn error or another test's failure is not a kill; a control run with a failing setup checks this. Five mutants, all killed (author-run, locally):
  - every document on file gets an Open form;
  - missing documents show as on file;
  - the page ignores a query string;
  - a signed link serves anyone;
  - a cross-site open is taken.
- Two refusals are each checked in two places, so no single mutant changes them. With the person page's own "openable" check removed, opening a civil ID photo still gets 404. With the directory's staff check widened to any scope, a self-scoped staff member still gets 404 for the documents page. The suite pins both outcomes.
- Commands, with a disposable local PostgreSQL 16 (the `pg_c_utf8` collation shim in `template1`):
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-people-documents-acceptance.test.js`: 3/3
  - `DATABASE_URL=… node packages/db/test/people-documents-acceptance-mutations.mjs`: 5/5 killed
- No product source, routes, wiring, packages or matrix rows changed. No production data, credentials or hosts are used.

# C-04 a person's private documents: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row C-04 stays "built" in the release matrix until the separate release check signs it off.

The plan was proposed on #393 (comment 7609535159), in the same shape as the C-02 and U-01 evidence. Linear: SHU-952. The comms lane picked this row from the release matrix and reserved it in `contracts/reservations.md`. It is a different row from A-03, where staff read one person's documents (access lane, #992). This evidence does not approve dispatch, parity, activation or release.

## Template

1. **Journey and row:** C-04, a person's own private documents. The person opens `/profile/documents`, uploads a photo, a CV and a civil ID front through the page's own forms, views a document through a short signed link, replaces one and removes one.
2. **Revision:** `d97b78e4` (main when built). The run below is at the PR head on that base.
3. **Named reviewer:** the box product review, or GPT Dot if GPT picks it up on #393.
4. **Real entry point:**
   - Routes:
     - `GET /profile/documents`;
     - `POST /profile/documents/<slot>/upload` (multipart, with the page's submission key);
     - `POST /profile/documents/<slot>/view`, which redirects to a signed `/private-documents/delivery?t=…` link;
     - `GET /profile/documents/<slot>/remove` (the confirmation) and `POST` (the removal, with its signed stamp).
   - These run through `createGatewayServer` over `createRuntimeLoginFromEnv` and `createRuntimeCandidateDocumentsFromEnv`, with cookie sessions in `login_sessions`. Storage is `DOCUMENT_STORAGE=synthetic-file`, the production file store, in a temporary directory provisioned empty.
5. **Fixture:**
   - **Database:** the suite runs in a database of its own, made by the shared helper `packages/db/test/helpers/isolated-import-database.ts` on the `DATABASE_URL` server.
     - The helper registers the drop as soon as the database exists, and proves the pool reaches that new, empty database before migrating.
     - Every fixture write, the login store, the gateway and the documents runtime use only that database's exact URL.
     - Teardown closes the login store, drops the database and deletes the storage directory, each in a `finally`, so each runs even if the step before fails.
     - Nothing in the shared database is read or written.
   - **People, each with a session:** Noor and Sara are candidates. Omar holds no grant and is only ever someone else. There is also an unknown session and a signed-out visitor.
   - **Files:** a 28-byte JPEG, a 69-byte PNG and a minimal valid PDF.
6. **Normal path** (`OWNDOCS_ACCEPT_NORMAL`):
   - **Empty page:** "My documents" has four slots: Personal photo, CV, Civil ID front and Civil ID back. Each shows "Not uploaded" with its accepted formats and the 10 MiB limit, and has an upload form with the right `accept`. None offers View or Remove.
   - **Upload:** Noor uploads the JPEG photo, the PDF CV and the PNG civil ID front. Each gives 303 to `/profile/documents` with `no-store`.
     - The page shows each one "On file" with its format and size in bytes, and offers Replace, Remove and View.
     - Storage holds exactly those three files for her, byte for byte, and nothing retired.
   - **View:** View gives 303 to a short signed link on this site. Following it serves the uploaded bytes, with these headers:
     - `Content-Type` set to the file's format;
     - `Cache-Control: private, no-store`;
     - `Content-Disposition: attachment`;
     - `X-Content-Type-Options: nosniff`;
     - `Content-Security-Policy: default-src 'none'; sandbox`;
     - `Referrer-Policy: no-referrer`.
   - **Replace:** Noor uploads a PNG over the photo.
     - The page shows "PNG · 69 bytes", and a new link serves the PNG.
     - The old photo's link now gets 403 `{"error":"denied"}`.
     - Sending the same form again (same submission key) gets 409 "Your documents changed, try again."
     - Storage holds the PNG as her photo and the JPEG as retired, and the resend added nothing.
   - **Remove:** the confirmation reads "Remove your CV?" and "Staff and employers will no longer see it.", and carries a signed stamp and a submission key.
     - Posting it gives 303. The page shows the CV as not uploaded.
     - The CV's old link gets 403, and View on the CV goes back to the page.
     - Sending the same removal again gets 409 "This document changed, check it and try again."
     - Storage holds the photo and the civil ID front, with the JPEG and the CV retired.
7. **Denied paths** (`OWNDOCS_ACCEPT_DENIED`):
   - **Setup:** Sara uploads her own JPEG photo first and gets its link, so this journey stands alone. Everything below is compared against the state after that.
   - **Sign in:** signed out gets 401 on the page ("Sign in to view your documents", with a sign-in link), on upload ("Sign in to upload your document."), on view and on the removal page ("Sign in to manage your documents."). An unknown session gets the same bytes on each.
   - **Someone else:**
     - Omar's page shows all four slots empty while Sara has a photo.
     - Sara's link gets 403 `{"error":"denied"}` for Noor, for Omar and signed out.
     - A link with one character of its signature changed gets 403, even for Sara.
   - **Another site:** an upload, a view and a removal each get 403 from another Origin (marked same-origin), with no Origin, or from this Origin marked cross-site. The messages are "This upload must come from My documents." and "This action must come from My documents."
   - **A wrong file:**
     - each of these gets 400 "Choose a valid file in an accepted format.": a PNG as a CV, JPEG bytes declared as PNG, a submission key that is not one, and a PNG just over 10 MiB;
     - a body over the limit gets 413 "The file is too large. The maximum size is 10 MiB.", with `connection: close`;
     - a file part with no file chosen gets 400 "Choose a file first."
   - **Stamps:** a forged stamp gets 409 "This document changed, check it and try again.", and so does opening the removal of a CV that is not on file.
   - **Other methods and routes:**
     - POST and DELETE on the page, and the page asked for as JSON, each get 404 `{"error":"not_found"}`.
     - GET and PUT on upload, GET on view, DELETE on remove, and an unknown slot each get an empty 404 with `no-store`.
   - **What is compared:**
     - every stored and retired document in storage, in full;
     - every row of `principals`, `grants`, `login_sessions`, `authorization_mutation_audit` and `person_profiles`, whole and unfiltered (`row::text`).
     - All are the same before and after. Sara's photo is still hers and is still served to her.
     - Nothing else is compared. In storage that means upload tickets, receipts and read audit entries are not compared, because reads append audit entries and a refused upload can leave an unused ticket. No other side effect is checked.
   - Each answer is checked only for the status and the response fields named above (body text, content type, cache, location and connection headers where listed).

## Output and run

- **Test:** `packages/db/test/postgres-people-own-documents-acceptance.test.ts` (tokens `OWNDOCS_ACCEPT_*`). Its `postgres-` name puts it in the serial `npm run test:db` group. Both files are listed in `tools/test-runner/baseline.json`.
- **Mutations:** `packages/db/test/people-own-documents-acceptance-mutations.mjs`.
  - It uses the #934 classifier. A mutant counts only when exactly one test fails, and that failure is the named test's own `AssertionError` (`testCodeFailure`).
  - Before any mutant, each journey is run alone, unmutated, with the same name filter the mutants use. It must pass as exactly one test.
  - A control run then breaks the fixture in setup. It must be reported as a hook failure and never counted as a kill.
  - A mutant may edit more than one built module. Every module is restored before the next mutant.
  - All 13 are killed:
    - show every slot as not uploaded;
    - show a document's size in the wrong unit;
    - upload over the current file as if the slot were empty;
    - serve a document inline;
    - remove a document with any stamp;
    - accept a signed link whose signature was changed;
    - accept an upload from another Origin;
    - accept a view or removal from another Origin;
    - accept a format the slot does not take (both the lifecycle's format list and the content check's slot rule are removed, since each alone is backed by the other);
    - accept a file whose bytes are not its declared PNG;
    - treat an empty file as a wrong format;
    - open a view with GET;
    - serve the documents page to API callers.
  - Removing the lifecycle's owner check alone was equivalent, because storage also binds each link to its subject, so that mutant is not used.
- **Commands,** with a disposable local PostgreSQL:
  - `npm run build`
  - `DATABASE_URL=… node --test dist/packages/db/test/postgres-people-own-documents-acceptance.test.js` gives 2/2, and 2/2 again on a second run. With `--test-name-pattern="^OWNDOCS_ACCEPT_NORMAL "` and `"^OWNDOCS_ACCEPT_DENIED "` each gives 1/1. Each run is in a new database and a new storage directory, both removed afterwards.
  - `DATABASE_URL=… node packages/db/test/people-own-documents-acceptance-mutations.mjs` gives 13/13 killed.
- **Scope:**
  - No product source, routes, wiring, packages or matrix rows changed.
  - No production data, credentials, hosts or cloud storage are used.
  - Universe is untouched.

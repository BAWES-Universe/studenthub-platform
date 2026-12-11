# C-15 bank details: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. The people release rows stay "built" in the release matrix until the separate release check signs them off.

## Template

1. **Journey and row:** C-15 (`/profile/bank`, a candidate's own bank details), served at `GET /profile/bank` (masked details and the change form), `POST /profile/bank/review` (a review page that carries only a review reference) and `POST /profile/bank/confirm` (303 back to the page with the receipt).
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application)` over a migrated PostgreSQL fixture, with a synthetic 32-byte `SAFE_WRITE_SIGNING_KEY` (the bank details service is wired only when that key is set). The fixture is a database of the suite's own (`helpers/isolated-import-database`, prefix `people_acceptance_`): created on the `DATABASE_URL` server, proven new and empty (no grant, no bank details, no catalogue item), migrated, and used by every fixture write, the login store and the gateway. Teardown closes the login store's pool and then drops only that database, even if closing fails. Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`. Every write the suite causes lands in that database, including the `root` organization it creates and the login store's expired-session sweep when a session is written. This scopes the suite's own connections; it is not a claim about anything else on that server.
   - **Compared tables:** "both tables hash the same" below means the row count and an order-independent md5 of `candidate_bank_details` and `authorization_mutation_audit` are unchanged. No other table is compared.
   - **Fixtures:** the operator organization `root`; two active banks added through `ReferenceCatalogue.create` as an admin; three candidates (`candidate`, self, on `root`); a fresh signed-in caller with no grant. The IBANs are synthetic Kuwaiti IBANs with valid check digits, built in the test.
5. **Add** (`C15_ACCEPT_ADD`):
   - A candidate with no bank details sees "You haven’t added bank details yet.", the add form, and both catalogue banks.
   - The review page shows the bank, the masked IBAN (first four and last four characters) and the holder's name, and not the full IBAN; nothing is stored yet.
   - Confirming answers 303 to `/profile/bank?saved=<64 hex>`; `candidate_bank_details` holds the bank, IBAN and name, and `authorization_mutation_audit` has one `candidate.bank_details.safe_write` row.
   - The page then shows "Your bank details were saved.", the bank, the masked IBAN and the change form, and not the full IBAN.
   - A hand-typed `?saved=` value shows no notice. Another candidate opening the same receipt link sees no notice and none of the details. Both tables hash the same across these reads.
6. **Change** (`C15_ACCEPT_CHANGE`):
   - With details saved, a change review shows "Now" and "After the change", both masked.
   - A second review replaces the first: confirming the first answers 409 ("This review has expired, or your bank details changed while you were reviewing.") and both tables hash the same.
   - Confirming the newest review answers 303 and replaces the stored details; confirming it again answers 409 and both tables hash the same.
7. **Invalid values** (`C15_ACCEPT_INVALID`):
   - A blank form answers 400 and names each missing part ("Choose your bank.", "Enter your IBAN.", "Enter the account holder's name.").
   - An IBAN with wrong check digits answers 400 with "Enter a valid IBAN…".
   - A bank id that is not in the catalogue answers 400 with "Choose your bank from the list."
   - Both tables hash the same, and the candidate has no bank details.
8. **Denied paths** (`C15_ACCEPT_DENIED`), with one review staged by a candidate:
   - Signed out, the page answers 401, and an unknown session gets the same status and the same bytes. Review and confirm answer 401 signed out and for an unknown session.
   - A cross-site review and a cross-site confirm by the candidate answer 403.
   - A fresh caller with no grant (starting state asserted, separate from every target) gets 404 for the page and for a review.
   - Another candidate confirming that review answers 409.
   - Both tables hash the same, and the reviewing candidate has no saved details.
9. **Not covered here:**
   - review expiry and the JSON API behind the page, covered by the gateway's bank details tests;
   - a bank removed from the catalogue between review and confirm (covered by `postgres-bank-details.test.ts`);
   - payroll's use of the details;
   - a real browser check, and the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-people-bank-details-acceptance.test.ts` (tokens `C15_ACCEPT_*`), in the existing `npm run test:db` group, listed in `tools/test-runner/baseline.json`. Each test stands alone.
- Mutations: `packages/db/test/people-bank-details-acceptance-mutations.mjs` (a DB mutation script, listed in the baseline). It uses the exact failure classifier from #934: a mutant counts as killed only when the child exits normally with status 1, exactly one test fails, that failure is the named test's own `testCodeFailure` with `ERR_ASSERTION`, and its error line is the assertion the mutant targets. A setup or hook failure, a timeout, a signal, a spawn error or another test's failure is not a kill; a control run with a failing setup checks this. Seven mutants, all killed (author-run, locally):
  - the full IBAN reaches the review page;
  - a hand-typed receipt shows the saved notice;
  - a replaced review stays usable;
  - missing parts are not named;
  - an IBAN with bad check digits is accepted;
  - a cross-site form post is taken;
  - anyone signed in has bank details.
- Another candidate confirming someone's review: with the review list's session and person check removed, the confirm step behind it still answers 409. No single mutant changes that outcome; `C15_ACCEPT_DENIED` pins it.
- Commands, with a disposable local PostgreSQL 16 (the `pg_c_utf8` collation shim in `template1`):
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-people-bank-details-acceptance.test.js`: 4/4
  - `DATABASE_URL=… node packages/db/test/people-bank-details-acceptance-mutations.mjs`: 7/7 killed
- No product source, routes, wiring, packages or matrix rows changed. No production data, credentials or hosts are used.

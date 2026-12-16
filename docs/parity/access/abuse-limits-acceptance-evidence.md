# A8 abuse limits and IP blocks: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. The access release rows stay "built" in the release matrix until the separate release check signs them off.

## Template

1. **Journey and row:** A8 (SHU-155, I6). Per-person limits on writes and uploads, shared across sessions; an admin-managed IP block list at `/admin/ip-blocks` behind the trusted proxy (forwarding headers trusted only from the configured proxy); refusals are pages; changes audited.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application)` over a migrated PostgreSQL fixture, with `GATEWAY_TRUSTED_PROXIES` naming the loopback address the test connects from, so `X-Forwarded-For` names the client (one test also runs a gateway with no proxy configured). The fixture is a database of the suite's own (`helpers/isolated-import-database`, prefix `access_acceptance_`): created on the `DATABASE_URL` server, proven new and empty, migrated, and used by every fixture write, the login store and the gateway. Teardown closes the login store's pool and then drops only that database, even if closing fails. Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`. Addresses are from the documentation ranges (RFC 5737).
5. **Block** (`A8_ACCEPT_BLOCK`):
   - An operator admin opens the empty block list and blocks `203.0.113.0/24` with a reason. One `ip_blocks` row records who and why, and the list shows it.
   - From `203.0.113.7`, the sampled routes answer 403: `GET /signed-out` (signed out), `GET /profile/access` (signed in) and `GET /admin/ip-blocks` (the admin) each show the refusal page "We can’t accept requests from your network.", and `POST /companies/register` is refused. `/health` still answers, and `GET /signed-out` from another network is served. Other routes are not sampled.
   - Blocking the admin's own address answers 409, and no extra `ip_blocks` row appears (still one row).
   - Unblocking keeps the row with who and why, and the address is served again.
6. **Proxy trust** (`A8_ACCEPT_PROXY`):
   - Behind the proxy, the blocked forwarded address is refused, and the hop the proxy appended last decides: a forged earlier hop is ignored.
   - With no proxy configured, a forwarded address is not trusted.
7. **Limit** (`A8_ACCEPT_LIMIT`):
   - A person whose write counter is pre-seeded at the allowance (120 per 10 minutes, in `person_request_counts` for this window and the next; the suite does not make 120 writes) gets 429 on `POST /account/sign-out-everywhere` with `Retry-After` and the "Please slow down." page, in this browser and in another browser of theirs: the count is per person.
   - They can still read (`GET /account`), both of their sessions are still in `login_sessions` after the refused post (the only effect checked), and signing out (`POST /logout`) is not limited.
   - Another person is not limited.
8. **Denied paths** (`A8_ACCEPT_DENIED`):
   - A fresh signed-in caller with no grant (starting state asserted), separate from every target.
   - Operator staff (not admin), the zero-grant caller and an unknown session each get 404 with the signed-out bytes on the block list and on a block post.
   - A cross-site block by the admin answers 400.
   - `ip_blocks` hashes the same before and after, and the network is still served.
9. **Still needed:**
   - the real proxy in front of the gateway and its forwarding header;
   - the upload routes themselves under the limit (the upload suite below samples requests the gate refuses before any route runs);
   - a real browser check;
   - the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-access-abuse-acceptance.test.ts` (tokens `A8_ACCEPT_*`), in the existing `npm run test:db` group. Each test stands alone.
- Mutations: `packages/db/test/access-abuse-acceptance-mutations.mjs` (discovered as a DB mutation script). It uses the exact failure classifier from #934: a mutant counts as killed only when the child exits normally with status 1, exactly one test fails, that failure is the named test's own `testCodeFailure` with `ERR_ASSERTION`, and its error line is the assertion the mutant targets. A setup or hook failure, a timeout, a signal, a spawn error or another test's failure is not a kill; a control run with a failing setup checks this. Nine mutants, all killed (author-run, locally):
  - a blocked address is served;
  - `/health` is refused to a blocked address;
  - an admin may block their own address;
  - forwarding headers are trusted from any peer;
  - the first forwarded hop decides;
  - the write limit is doubled;
  - signing out is limited;
  - staff manage the block list;
  - a cross-site block is applied.
- Commands, with a disposable local PostgreSQL 16 (the `pg_c_utf8` collation shim in `template1`):
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-access-abuse-acceptance.test.js`: 4/4
  - `DATABASE_URL=… node packages/db/test/access-abuse-acceptance-mutations.mjs`: 10/10 killed
- No product source, routes, wiring, packages or matrix rows changed. No production data, credentials or hosts are used.

## Upload limit (30 per hour)

A separate suite, `packages/db/test/postgres-access-upload-limit-acceptance.test.ts` (tokens `UPLOAD_ACCEPT_*`), on the same real entry point. It runs in a database of its own (prefix `access_acceptance_`).

- **Database scope:** every write the suite causes lands in that database (the fixture people, `login_sessions`, `person_request_counts` and `authorization_mutation_audit`), which teardown drops after closing the login store and each gateway runtime. This is not a claim about anything else on the server.
- **Sampled uploads:** a multipart form (`POST /profile/documents/cv/upload`), an image (`image/png`), a PDF (`application/pdf`) and the JSON document upload (`POST /organization-documents/upload`). The gate answers before any route runs, so these show the limit only, not the upload routes.
- **Limit** (`UPLOAD_ACCEPT_LIMIT`): a person whose upload counter is pre-seeded at 30 (this hour's window and the next; the suite makes no 30 uploads) gets 429 on each sampled upload, from two browsers of theirs, with `Retry-After` between 1 and 3600 seconds and `cache-control: no-store`. HTML requests get the "Please slow down." page and the JSON request gets `{"error":"rate_limited"}`. The eight refused uploads are still counted, as uploads; nothing is added to their write counter.
- **Last allowed upload** (`UPLOAD_ACCEPT_LAST`): a person pre-seeded at 29 uploads in this hour's window is not limited on a multipart upload, and the next multipart upload gets 429. The suite asserts both requests fell in the seeded window (it waits for the next hour when fewer than 15 seconds remain) and that both are counted as uploads (31 in total).
- **Counted apart** (`UPLOAD_ACCEPT_SEPARATE`):
  - The upload-limited person's form write (`POST /account/sign-out-everywhere`) is not limited (the route answers 400 for the bad reason), reading `/account` answers 200, and `POST /logout` answers 303.
  - A person pre-seeded at the write allowance (120) gets 429 on that form write, but their multipart upload is not limited.
  - A person whose 30 uploads are in last hour's window is not limited.
  - Another person is not limited on any sampled upload, and each is counted once as an upload.
- **Bearer sessions** (`UPLOAD_ACCEPT_BEARER`): the JSON upload with the limited person's session as a bearer token gets 429, alone and beside another person's cookie. An unknown bearer token beside that cookie is not limited. The cookie's person is charged for both requests that named them.
- **Mutations:** `packages/db/test/access-upload-limit-acceptance-mutations.mjs`, with the same #934 classifier, a failing-setup control, and a check that each journey passes alone and unmutated (`# pass 1`) before any mutant is scored. Ten mutants, all killed (author-run, locally):
  - the upload limit is 31;
  - the upload limit is 29 (the 30th upload is refused);
  - a multipart form is not an upload;
  - an image is not an upload;
  - a PDF is not an upload;
  - the JSON document upload is not an upload;
  - uploads are charged to the write counter;
  - every write counts as an upload;
  - the bearer session is not charged;
  - only the cookie's person is charged.
- **Not killed by a mutant, observed only:** a one-hour window rather than another length. The suite pre-seeds the hour's window, so a shorter window would only show when it does not start with the hour; no mutant is claimed for it.
- **Commands:**
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-access-upload-limit-acceptance.test.js`: 4/4
  - `DATABASE_URL=… node packages/db/test/access-upload-limit-acceptance-mutations.mjs`: 10/10 killed

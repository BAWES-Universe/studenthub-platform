# C-08 a person's invitations: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. The recruit release rows stay "built" in the release matrix until the separate release check signs them off.

## Template

1. **Journey and row:** C-08 (legacy `/invitations`, `/invitations/:id`), served at `GET /recruit/invitations` (the person's invitations) and `GET /recruit/invitations/:id` (one invitation), with `POST /recruit/invitations/:id/(seen|accept|decline)`. Staff with authority over a request's pipeline invite a person with the candidate role (`POST /recruit/staff/requests/:id/invitations`) and may withdraw it (`POST /recruit/staff/invitations/:id/withdraw`). Accepting puts the person on the request's pipeline at "contacted" in the same transaction.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application)` over a migrated PostgreSQL fixture. The fixture is a database of the suite's own (`helpers/isolated-import-database`, prefix `recruit_acceptance_`): created on the `DATABASE_URL` server, proven new and empty (no grant, no invitation), migrated, and used by every fixture write, the login store and the gateway. Teardown closes the login store's pool and then drops only that database, even if closing fails. Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`. Every write the suite causes lands in that database, including the `root` organization it creates and the login store's expired-session sweep when a session is written. This scopes the suite's own connections; it is not a claim about anything else on that server.
   - **Fixtures:** the operator organization `root`; a recruitment lead (`admin`, subtree, on `root`: the pipeline lead); two candidates (`candidate`, self, on `root`); a company under `root` with its owner and one store, created through `PostgresOrganizationStoresStore`; a fresh signed-in caller with no grant. Each test's open request is created by the company's owner through `PostgresRecruitRequestsStore.create`. Invitations and the withdrawal go through the real staff forms.
5. **Invite and accept** (`C08_ACCEPT_ACCEPT`):
   - Starting state: no invitation, card or notice on the request.
   - The lead invites the candidate: 303 back to the request's invitations, one invitation `sent`, and an `invitation.sent` notice for the person in `recruit_outbox`.
   - The person's list shows the position, the company and store, "New", the pay, and the accept, decline and mark-seen forms; the invitation's page shows the same.
   - Marking it seen shows "Seen" without the mark-seen form.
   - Accepting answers 303 back to the list: the invitation is `accepted`, the person has one pipeline card at `contacted`, the request is `filling`, and an `invitation.accepted` notice goes to the inviter (no recruiter is assigned). The page shows "Accepted" with no answers left.
   - Declining or accepting again then answers 409, and the six recruit tables hash the same before and after.
6. **Decline and withdraw** (`C08_ACCEPT_DECLINE`):
   - A declined invitation shows "Declined", adds no pipeline card, and leaves the request open; an `invitation.declined` notice goes to the inviter.
   - The lead withdraws the other candidate's invitation: it shows "Withdrawn" with no answers, an `invitation.withdrawn` notice goes to the person, and accepting it answers 409 and writes nothing. There is still no pipeline card.
7. **Denied paths** (`C08_ACCEPT_DENIED`):
   - Another candidate, a fresh signed-in caller with no grant (starting state asserted, separate from every target), the company's owner and the lead each get 404 on the person's invitation page and on marking it seen, accepting or declining it.
   - The caller's own list opens and is empty ("You have no invitations yet.").
   - Signed out, the list, the invitation page and accepting answer 401 (the sign-in page); an unknown session gets the same status and the same bytes.
   - The lead inviting a person without the candidate role answers 404; the company's owner withdrawing the invitation answers 404; a cross-site accept answers 403.
   - `recruit_invitations`, `recruit_pipeline_cards`, `recruit_pipeline_events`, `recruit_requests`, `recruit_request_events` and `recruit_outbox` hash the same before and after, and the invitation is still `sent`.
8. **Still needed:**
   - a real browser check of the list, the invitation page and its buttons;
   - an assigned recruiter (not only the lead) inviting, and their notices;
   - accepting after the person was already suggested on the pipeline (the card moves to contacted), and after a withdrawn card (refused);
   - delivery of the queued notices (the comms lane);
   - imported legacy invitations;
   - the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-recruit-invitations-acceptance.test.ts` (tokens `C08_ACCEPT_*`), in the existing `npm run test:db` group. Each test stands alone.
- Mutations: `packages/db/test/recruit-invitations-acceptance-mutations.mjs` (discovered as a DB mutation script). It uses the exact failure classifier from #934: a mutant counts as killed only when the child exits normally with status 1, exactly one test fails, that failure is the named test's own `testCodeFailure` with `ERR_ASSERTION`, and its error line is the assertion the mutant targets. A setup or hook failure, a timeout, a signal, a spawn error or another test's failure is not a kill; a control run with a failing setup checks this. Eleven mutants, all killed (author-run, locally):
  - accepting adds the card at suggested;
  - the request does not start filling;
  - the accept notice goes to the person;
  - an accepted invitation can be declined;
  - declining adds a card;
  - a withdrawn invitation can be accepted;
  - anyone sees every invitation;
  - anyone answers another person's invitation;
  - anyone withdraws an invitation;
  - a person without the candidate role is invited;
  - a cross-site answer is taken.
- Commands, with a disposable local PostgreSQL 16 (the `pg_c_utf8` collation shim in `template1`):
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-recruit-invitations-acceptance.test.js`: 3/3
  - `DATABASE_URL=… node packages/db/test/recruit-invitations-acceptance-mutations.mjs`: 11/11 killed
- No product source, routes, wiring, packages or matrix rows changed. No production data, credentials or hosts are used.

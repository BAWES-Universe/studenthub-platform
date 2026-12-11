# O-07 a company's candidates: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. The people release rows stay "built" in the release matrix until the separate release check signs them off.

## Template

1. **Journey and row:** O-07 (legacy company `/candidates` and `/candidates/:id`), served at `GET /organization/:orgId/candidates` (the people placed at the company's stores, those working now first) and `GET /organization/:orgId/candidates/:personId` (one person's placements at the company). StudentHub staff and the company's owners and recruiters may read them; sub-companies only with a subtree grant. The pages show the person's name, the store and the placement dates; the list and the detail link carry the person's id.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application)` with `WORK_LANE_ENABLED=true`, over a migrated PostgreSQL fixture. The fixture is a database of the suite's own (`helpers/isolated-import-database`, prefix `people_acceptance_`): created on the `DATABASE_URL` server, proven new and empty (no grant, no placement), migrated, and used by every fixture write, the login store and the gateway. Teardown closes the login store's pool and then drops only that database, even if closing fails. Each gateway's login runtime and server are closed by cleanups registered as soon as each is acquired. Every write the suite causes lands in that database, including the `root` organization and the login store's expired-session sweep. This scopes the suite's own connections; it is not a claim about anything else on that server.
   - **Fixtures:** `root` (StudentHub); Sultan Co (`P`) with stores Avenues and Marina; Kids Co (`K`), a sub-company of `P`, with Kids Mall; Other Co (`Q`) with Souq; Empty Co (`E`) with no placements. Grants: StudentHub staff (`root`, subtree), a `P` owner with subtree, a `P` owner and a `P` recruiter (self), a `Q` owner (self), a candidate (`root`, self) who is also placed at `P`, and a fresh signed-in caller with no grant (starting state asserted). Names are the principals' display names; one carries markup, quotes and `&`. Placements are made by the work lane's own `PlacementService` as StudentHub staff, each with a synthetic pay contract: Amal at Avenues (ended) and Marina (now), Abeer at Avenues (ended), Badr at Kids Mall (now), Eman at Souq (now).
   - **Compared tables:** "unchanged" below means the row count and an order-independent md5 of `work_assignments`, `organization_stores`, `organizations`, `principals`, `person_profiles`, `grants` and `login_sessions` are the same before and after. No other table is compared.
   - **Dates:** the gateway decides "Working now" on its own Kuwait clock. Every placement edge is at least five days from the fixture's date, and each page read checks the gateway's Kuwait date before and after is within five days of it.
5. **List** (`O07_ACCEPT_LIST`):
   - Staff and the subtree owner get 200 for `P` with exactly three linked rows in this order: Amal (Marina, "Working now"), Badr (Kids Mall, "Working now"), Abeer (Avenues, with the period). Nothing of Eman, Souq or Eman's id.
   - The self-scoped owner and the recruiter get Amal then Abeer, and nothing of Badr, Kids Mall or Badr's id.
   - The subtree owner's `K` page lists Badr and not Amal. Empty Co's page says no one has been placed yet.
   - The seven tables are unchanged.
6. **Person page** (`O07_ACCEPT_DETAIL`):
   - The owner opening Amal gets 200 with her name as the title, breadcrumbs to the company and the list, and two rows newest first: Marina (from its start date, "Working now"), then Avenues (its period, "Ended").
   - The recruiter opening Abeer gets the name escaped, with no raw markup.
   - The subtree owner opening Badr sees Kids Mall, "Working now".
   - A person never placed anywhere gets 404. The self-scoped owner opening Badr (sub-company) or Eman (another company), and staff opening Eman under `P`, get that same status and the same bytes.
   - The seven tables are unchanged.
7. **Denied paths** (`O07_ACCEPT_DENIED`):
   - An unknown company gets 404. The `Q` owner, the candidate and the caller with no grant get that same status and the same bytes for `P`'s list and Amal's page under `P`. The `Q` owner's own list shows Eman and not Amal.
   - A query string gets 400 with no names.
   - Signed out, both pages get 401; an unknown session gets the same status and the same bytes.
   - The seven tables are unchanged.
8. **Switched off** (`O07_ACCEPT_OFF`): without `WORK_LANE_ENABLED`, both pages answer 503 "Candidates unavailable" to staff, with no names.
9. **Not covered here:**
   - the 500-placement cap and its notice;
   - Arabic copy (the pages are English only);
   - methods other than GET;
   - a real browser check, and the operator's sign-off for the release row.

## Output and run

- Test: `packages/db/test/postgres-company-candidates-acceptance.test.ts` (tokens `O07_ACCEPT_*`), in the existing `npm run test:db` group, listed in `tools/test-runner/baseline.json`. Each test stands alone.
- Mutations: `packages/db/test/company-candidates-acceptance-mutations.mjs` (a DB mutation script, listed in the baseline). It uses the exact failure classifier from #934: a mutant counts as killed only when the child exits normally with status 1, exactly one test fails, that failure is the named test's own `testCodeFailure` with `ERR_ASSERTION`, and its error line is the assertion the mutant targets. A setup or hook failure, a timeout, a signal, a spawn error or another test's failure is not a kill; a control run with a failing setup checks this. Eight mutants, all killed (author-run, locally):
  - an ended placement counts as working now;
  - people are listed by name only;
  - a self-scoped company role reaches sub-companies;
  - placements are listed oldest first;
  - the person's name is not escaped;
  - anyone signed in reaches any company;
  - a query string is taken;
  - a signed-out visitor is not sent to sign in.
- Two outcomes are checked in two places, so no single mutant changes them. The person page keeps only the asked person's placements, and the store query already filters by that person. With the work lane switched off, the page's own check and the missing work services both end in the same 503. The suite pins both outcomes.
- Commands, with a disposable local PostgreSQL 16 (the `pg_c_utf8` collation shim in `template1`):
  - `npm run build`
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-company-candidates-acceptance.test.js`: 4/4
  - `DATABASE_URL=… node packages/db/test/company-candidates-acceptance-mutations.mjs`: 8/8 killed
- No product source, routes, wiring, packages or matrix rows changed. No production data, credentials or hosts are used.

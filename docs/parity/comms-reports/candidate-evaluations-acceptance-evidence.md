# A-30 candidate evaluations: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. The release row's `verified` gate stays open until the separate release check signs it off.

## Legacy comparison

Every action of legacy's two `CandidateEvaluationController.php` files has a served page:

| Legacy action | Served at |
| --- | --- |
| admin `list-question`, `list-assigned-question`; staff `list-question-by-dept` | `GET /candidate-evaluations`, `GET /candidate-evaluations/departments/<code>` |
| admin `view-question` | `GET /candidate-evaluations/questions/<id>` |
| admin `create-question`, `update-question`, `assign-question` | `POST /candidate-evaluations` with `action` create or update (wording and departments are saved together) |
| admin `delete` | `POST /candidate-evaluations` with `action` retire (retired, never deleted, so written evaluations keep it) |
| staff `create`, `list-report` | `GET`/`POST /candidate-evaluations/people/<person>` |
| admin and staff `view-report` | `GET /candidate-evaluations/evaluations/<id>` |
| admin and staff `pdf` | `GET /candidate-evaluations/evaluations/<id>/pdf` |
| admin `list-candidate-report` (filters `staffID`, `candidateID`, `departmentID`) | `GET /candidate-evaluations/reports?staff=&person=&department=` |

So nothing is missing for `built`. The Arabic PDF follow-up landed in #848, with its limits stated in `arabic-pdf-evidence.md`.

## Template

1. **Journey and row:** A-30, `/candidate-evaluations` and the four route families above. They serve HTML and JSON. StudentHub staff read the bank and write and read evaluations. Operator admins also manage the bank and read the reports list.
2. **Revision:** `main` at the time of writing. The run below is at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry point:** `createGatewayServer(createRuntimeLoginFromEnv(env).application)` over a migrated PostgreSQL fixture. Sessions are written to `login_sessions` by `PostgresLoginStore.sessions.put`.
   - **Database scope:** the fixture is a database of the suite's own (`helpers/isolated-import-database`, prefix `evaluations_acceptance_`).
     - Before setup, a check asserts that the database has no grant, no question and no evaluation.
     - The fixture, the login store and the gateway all use only that database.
   - **Cleanup:**
     - Teardown closes the login store's pool and then drops only that database, even if closing fails.
     - In each test, the runtime's and the server's closes are registered as each is created. They run in reverse order, every step runs, and the first failure is rethrown.
   - **Fixtures (SQL):**
     - Organizations: `root` (StudentHub) and the company `P` under it.
     - People: `adm` (admin, subtree, on `root`), `stf` (staff, subtree, on `root`), `fin` (finance, subtree, on `root`), `own` (org-owner of `P`), `nobody` (no grant), and the candidates `noor` and `sara`.
       - Each has a synthetic email address.
       - Noor's profile name, "Noor Candidate", differs from her principal name, so the pages are seen to take the profile name.
     - Every question and every evaluation is written through the gateway's own forms, never by SQL.
   - **Two checks on every 200 answer:**
     - Every page and JSON answer the suite reads through its `shown` helper must answer 200 with `cache-control: no-store`.
     - It must hold none of the six email addresses anywhere in the body.
   - **The compared tables:** these eight tables are compared, by row count and a hash of every row, before and after the steps that must not write:
     - `candidate_evaluation_questions`
     - `candidate_evaluation_question_departments`
     - `candidate_evaluations`
     - `candidate_evaluation_answers`
     - `principals`
     - `person_profiles`
     - `grants`
     - `login_sessions`
5. **Normal journey** (`EVAL_ACCEPT_NORMAL`):
   - **The empty bank:**
     - The admin's bank is empty, and the admin may manage it.
     - It lists legacy's five departments in legacy's order, by code and name.
   - **Building the bank:**
     - The admin adds three questions:
       - "Greets customers warmly?", in departments 3 and 1, from the HTML form. The answer is 303 back to the bank.
       - "Knows the product range?", in department 1.
       - "Handles complaints calmly?", in no department.
       - The last two are added as JSON calls, each answered 201 with its id.
     - The second question is reworded to "Knows the full &lt;product&gt; range?" and moved into departments 2 and 1, at its current version. The answer is 200.
   - **The bank as staff see it:**
     - `canManage` is false, there are no edit forms (`questions: []`), and the bank holds three questions.
     - Each department's questions appear oldest first, as exactly these lists: 1 has the first two, 2 has the second, 3 has the first, and 4 and 5 are empty.
     - The third question shows under "unassigned".
     - The admin's edit list gives each question with its departments in ascending order.
     - Department 1's page and the second question's page give the same questions. The question page names departments 1 and 2.
     - On the bank, department and question HTML pages, the question's markup is escaped.
   - **Writing an evaluation:**
     - Noor's page with `?department=1` shows her profile name, no evaluations, and a form with department 1's two questions.
     - Staff save it from the HTML form, with ratings 8 and 5. The second answer holds markup, `&` and a line break.
     - The answer is 303. Its `Location` is the new evaluation's page. Exactly one evaluation row is stored.
     - Its answers are stored one per question, at positions 1 and 2, with the wording each was asked with and each rating.
   - **Retiring a question:**
     - The admin retires the first question at its current version. The answer is 200.
     - The questions table still holds 3 rows, so the question is kept, not deleted.
     - The staff bank now holds 2 questions. Department 1 lists only the second question, and department 3 is empty.
   - **Reading the evaluation back:**
     - The JSON detail has exactly these fields: id, department 1, the period `2026-11-01` to `2026-11-30`, the writer "Staff Synthetic", and the written time equal to that row's own `created_at` in Kuwait time.
     - It also holds the average `6.5`, Noor's id and profile name, and both answers, the retired question's wording included.
   - **The evaluation page and its PDF:**
     - The HTML page shows the answer escaped, with its line break as `<br>`, and links its PDF.
     - The PDF answers 200 with these headers:
       - `application/pdf`
       - `no-store`
       - `attachment; filename="candidate-evaluation-<id>.pdf"`
     - It starts with `%PDF-`, and its byte length equals `content-length`.
   - **Two more evaluations:**
     - The admin evaluates Noor for department 2 (rating 10, a JSON save answered 201). Department 2's form asks only the reworded question.
     - Staff evaluate Sara for department 1. Department 1's form now leaves out the retired question.
   - **Noor's list:**
     - Her page lists her two evaluations newest first, with department, average (`10.0`, `6.5`) and writer.
     - Each listed evaluation has exactly the summary fields, and there is no form until a department is picked.
   - **The reports list:**
     - It has exactly its fields. It holds 3 evaluations on 1 page, newest first: Sara's, then Noor's two.
     - The filters offer the two writers and the two people, by name.
     - Filtering by writer, by person, by department, by all three together, and by a person with none gives exactly the expected ids.
   - **Reading changes nothing:**
     - As staff and as admin, the suite reads the bank, Noor's page with and without the form, the evaluation and its PDF, and the admin reads the reports list.
     - The compared tables hash the same before and after.
6. **Stale forms and refusals** (`EVAL_ACCEPT_STALE`):
   - **Stale question forms:**
     - After another edit, an edit from the older form answers 409. The answer holds the question as it is now ("Arrives on time, every shift?", department 4) and the text that was not saved.
     - A retire from the older form also answers 409.
     - A question of 226 characters answers 400 `invalid_question`.
     - The compared tables hash the same before and after.
   - **The bank changing under an open evaluation form:**
     - Staff open Sara's department 4 form. An admin then rewords its only question. The save answers 400 `questions_changed`.
     - Staff reopen the form. A new question then joins department 4. The save again answers 400 `questions_changed`.
     - The compared tables hash the same before and after.
   - **Invalid answers:** on the current form, each of these answers 400 with its field:
     - a rating of 11 (`invalid_rating`);
     - a period that ends before it starts (`invalid_dates`);
     - an empty answer (`invalid_answer`).
     - The compared tables hash the same before and after. The same form filled in properly is then saved (201).
   - **Retiring twice:** after a retire, retiring again or editing at the same version each answer 400 `retired`. The compared tables hash the same before and after.
7. **Denied** (`EVAL_ACCEPT_DENIED`):
   - **The callers:**
     - StudentHub finance (no staff grant), the company's owner, a person with no grant, an unknown session, and a signed-out caller.
   - **The routes:**
     - Each GETs eight routes, as JSON and as HTML: the bank, a department, a question, a person, a person's form, an evaluation, its PDF and the reports list.
     - Each also POSTs three forms: a bank create, a bank retire and an evaluation.
   - **The reference answer:** the signed-out caller's 404 for the bank, for each `Accept`, which is asserted to be 404. Every denied answer must equal it byte for byte, status and body.
   - **Staff who are not admins:**
     - A staff POST to the bank answers 405 with `Allow: GET`.
     - Staff get the same 404 for the reports list, as JSON and as HTML.
   - **Writes from another site:** an admin's bank write and a staff evaluation each answer 403 `{ "status": "forbidden" }` when sent:
     - from another origin, marked cross-site;
     - with no Origin;
     - from another origin that says it is same-site;
     - from this origin, marked cross-site.
   - **Nothing written:** the compared tables hash the same before the denied requests and after all of them.

## Mutation harness

`node packages/db/test/candidate-evaluations-acceptance-mutations.mjs` (needs `DATABASE_URL` and a built tree).

**How each mutant is run:**
- Each mutation rewrites one built module, and must bind exactly once.
- The named test is then run alone.
- The module is restored before the next mutation.

**What counts as a kill:** the child exits normally with status 1, exactly one test fails (the named one), and its TAP block says `failureType: 'testCodeFailure'` with an `AssertionError`. That error must carry the mutant's pinned message.

**Controls:**
- The unmutated suite and the restored suite must each report `# pass 3`.
- A control breaks the fixture's empty-database check. It must fail as `hookFailed` and is not counted as a kill.

| Mutant | Test | Pinned assertion |
| --- | --- | --- |
| give staff the admin's edit forms | NORMAL | staff get no edit forms |
| keep a retired question in the bank | NORMAL | a retired question leaves the bank |
| round the average to a whole number | NORMAL | the evaluation as written |
| list a person's oldest evaluation first | NORMAL | a person's evaluations, newest first |
| ignore the writer filter on the reports list | NORMAL | reports filtered by staff=stf |
| send a saved evaluation back to the bank | NORMAL | the redirect names the new evaluation |
| let the PDF be cached | NORMAL | the PDF downloads, never cached |
| ask a retired question on the form | NORMAL | the form leaves out a retired question |
| overwrite a question from a stale form | STALE | an edit from a stale form is a conflict |
| save answers to a question reworded under the form | STALE | a question reworded under the open form: refused |
| accept a rating of 11 | STALE | a rating of 11: refused |
| accept a period that ends before it starts | STALE | a period that ends before it starts: refused |
| forget a question was retired | STALE | a retired question cannot be retired again |
| count StudentHub finance as staff | DENIED | finance GET /candidate-evaluations application/json: the same not found |
| let any staff member manage the bank | DENIED | staff POST to the bank: method not allowed |
| accept a write from another origin | DENIED | an admin's bank write from another origin that says it is same-site: forbidden |
| accept a cross-site fetch that names this origin | DENIED | an admin's bank write from a cross-site fetch with this origin: forbidden |

**Run:** 17/17 killed, and the control was not counted.

**Equivalent mutants, not counted:**
- **The reports list's gateway admin check:** the reports service checks again that the viewer is an operator admin, so the page still answers 404.
- **The no-Origin half of the same-origin check:** a missing Origin also fails the equality check.

Both are left as defence in depth.

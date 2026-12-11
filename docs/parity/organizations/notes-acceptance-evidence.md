# O-06 A company's notes: synthetic acceptance evidence

This is synthetic acceptance evidence for one built journey, against fixtures. It is **not release verification**. Row O-06 stays "built" in the release matrix until the separate release check signs it off.

It follows the O-05 company stores evidence (`stores-acceptance-evidence.md`) and uses GPT's strict mutant verdict, with each mutant pinned to its expected assertion. It does not approve dispatch, parity, activation or release.

## Template

1. **Journey and row:** O-06, `/organization/:orgId/notes` and `/organization/:orgId/notes/:noteId`. Notes are StudentHub's own record of a company. StudentHub staff and admin can:
   - read the company's notes, newest first;
   - open each note on its own page;
   - add a typed note through the page's preview and confirm forms.
2. **Revision:** main at `d97b78e4`. The suite and the mutation run below are at the PR head on that base.
3. **Named reviewer:** GPT Dot (#393).
4. **Real entry points:** these run through `createGatewayServer(createRuntimeLoginFromEnv(env).application)` with `SAFE_WRITE_SIGNING_KEY` set (32 random bytes), and are HTML only:
   - `GET`/`HEAD /organization/<org>/notes[?saved=note]`;
   - `GET /organization/<org>/notes/<id>`;
   - `POST /organization/<org>/notes/preview`;
   - `POST /organization/<org>/notes/confirm`.

   Cookie sessions are stored in `login_sessions`, put there by `PostgresLoginStore.sessions.put`.
5. **Fixture:**
   - The suite runs in a database of its own, made by the shared helper `helpers/isolated-import-database.ts` with the prefix `org_notes_acceptance_`. The helper registers the drop as soon as the database exists and proves it is new and empty before migrating. Every fixture write, the login store and the gateway use only that database. The suite asserts it starts with no grant and no note.
   - **Organizations:** root is StudentHub, the operator. Sultan Co sits under it, with its sub-companies Sultan Kids and Sultan Empty (no notes). Outside Co is another company under root. Gone Co has a row in `organization_deletions`.
   - **Notes,** each written straight into `organization_notes` with a fixed `created_at`:
     - Sultan Co has three: an internal note on 1 November 2026, then a phone call and a task at the same instant on 15 November. The task's id is later. The phone call's text has a line break, `<two>` and `&`.
     - Sultan Kids, Outside Co and Gone Co have one note each.
   - **Readers:**
     - StudentHub staff and admin (root, subtree);
     - Sultan Co's owner, recruiter and finance user (subtree);
     - Outside Co's owner;
     - a person with a candidate grant at Sultan Co.
   - **Authorization under test** is only the real wiring: `organizationNoteDecision` inside `PostgresOrganizationNotesStore`, after its `organizationLive` check.
6. **Normal path** (`ORG_NOTES_ACCEPT_NORMAL`):
   - **List:** for staff and admin, the page is matched whole from the breadcrumb to the add form. It shows task, phone call, internal note: newest first, the later id first at the same instant, with text escaped.
   - **Sub-companies:** Sultan Kids' page shows its one note. Sultan Empty says "No notes yet."
   - **A note's page:** the phone call's page is matched whole. It shows the type heading, the time, and the escaped text with its line break kept.
   - **Not on Sultan Co's pages (404):** Sultan Kids' and Outside Co's notes, an unknown id, a path that is not an id, and `0`.
   - **HEAD** answers 200, `no-store`, with no body.
   - **Reading changes nothing:** the seven watched tables hash unchanged after the reads: `organization_notes`, `authorization_mutation_audit`, `organizations`, `organization_deletions`, `principals`, `grants`, `login_sessions`.
   - **Adding a note:**
     - Staff preview a phone call. The preview page is matched whole and carries the note and the seven token fields. The seven watched tables hash unchanged after the preview.
     - Confirming answers 303 to `/organization/P/notes?saved=note`, `no-store`.
     - `organization_notes` then holds exactly one new row: a phone call by staff with the text as typed. `authorization_mutation_audit` holds one `organization.note.safe_write` row.
     - The list shows "Note saved." with the new note first.
   - **Replay:** confirming the same token again answers 409 "This note was already saved or its preview expired." The seven watched tables hash unchanged after the replay.
   - No 200 page shows another company's note, except Sultan Kids' own page.
7. **Denied paths** (`ORG_NOTES_ACCEPT_DENIED`):
   - These get 404 with the same bytes as a company that does not exist, pinned once from staff's unknown-company answer:
     - Sultan Co's owner, recruiter and finance user, Outside Co's owner and the person, on the list and on a note's page;
     - staff and admin on the operator's own page;
     - staff on Gone Co (deleted), on its list and its note;
     - an unknown company, and two malformed company ids.
   - **Adding:**
     - The owner, the recruiter and Outside Co's owner previewing a note get that same 404. So does staff previewing a note for Gone Co.
     - The owner confirming with staff's token gets the same 404.
   - **Signing in:** signed out and an unknown session get the same 401, on the list, on a note and on a preview.
   - **Bad requests (400 "Invalid note"):**
     - these query strings: `?x=1`, `?saved=other`, `?saved=note&saved=note`, and a query string on a note;
     - a blank note, an unknown note type, a missing field, an extra field, and a JSON body.
   - **Cross-site:** a cross-site preview gets 403 "This note must be added from StudentHub itself."
   - **Tampering:** a token used with different text, or at another company, gets 409.
   - **Other methods:** PUT and DELETE get the same status and body as an unknown route.
   - **Watched tables unchanged:** the seven watched tables named above hash unchanged across the denied test.
8. **Switched off** (`ORG_NOTES_ACCEPT_OFF`): without `SAFE_WRITE_SIGNING_KEY` the notes service is not wired. The list and a note's page answer 503 "Notes unavailable" to staff, with no note text.
9. **Existing paths, run unchanged:** `apps/gateway/test/organization-notes-page.test.ts` and `apps/gateway/test/organization-note-detail.test.ts`.
10. **Observed in the mutation run:** without the page's own read check before a preview, the owner's preview is still refused, because the safe-write store checks again. That check is the mutant "preview a note without reading the company first". The owner's confirm then reaches the token check and gets 409 instead of the not-found answer, so that mutant is pinned there.
11. **Still needed:**
    - legacy parity against legacy's company notes on real rows;
    - the imported data shape;
    - an Arabic reader and a real browser check;
    - the operator's sign-off for the release row.

## Output and run

- **Test:** `packages/db/test/postgres-org-notes-acceptance.test.ts`, with tokens `ORG_NOTES_ACCEPT_*`. It runs in the existing `test:db` group by its name.
- **Mutations:** `packages/db/test/org-notes-acceptance-mutations.mjs`.
  - **What counts as killed:** all of these must hold:
    - the child exits normally with status 1;
    - exactly one test fails, and it is the named one;
    - its TAP record is `failureType: 'testCodeFailure'` with an assertion error;
    - the record carries the mutant's pinned assertion text.
  - **Control:** the harness breaks the suite's own fixture (the empty-database check in `before`). It checks that the resulting `hookFailed` is not counted.
  - **Baseline:** the baseline and restored runs must report `# pass 3`.
  - **The mutants:**
    - list the oldest note first;
    - break a tie by the older id;
    - list every company's notes;
    - open another note on a note's page;
    - store every note as an internal note;
    - let a company's owner read notes;
    - let the operator's own notes be read;
    - read a deleted company's notes;
    - preview a note without reading the company first;
    - accept a cross-site note;
    - accept any query string;
    - answer signed-out callers as not found;
    - wire the notes without a safe-write key.
- **Commands,** with a disposable local PostgreSQL 17:
  - `npm run build`;
  - `DATABASE_URL=… node --test --test-concurrency=1 dist/packages/db/test/postgres-org-notes-acceptance.test.js`: 3/3, and each test passes alone;
  - `DATABASE_URL=… node packages/db/test/org-notes-acceptance-mutations.mjs`: 13/13 killed, control not counted;
  - 0 leftover `org_notes_acceptance_%` databases.
- **Scope:** no product source, routes, wiring, packages or matrix row changed. No production data, credentials or hosts are used.

# Staging walk: one harness for every lane's `verified` gates

Owner: the importer, release matrix and rehearsal lane. Runs go through a Hermes card on the staging host; there is no workflow and no secret.

## What it does

`tools/release-matrix/walk/` drives real Chromium against the staging origin only (`https://staging.studenthub.co`). It runs **on the staging host, through a Hermes card**, the way the legacy-twin walker does (`tools/legacy-import/src/twin/staging.ts`, `stagingApp`). There are no Universe accounts, no passwords and no repository secrets. Khalid does not want test logins (4 Oct), so this harness never creates or uses a real sign-in.

- **Personas are synthetic principals** the run creates on the staging database, each marked `sw<run id>` in its name and email (`sw<run>-<persona>@walk.invalid`). The harness seeds the run's grants and store access, and revokes all of them when the run ends. There is no admin persona: migration 0002 allows one admin grant on the root (one_root_admin_grant), and staging's belongs to a real person.
- **Sign-in** writes one short-lived session row per persona and page set, sets the `__Host-studenthub_session` cookie, and deletes the row when the pages are done, exactly as `stagingApp` does. The `stagingOnly` route guard aborts any request or redirect hop that leaves the staging origin.
- **Evidence** is a receipt (`walk-result.json`) holding `{screen, case, status, ms}` and the ids of rows the run created, and nothing else. Hermes posts it, and the receipt comment closes each `verified` gate (`PR #N comment <id>`). Only the screens on its `walk verified=` line count: a screen walked with refusal evidence only (A-27, A-28 and A-29 today: staff, a candidate and a signed-out visitor get the not-found page) is listed on `walk refusalOnly=` and closes no gate until its admin journeys are proved on an authorized, synthetic, isolated database.
- **U-02 (sign-in itself)** can't be proven with a session row. It gets its own small proof: the `/login/universe` start redirect, the callback refusal for a forged state, and one real sign-in seen as a new session row on staging, with counts only.

## Rules for every journey (all lanes)

- Synthetic data only. Every name a run creates carries the run tag `sw<run id>`, so the run touches only its own rows. A journey never opens, counts or asserts on a row it did not create. Lists are asserted by finding the run's own tagged row, never by totals.
- Staging may hold imported legacy data during rehearsals. The harness never screenshots, saves HTML, traces, HAR, cookies or tokens, so nothing on a page leaves the runner. Failures report the case name and a fixed code only, never page text.
- No email, SMS, push or webhook is triggered on purpose. A journey that needs a send uses the dry-run or preview path, or is listed as `needs-send` and skipped.
- Each journey passes alone and cleans up what it can through the normal UI (withdraw, cancel, archive). What it can't clean up stays tagged.
- One file per lane: `lanes/<lane>.mjs`, following CONTRACT.md.

## Personas (no secrets)

| Persona | What the run creates |
|---|---|
| candidate | a synthetic principal with a candidate grant (self) on the root, as every candidate page requires |
| newcomer | a synthetic principal with no grant at all (signed in, nothing to see) |
| owner | a synthetic principal with an org-owner grant on the run's tagged company; the harness inserts the company and the grant directly |
| manager | a synthetic principal with store manager access to the run's store; the harness inserts the store and the access directly |
| staff | a synthetic principal with an operator staff grant made by the harness, revoked at the end |

The harness writes the people, the company, the store, the grants (through PostgresAuthzStore, so they are audited), the store access and the candidate's placement at the run's store directly. Unseed revokes the grants and access, deletes the session rows and ends the placement. Journeys make everything else through the app's own pages. The journey contract is in CONTRACT.md.

## Recruit and work screens (importer lane, 22 rows): PLANNED

Only C-06 and C-07 have journeys today (`lanes/recruit.mjs`), and neither makes the fixtures below. The table is the plan for the remaining rows, not what the walk covers yet.

| Screens | Persona | Data the walk makes first |
|---|---|---|
| A-08, A-09, A-10, A-11, A-30 | staff | tagged request for the run's company, job post, match, interview, evaluation |
| O-08, O-09, O-10 | owner | the same tagged request, seen from the company side |
| C-06, C-07, C-08, C-09 | candidate | the job, the candidate's application, the invitation, the interview |
| A-12, A-13, A-14 | staff | assignment of the candidate to the run's store; correction; staff's own /me/work |
| C-10, C-11, C-12, C-13 | candidate | the assignment; one manual session; history; one appeal |
| M-03, M-04 | manager | approve the run's session; see the assignment change |
| O-11 | owner | the run's work log and decision |

Planned order: staff and owner set up, the candidate acts, then the manager and staff close. Each journey will also run alone, building its own setup with a fresh tag; that standalone setup is not built yet.

## Proof before staging

`local-proof.mjs [lane ...]` runs the same harness (`walk` plus `postgresSeed`) against the real gateway composition on a disposable `sw_proof_*` database at https://localhost. Only the origin and the throwaway certificate differ from a staging run. A lane hands over its file with a green local run.

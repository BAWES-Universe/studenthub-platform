# StudentHub

Open a job, follow one shift across teams and check the worker’s pay separately from the company’s invoice. This React workspace runs entirely in the browser. The records reset on reload.

[Watch the continuous handoff](docs/evidence/job-to-pay-and-invoice.mp4) · [Open the review guide](docs/review.md) · [Check the screen and gateway map](docs/coverage.md)

![StudentHub discovery, English desktop](docs/evidence/1440-en-light.jpg)

## Run from the repository root

Use Node 22.12+ on the 22 line, or Node 24. The workspace uses Vite 7. The existing root dev command starts a different fixture.

```sh
npm ci
npm run dev -w @studenthub/web -- --host 127.0.0.1 --port 4173 --strictPort
```

Open [the local app](http://127.0.0.1:4173/). No accounts, credentials, server environment, external fonts or database setup are needed. The command serves a production build to keep the page's strict content policy intact. Run it again after source edits.

- Start as Noor and choose **View opening**. The [public job link](http://127.0.0.1:4173/#/jobs/R-1042) in a fresh tab shows the modeled sign-in return.
- Use the separate flask in the lower corner to change synthetic accounts without resetting records. Entry, errors and exceptions includes a one-shot failed save, denied scopes, repeated application, document states and more.
- Choose **Recruitment**, scroll, focus a row and press ⌘K or Ctrl+K. Search for R-1015 and press Enter. Escape restores the original row. J and K move between rows. The question mark opens help.
- Choose **Administration** and try ORG ٥٣٤. Use the parent path to browse the other stores. Search results never select a new grant.
- Try **Sadu** to preview a scoped action, approve, run it and see its receipt. An employer can open the resulting draft manually. The assistant does not need Universe, a remote model or a key.
- For language and theme on a phone, open the avatar. The flask also provides quick review controls. Use **Reset all examples** to restart the story.

## Verify

```sh
npm run verify -w @studenthub/web
npx playwright install chromium
npm run e2e -w @studenthub/web
```

The browser runner serves the build on loopback port 4173. Stop any older preview on that port first. To use a local Chromium binary, set WEB_CHROME to the absolute executable path. To repeat the capture from a POSIX shell after building, run the following inside apps/web.

```sh
npx playwright test search --workers=1
SHU_PHOTOS=1 npx playwright test gallery
SHU_RECORD=1 npx playwright test handoff
```

The photo option rewrites the review JPEGs. Playwright writes the uncut WebM under test-results. The checked-in video is a full-duration H.264 transcode for playback. Additional pauses in the recording let readers follow the receipts.

## Implementation boundaries

- [Navigation](src/navigation.tsx) and [the shell](src/App.tsx) use TanStack Router hash paths and in-memory Query views. A role change replaces the projection. A URL can identify a resource but cannot grant access. A fresh tab starts a new synthetic session. Other roles' record links require their authorized context.
- [Fixture model](src/model.tsx) and [adapter](src/adapter.tsx) hold the mutable rehearsal in memory. Projected fields, change guards and receipts demonstrate intended behavior. Anyone with the bundle can inspect the synthetic fixtures. Real authorization, field filtering, state transitions, audit receipts, deduplication and concurrency checks must happen on the server.
- [Shared controls](src/ui.tsx) use a local shadcn-style [Button](src/components/ui/button.tsx), Radix Slot, Tailwind 4, native form fields and modal dialogs. React 19 and TypeScript compile separately from the gateway NodeNext project. TSX and MTS keep browser modules out of its TypeScript glob. Vite types resolve to the workspace installation because another installed dependency uses a different Vite major.
- The brand lockup pairs the StudentHub wordmark with an original layered pass. [ShiftPass](src/ShiftPass.tsx) and the business marks are local vectors. Manrope and Noto Sans Arabic are bundled via Fontsource. No telemetry, persistence, service worker, outbound message, real upload, money movement or external request is part of the product flow.
- Use synthetic text and CSVs only. This is a design review workspace. It makes no changes to an existing session, database, gateway route, environment, deployment or migration.

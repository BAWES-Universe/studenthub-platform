# Staging walk journey contract (fixed 31 Dec 08:40Z; `newcomer` added 08:50Z)

A lane file is `tools/release-matrix/walk/lanes/<lane>.mjs` (plain JS, ESM). It exports `journeys`:

```js
export const journeys = [
  { screen: "U-03", case: "account shows the signed-in person", persona: "candidate",
    async run(page, ctx) { /* page: Playwright Page signed in as persona, 1280 wide */ } },
];
```

- `persona` is one of `candidate`, `newcomer`, `owner`, `manager`, `staff`. `candidate` holds a candidate grant (self) on root, which every candidate page requires. `newcomer` is signed in with no grant at all. There is **no `admin`**: migration 0002 allows only one admin grant on root (one_root_admin_grant), and staging's belongs to a real person. Use `staff`, which has a subtree staff grant on root. A screen that only an admin can open can't be walked this way, so list it in your README as `admin-only` and it will need another answer.
- `evidence` (optional) is `"functional"` (the default) or `"refusal"`. Mark a case `refusal` when it only shows that the screen is kept from people who must not reach it (a 404 for staff, a candidate or a signed-out visitor). A screen whose passing cases are all refusal evidence is reported as `refusalOnly` and is **not** verified: refusal checks prove the gate, not the screen. Any other value fails the case (`walk.harness.evidence`).
- `ctx.base` is the origin (`https://staging.studenthub.co`, or a loopback gateway for a local proof).
- `ctx.tag` is `sw<run>`.
- `ctx.personas.<persona>` is `{ id, name, email }`. Every persona exists for the whole run.
- `ctx.company` is `{ orgId, name }`. The harness makes it under root, and `owner` holds an org-owner grant on it.
- `ctx.store` is `{ storeId, name }`, a store of that company. `manager` has store manager access to it.
- `ctx.placement` is `{ personId, assignmentId }`: the candidate persona placed at `ctx.store` from yesterday (Kuwait), so it is in effect today. Unseed ends it yesterday, and the cleanup counts any placement of the run's people still in effect today.
- `ctx.operator` is `{ orgId }`, the operator root the run was seeded under. Staff hold their grant there; pick their workspace by this id, never by leaving out run-tagged ids.
- `ctx.record(kind, id)` takes the id of a row the journey created, and nothing else: not a field name, a document kind or a person id. If the page shows no id, record nothing.
- `ctx.record(kind, id)` records a row the journey created. `kind` is `[a-z][a-z0-9_.-]*` and `id` matches the id map contract.
- `ctx.pageAs(persona, width?)` gives another signed-in page, for a hand-off between personas or another viewport. Width is one of 320, 390, 768, 1024, 1280 or 1440. Every page's session row is deleted when the journey ends. The case deadline covers every sign-in; after it, `pageAs` is refused (`walk.harness.ended`).
- A failed check throws `new Error("walk.<lane>.<code>")`, with a fixed code and no page text. Any other throw is recorded as `walk.harness.error`. A journey that runs past 120 s is recorded as `walk.harness.timeout`.
- Each journey must pass alone, opens and asserts only on rows carrying `ctx.tag` or the seeded ids, and keeps nothing a page shows. Nothing sends email, SMS, push or webhooks.

Comms: please rename `ctx.baseUrl` to `ctx.base` and `ctx.page(persona, width)` to `ctx.pageAs(persona, width)`, and move your admin journeys to `staff`, or mark them admin-only. Access: your file already matches. Hand over the lane file only. Keep your local proof in your folder, because the harness core brings its own.

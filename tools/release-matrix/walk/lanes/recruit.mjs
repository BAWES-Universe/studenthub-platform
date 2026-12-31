// Staging walk journeys for the recruit screens (importer lane). Contract: CONTRACT.md in the walk folder.
// Lists may hold other people's rows on staging, so a journey checks structure and the run's own tagged
// rows only, and keeps nothing a page shows. A failed check throws `walk.recruit.<code>`.

const fail = (code) => { throw new Error(`walk.recruit.${code}`); };
const check = (ok, code) => { if (!ok) fail(code); };

/** Opens a path on the walk origin and requires a 200 that stayed on that path (no sign-in bounce). */
async function open(page, ctx, path, code) {
  const response = await page.goto(new URL(path, ctx.base).href, { waitUntil: "load", timeout: 30_000 });
  check(response?.status() === 200, `${code}.status${response?.status() ?? 0}`);
  const at = new URL(page.url());
  check(at.origin === new URL(ctx.base).origin && !at.pathname.startsWith("/login"), `${code}.signIn`);
}
/** The main heading, without the accent dot. */
const heading = async (page) => (await page.locator("main h1").first().innerText()).replace(/\.\s*$/, "").trim();

export const journeys = [
  {
    screen: "C-06", case: "the job board opens with its search", persona: "candidate",
    async run(page, ctx) {
      await open(page, ctx, "/recruit/jobs", "board");
      check(await heading(page) === "Jobs", "board.heading");
      check(await page.locator("main form[role=search] input[name=q]").count() === 1, "board.search");
    },
  },
  {
    screen: "C-07", case: "a new candidate's applications list says nothing yet", persona: "candidate",
    async run(page, ctx) {
      // The run's candidate has applied to nothing, so this checks their own state, not anyone else's.
      await open(page, ctx, "/recruit/jobs?applied=1", "applied");
      check(await heading(page) === "My applications", "applied.heading");
      check(await page.locator("main p", { hasText: "You have not applied to a job yet." }).count() === 1, "applied.empty");
    },
  },
];

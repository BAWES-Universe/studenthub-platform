/**
 * Staging walk, shell lane: U-01 (the context home, served at /workspace) and U-07 (the shared failure pages).
 *
 * Read-only: no journey creates anything. Each failure is a fixed code, never page text, and nothing a page shows is kept.
 * U-01 uses the run's own company through its owner, and the candidate as the person with no organization.
 */

// Shared by the shell and platform lanes; each lane file stands alone. A failed check carries a fixed code only.
const WIDTHS = [390, 1280];

function check(ok, code) {
  if (!ok) throw new Error(`walk.shell.${code}`);
}
const count = (page, selector) => page.locator(selector).count();
/** Opens a path and returns the document's status. */
async function visit(page, ctx, path) {
  const response = await page.goto(ctx.base + path);
  return response?.status() ?? 0;
}
/** Runs `act` (a click or a key press) and returns the status of the document it lands on. */
async function follow(page, act) {
  const [response] = await Promise.all([page.waitForNavigation(), act()]);
  return response?.status() ?? 0;
}
function where(page) {
  const url = new URL(page.url());
  return url.pathname + url.search;
}
/** The page has one main heading and it reads `text`. */
async function heading(page, text, code) {
  const all = await page.locator("h1").allInnerTexts();
  check(all.length === 1 && all[0].trim() === text, code);
}
/** The page fits the screen's width and its heading keeps a margin. */
async function layout(page, code) {
  check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `${code}_too_wide`);
  check(await page.locator("h1").first().evaluate((h) => h.getBoundingClientRect().left >= 16), `${code}_no_margin`);
}
/** A signed-out page: a persona's page with its cookies cleared, so the harness's origin guard still applies. */
async function signedOut(ctx, width = 1280) {
  const page = await ctx.pageAs("candidate", width);
  await page.context().clearCookies();
  return page;
}

const HOME = "/workspace";
const TITLES = {
  "not-found": "We can’t find that page.", server: "StudentHub isn’t responding right now.",
  "app-error": "Something went wrong on this page.", offline: "You seem to be offline.",
};
const TITLE = "Organization owner workspace.";
const START = "Start again from StudentHub";
const mainText = (page) => page.locator("main").innerText();

/** The shared not-found page, with nothing about the account and nothing to submit. */
async function notFound(page, status, code) {
  check(status === 404, `${code}_status`);
  await heading(page, TITLES["not-found"], `${code}_page`);
  check(await count(page, "form") === 0, `${code}_form`);
}

export const journeys = [
  {
    screen: "U-01", case: "no-workspace-yet", persona: "candidate",
    // The candidate never gets a grant, so this is the home of a person with no organization.
    async run(page, ctx) {
      for (const width of WIDTHS) {
        const view = await ctx.pageAs("candidate", width);
        check(await visit(view, ctx, HOME) === 200, "home_status");
        await heading(view, "Your workspaces.", "home_heading");
        check(await count(view, ".context-option") === 0, "home_lists_a_workspace");
        check(await view.getByRole("heading", { level: 2, name: "No workspaces assigned" }).isVisible(), "home_empty_state");
        await layout(view, "home");
      }
      check(await visit(page, ctx, HOME) === 200, "home_status");
      check(await follow(page, () => page.getByRole("link", { name: "Open my profile" }).click()) === 200, "profile_status");
      check(where(page) === "/profile", "profile_place");
    },
  },
  {
    screen: "U-01", case: "choose-a-workspace", persona: "owner",
    async run(page, ctx) {
      check(await visit(page, ctx, HOME) === 200, "home_status");
      await heading(page, "Your workspaces.", "home_heading");
      const own = page.locator(".context-option", { hasText: ctx.company.name });
      check(await own.count() === 1, "own_company_missing");
      check(await follow(page, () => own.click()) === 200, "workspace_status");
      const chosen = where(page);
      check(chosen === `${HOME}?${new URLSearchParams({ org_id: ctx.company.orgId, role: "org-owner" })}`, "workspace_place");
      await heading(page, TITLE, "workspace_heading");
      check(await count(page, '.context-option[aria-current="page"]') === 1, "workspace_not_marked");
      // The choice lives in the address: a reload keeps it, Back leaves it and Forward returns to it.
      check((await page.reload()).status() === 200 && where(page) === chosen, "reload_lost_the_choice");
      await heading(page, TITLE, "reload_heading");
      await page.goBack(); check(where(page) === HOME, "back_place"); await heading(page, "Your workspaces.", "back_heading");
      await page.goForward(); check(where(page) === chosen, "forward_place"); await heading(page, TITLE, "forward_heading");
      for (const width of WIDTHS) {
        const view = await ctx.pageAs("owner", width);
        check(await visit(view, ctx, chosen) === 200, "workspace_status");
        await layout(view, "workspace");
      }
      // Someone else opening the same address is refused without being told what is there, and can choose again.
      const other = await ctx.pageAs("candidate");
      check(await visit(other, ctx, chosen) === 403, "other_person_status");
      await heading(other, "This workspace isn’t available.", "other_person_heading");
      check(await follow(other, () => other.getByRole("link", { name: "Choose a workspace" }).click()) === 200 && where(other) === HOME, "other_person_way_back");
    },
  },
  {
    screen: "U-01", case: "refused-addresses", persona: "candidate",
    async run(page, ctx) {
      // Half a choice is refused, never filled in.
      check(await visit(page, ctx, `${HOME}?role=org-owner`) === 400, "half_choice_status");
      await heading(page, "This workspace isn’t available.", "half_choice_heading");
      const out = await signedOut(ctx);
      check(await visit(out, ctx, HOME) === 401, "signed_out_status");
      check(await count(out, ".context-option") === 0 && await count(out, ".sign-out") === 0, "signed_out_shows_an_account");
    },
  },
  {
    screen: "U-07", case: "each-failure-page", persona: "candidate",
    async run(_page, ctx) {
      for (const [kind, title] of Object.entries(TITLES)) {
        const seen = [];
        for (const [persona, width] of [["candidate", 390], ["candidate", 1280], [null, 1280]]) {
          const view = persona ? await ctx.pageAs(persona, width) : await signedOut(ctx, width);
          check(await visit(view, ctx, `/error/${kind}`) === (kind === "not-found" ? 404 : 200), `${kind}_status`);
          await heading(view, title, `${kind}_heading`);
          check(await count(view, "form") === 0, `${kind}_form`);
          await layout(view, kind);
          seen.push(await mainText(view));
        }
        check(seen[1] === seen[2], `${kind}_differs_when_signed_in`);
      }
    },
  },
  {
    screen: "U-07", case: "unknown-and-refused-pages", persona: "candidate",
    async run(page, ctx) {
      const unknown = `/no-such-page-${ctx.tag}`;
      await notFound(page, await visit(page, ctx, unknown), "unknown");
      const shared = await mainText(page);
      check(!shared.includes(ctx.tag), "unknown_echoes_the_address");
      await notFound(page, await visit(page, ctx, `/error/${ctx.tag}`), "unknown_kind");
      // A page this person may not open looks the same as one that does not exist.
      await notFound(page, await visit(page, ctx, "/platform/operations"), "refused");
      check(await mainText(page) === shared, "refused_differs_from_unknown");
    },
  },
  {
    screen: "U-07", case: "start-again", persona: "candidate",
    async run(page, ctx) {
      check(await visit(page, ctx, "/error/server") === 200, "server_status");
      let reached = false;
      for (let i = 0; i < 10 && !reached; i += 1) {
        await page.keyboard.press("Tab");
        reached = await page.evaluate((text) => document.activeElement?.textContent?.includes(text) ?? false, START);
      }
      check(reached, "start_link_not_reached_by_keyboard");
      check(await follow(page, () => page.keyboard.press("Enter")) === 200 && where(page) === "/", "start_place");
      check(await visit(page, ctx, "/profile") === 200, "no_longer_signed_in");
    },
  },
];

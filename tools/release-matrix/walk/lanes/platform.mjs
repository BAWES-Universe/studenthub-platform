/**
 * Staging walk, platform lane: A-27 (integrations), A-28 (operations) and A-29 (events).
 *
 * These pages open only for an admin on root, and migration 0002 allows one such grant, which on staging is a real
 * person's. So `journeys` holds what the run's own people can prove there: everyone else gets the not-found page.
 * `adminOnly` holds the journeys through the pages themselves. They need a database whose one root admin is made up,
 * and the harness must not run them against staging's own.
 *
 * Read-only: nothing is created. Operations shows counts for the whole platform, which can come from imported data, so
 * these journeys check the page's parts and links and never read out a count, a time or an outcome.
 */

// Shared by the shell and platform lanes; each lane file stands alone. A failed check carries a fixed code only.
const WIDTHS = [390, 1280];

function check(ok, code) {
  if (!ok) throw new Error(`walk.platform.${code}`);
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

const INTEGRATIONS = "/platform/integrations", OPERATIONS = "/platform/operations", EVENTS = "/platform/events";
const link = (page, name) => page.locator("main").getByRole("link", { name, exact: true }).first();
const rows = (page, caption) => page.locator("table", { has: page.locator("caption", { hasText: caption }) }).locator("tbody tr");

/** The page at both widths; nothing on it can be submitted. */
async function readOnly(ctx, route, title, code) {
  for (const width of WIDTHS) {
    const view = await ctx.pageAs("admin", width);
    check(await visit(view, ctx, route) === 200, `${code}_status`);
    await heading(view, title, `${code}_heading`);
    check(await count(view, "main form, main input, main button, main select, main textarea") === 0, `${code}_not_read_only`);
    await layout(view, code);
  }
}
/** Operator staff, a candidate and a signed-out visitor all get the not-found page. */
async function refused(ctx, routes) {
  for (const [persona, code] of [["staff", "staff"], ["candidate", "candidate"], [null, "signed_out"]]) {
    const view = persona ? await ctx.pageAs(persona) : await signedOut(ctx);
    for (const route of routes) {
      check(await visit(view, ctx, route) === 404, `${code}_not_refused`);
      await heading(view, "We can’t find that page.", `${code}_refusal_page`);
    }
  }
}

/** A platform page's menu: opens another platform page, or the workspace home. */
const menu = (page, name) => page.getByRole("navigation", { name: "Platform" }).getByRole("link", { name, exact: true });

// Refusal evidence only: these show that operator staff, a candidate and a signed-out visitor are kept out. They never
// verify A-27, A-28 or A-29; the admin journeys below (`adminOnly`) do, once they are proved on an authorized,
// synthetic, isolated database. The walk has no admin persona and never uses staging's real admin.
export const journeys = [
  { screen: "A-27", case: "refused-to-others", persona: "staff", evidence: "refusal", run: (_page, ctx) => refused(ctx, [INTEGRATIONS, `${INTEGRATIONS}/INT-17`]) },
  { screen: "A-28", case: "refused-to-others", persona: "staff", evidence: "refusal", run: (_page, ctx) => refused(ctx, [OPERATIONS, `${OPERATIONS}/jobs/heartbeat`]) },
  { screen: "A-29", case: "refused-to-others", persona: "staff", evidence: "refusal", run: (_page, ctx) => refused(ctx, [EVENTS, `${EVENTS}?preview=Candidate%20Profile%20Created`]) },
];

export const adminOnly = [
  {
    screen: "A-28", case: "reached-from-the-workspace", persona: "admin",
    async run(page, ctx) {
      check(await visit(page, ctx, "/workspace") === 200, "home_status");
      const own = page.locator(".context-option", { hasText: "StudentHub" }).filter({ hasText: "Administrator" }).first();
      check(await follow(page, () => own.click()) === 200, "workspace_status");
      check(await follow(page, () => page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: "Platform", exact: true }).click()) === 200, "platform_status");
      check(where(page) === OPERATIONS, "platform_place");
      for (const [name, place] of [["Integrations", INTEGRATIONS], ["Events", EVENTS], ["Operations", OPERATIONS]]) {
        check(await follow(page, () => menu(page, name).click()) === 200 && where(page) === place, "menu_place");
        check(await menu(page, name).getAttribute("aria-current") === "page", "menu_not_marked");
      }
      check(await follow(page, () => menu(page, "Workspaces").click()) === 200 && where(page) === "/workspace", "way_back_to_workspaces");
    },
  },
  {
    screen: "A-27", case: "register-and-entry", persona: "admin",
    async run(page, ctx) {
      await readOnly(ctx, INTEGRATIONS, "Integrations", "integrations");
      check(await visit(page, ctx, INTEGRATIONS) === 200, "integrations_status");
      check(await rows(page, "Integration register").count() > 0, "register_empty");
      check(await follow(page, () => link(page, "View Mixpanel").click()) === 200 && where(page) === `${INTEGRATIONS}/INT-17`, "entry_place");
      await heading(page, "Mixpanel", "entry_heading");
      check(await follow(page, () => link(page, "Back to integrations").click()) === 200 && where(page) === INTEGRATIONS, "entry_way_back");
      check(await follow(page, () => link(page, "Operations").click()) === 200 && where(page) === OPERATIONS, "to_operations");
      check(await visit(page, ctx, `${INTEGRATIONS}/INT-${ctx.tag}`) === 404, "unknown_entry_status");
    },
  },
  {
    screen: "A-28", case: "jobs-and-email", persona: "admin",
    async run(page, ctx) {
      await readOnly(ctx, OPERATIONS, "Operations", "operations");
      check(await visit(page, ctx, OPERATIONS) === 200, "operations_status");
      check(await count(page, 'main [role="status"]') === 1, "overall_state_missing");
      const jobs = ["Worker heartbeat", "Late job check", "Email delivery"];
      check(await rows(page, "Each job's last run").count() === jobs.length, "job_rows");
      check(await rows(page, "Delivery attempts in the last 24 hours").count() === 1, "email_row");
      for (const job of jobs) {
        const row = rows(page, "Each job's last run").filter({ has: page.locator("th", { hasText: job }) });
        check(await row.count() === 1, "job_missing");
        check(await follow(page, () => row.getByRole("link", { name: "View job" }).click()) === 200, "job_status");
        check(where(page).startsWith(`${OPERATIONS}/jobs/`), "job_place");
        await heading(page, job, "job_heading");
        check(await follow(page, () => link(page, "Back to operations").click()) === 200 && where(page) === OPERATIONS, "job_way_back");
      }
      for (const [name, place] of [["Job details", "/admin/jobs"], ["Email messages", "/admin/outbox"]]) {
        check(await follow(page, () => link(page, name).click()) === 200 && where(page) === place, `to_${name === "Job details" ? "job_details" : "email_messages"}`);
        await page.goBack(); check(where(page) === OPERATIONS, "back_to_operations");
      }
      check(await follow(page, () => link(page, "Integrations").click()) === 200 && where(page) === INTEGRATIONS, "to_integrations");
    },
  },
  {
    screen: "A-29", case: "policy-and-preview", persona: "admin",
    async run(page, ctx) {
      await readOnly(ctx, EVENTS, "Events", "events");
      check(await visit(page, ctx, EVENTS) === 200, "events_status");
      check(await count(page, 'main [role="status"]') === 1, "analytics_state_missing");
      check(await rows(page, "Analytics services").count() === 1, "one_service");
      check(await follow(page, () => link(page, "Candidate Profile Created").click()) === 200, "preview_status");
      check(await page.getByRole("heading", { level: 2, name: "Preview: Candidate Profile Created" }).isVisible(), "preview_heading");
      // The preview is made up by the page itself, so its fields can be compared: identifiers only, and nothing sent.
      const fields = await rows(page, "What the event would carry").locator("th").allInnerTexts();
      check(fields.join() === "event,occurredAt,subjectId", "preview_fields");
      const outcome = await rows(page, "What each service did with it").locator("td").allInnerTexts();
      check(outcome.length === 1 && outcome[0].startsWith("Not sent"), "preview_was_sent");
      check(await follow(page, () => link(page, "Back to events").click()) === 200 && where(page) === EVENTS, "preview_way_back");
      check(await follow(page, () => link(page, "Integrations").click()) === 200 && where(page) === INTEGRATIONS, "to_integrations");
      check(await visit(page, ctx, `${EVENTS}?preview=${ctx.tag}`) === 404, "unknown_event_status");
    },
  },
];

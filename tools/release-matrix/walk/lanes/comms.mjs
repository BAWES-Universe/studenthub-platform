/**
 * Staging walk journeys for the comms and reports lane (harness: /mnt/project-files/importer/staging-walk/DESIGN.md,
 * CONTRACT.md there; tools/release-matrix/walk/lanes/comms.mjs). Screens walked: U-04 /notifications,
 * A-22 /communications/campaigns, A-24 /reports/operations, A-25 /workspace/statistics, A-26 /workspace/lists.
 * Not walkable with the harness's personas (admin-only, see the lane README): A-23 /communications/webhooks
 * (operator admins only) and A-31 /reports/revenue (operator admins and operator finance only).
 *
 * Rules kept here, as the harness asks:
 * - Read-only except two things this file makes and records: one campaign named with the run tag (retired again at
 *   the end of its journey), and one catalogue export (an audited export row; the CSV is fetched for its status and
 *   type only and never kept).
 * - Nothing sends: no staff message, no webhook endpoint, no test delivery, no spike email switch.
 * - No assertion reads a row the run did not make: the aggregate pages are checked for their structure and layout
 *   only, never for counts or names.
 * - A failure throws a fixed code (`walk.comms.<screen>.<what>`), never page text.
 *
 * Every journey passes alone. The 1280 px cases use the page the harness gives; the 390 px cases open their own
 * with `ctx.pageAs(persona, 390)`.
 */

/** A fixed-code failure: the harness reports the case and this code only. */
const fail = (code) => { throw new Error(code); };
const check = (ok, code) => { if (!ok) fail(code); };

/**
 * The shared layout checks, on the page as it stands: the heading, no sideways overflow, the page margin on both
 * sides, and no word in a table or field list broken across lines (a break right after a hyphen is a normal break).
 */
async function layout(page, code, heading) {
  const h1 = page.getByRole("heading", { level: 1, name: heading, exact: true });
  await h1.waitFor({ timeout: 15000 }).catch(() => fail(`${code}.heading`));
  check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `${code}.overflow`);
  const margins = await h1.evaluate((h) => { const r = h.getBoundingClientRect(); return [r.left, innerWidth - r.right]; });
  check(margins[0] >= 16, `${code}.margin`);
  const broken = await page.evaluate(() => [...document.querySelectorAll("main th, main td, main dt, main dd, main caption")].some((cell) => {
    const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      for (const match of node.data.matchAll(/[^\s-]+-?/g)) {
        const range = document.createRange(); range.setStart(node, match.index); range.setEnd(node, match.index + match[0].length);
        if (new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size > 1) return true;
      }
    }
    return false;
  }));
  check(!broken, `${code}.brokenWord`);
}

/** Opens `path` on `given` (the harness's 1280 px page) or, at another width, on a new page for `persona`; checks 200. */
async function open(ctx, given, persona, width, path, code) {
  const page = width === 1280 && given ? given : await ctx.pageAs(persona, width);
  const response = await page.goto(new URL(path, ctx.base).href);
  check(response && response.status() === 200, `${code}.status`);
  return page;
}

const follow = async (page, trigger) => { const [response] = await Promise.all([page.waitForNavigation(), trigger()]); return response?.status(); };

/** One layout journey per width for a page. */
const layouts = (screen, label, persona, path, heading) => [390, 1280].map((width) => ({
  screen, case: `${label}-layout-${width}`, persona,
  async run(page, ctx) { await layout(await open(ctx, page, persona, width, path, `walk.comms.${screen}`), `walk.comms.${screen}`, heading); },
}));

const CAMPAIGNS = "/communications/campaigns";

export const journeys = [
  // U-04: the person's own feed. The run makes no feed item (every way to make one sends), so the page is checked for
  // its structure: the heading, the mark-all form and the list, at both widths.
  ...layouts("U-04", "notifications", "candidate", "/notifications", "Notifications."),
  { screen: "U-04", case: "notifications-structure", persona: "candidate", async run(given, ctx) {
    const page = await open(ctx, given, "candidate", 390, "/notifications", "walk.comms.U-04");
    check(await page.locator('main form[action="/notifications/read-all"] button[type="submit"]').count() === 1, "walk.comms.U-04.markAll");
    check(await page.locator("main ol").count() === 1, "walk.comms.U-04.list");
  } },

  // A-22: staff make one campaign named with the run tag, find it in the list, and retire it again.
  ...layouts("A-22", "campaigns", "staff", CAMPAIGNS, "Marketing campaigns"),
  { screen: "A-22", case: "campaign-create-retire", persona: "staff", async run(given, ctx) {
    const page = await open(ctx, given, "staff", 1280, CAMPAIGNS, "walk.comms.A-22");
    const name = `${ctx.tag}-campaign`;
    const form = page.locator("h2", { hasText: "New campaign" }).locator("xpath=following-sibling::form[1]");
    await form.locator('input[name="utmSource"]').fill(ctx.tag);
    await form.locator('input[name="utmMedium"]').fill("walk");
    await form.locator('input[name="utmCampaign"]').fill(name);
    check(await follow(page, () => form.locator('button[type="submit"]').click()) === 200, "walk.comms.A-22.create");
    const row = page.locator("tr").filter({ has: page.locator("td", { hasText: name }) });
    check(await row.count() === 1, "walk.comms.A-22.listed");
    const id = await row.locator('input[name="id"]').first().getAttribute("value");
    check(Boolean(id), "walk.comms.A-22.id");
    ctx.record("campaign", id);
    // Cleanup through the normal UI: Retire, then the row is marked retired.
    await row.locator("summary").first().click();
    check(await follow(page, () => row.getByRole("button", { name: "Retire" }).click()) === 200, "walk.comms.A-22.retire");
    check(await page.locator("tr.retired").filter({ has: page.locator("td", { hasText: name }) }).count() === 1, "walk.comms.A-22.retired");
  } },

  // A-24 and A-25: aggregate pages, structure and layout only.
  ...layouts("A-24", "operations", "staff", "/reports/operations", "Operations"),
  ...layouts("A-25", "statistics", "staff", "/workspace/statistics", "Statistics"),
  ...layouts("A-25", "statistics-firings", "staff", "/workspace/statistics/firings", "Placements ended per company"),

  // A-26: the Lists page, then one countries export; the CSV link answers 200 as CSV and its bytes are discarded.
  ...layouts("A-26", "lists", "staff", "/workspace/lists", "Lists"),
  { screen: "A-26", case: "export-countries", persona: "staff", async run(given, ctx) {
    const page = await open(ctx, given, "staff", 390, "/workspace/lists", "walk.comms.A-26");
    check(await follow(page, () => page.getByRole("button", { name: "Export countries" }).click()) === 200, "walk.comms.A-26.export");
    await layout(page, "walk.comms.A-26.ready", "Export ready.");
    check(/^\d+ countries exported\.$/.test((await page.locator("main p").first().innerText()).trim()), "walk.comms.A-26.summary");
    const href = await page.getByRole("link", { name: "Download CSV" }).getAttribute("href");
    const match = /^\/exports\/([0-9a-f-]{36})$/.exec(href ?? "");
    check(Boolean(match), "walk.comms.A-26.link");
    ctx.record("export", match[1]);
    const file = await page.request.get(new URL(href, ctx.base).href);
    check(file.status() === 200 && /^text\/csv/.test(file.headers()["content-type"] ?? ""), "walk.comms.A-26.download");
    await file.dispose();
  } },
];

// Staging walk journeys for the organization screens (contract: the importer's staging-walk CONTRACT.md).
// Only the run's own tagged rows and the seeded ids are opened or asserted on; nothing a page shows is kept.
// A failed check throws `walk.organizations.<code>`. Nothing here sends an email, SMS, push or webhook:
// team invitations are not created, and no reference-data entry or company status is confirmed.

const fail = (code) => { throw new Error(`walk.organizations.${code}`); };
const check = (ok, code) => { if (!ok) fail(code); };
async function open(page, ctx, path, code) {
  const response = await page.goto(new URL(path, ctx.base).href, { waitUntil: "load", timeout: 30_000 });
  check(response?.status() === 200, `${code}.status`);
  const at = new URL(page.url());
  check(at.origin === new URL(ctx.base).origin && !at.pathname.startsWith("/login"), `${code}.signIn`);
}
const heading = (page) => page.locator("main h1").first().innerText();
const text = (page) => page.locator("main").first().innerText();
const submit = (page, form) => Promise.all([page.waitForLoadState("load"), form.locator('button[type="submit"]').first().click()]);
const org = (ctx, rest = "") => `/organization/${encodeURIComponent(ctx.company.orgId)}${rest}`;
/** Staff work in their root staff workspace, chosen the way a person chooses it. */
async function staffWorkspace(page, ctx) {
  await open(page, ctx, "/workspace", "workspace");
  // The StudentHub staff workspace: the seeded operator root itself, never a company under it (real or the run's).
  const choices = page.locator('main a[href*="role=staff"]');
  let choice;
  for (let i = 0; ctx.operator && i < await choices.count(); i++) {
    const href = await choices.nth(i).getAttribute("href");
    if (href && new URLSearchParams(href.split("?")[1] ?? "").get("org_id") === ctx.operator.orgId) { choice = choices.nth(i); break; }
  }
  check(choice !== undefined, "workspace.staff");
  await Promise.all([page.waitForLoadState("load"), choice.click()]);
  return new URL(page.url()).searchParams;
}

export const journeys = [
  {
    screen: "O-01", case: "a person registers a tagged company and sees it waiting; staff reject it again", persona: "candidate",
    async run(page, ctx) {
      const name = `${ctx.tag} Registration`;
      await open(page, ctx, "/companies/register", "register");
      check((await heading(page)).startsWith("Register a company"), "register.heading");
      const form = page.locator('form[action="/companies/register"]');
      check(await form.count() === 1, "register.form");
      await form.locator('input[name="companyName"]').fill(name);
      await form.locator('input[name="contactName"]').fill(`${ctx.tag} contact`);
      await form.locator('input[name="phoneNumber"]').fill("+96550000000");
      await form.locator('input[name="companyEmail"]').fill(`${ctx.tag}-company@walk.invalid`);
      await submit(page, form);
      check((await text(page)).includes("Your registration is waiting for StudentHub to review it."), "register.waiting");
      check(await page.locator("table tbody tr", { hasText: name }).count() === 1, "register.listed");
      // Clean up through the review queue: staff reject the run's registration with a reason.
      const staff = await ctx.pageAs("staff");
      await open(staff, ctx, "/admin/access/registrations", "queue");
      const card = staff.locator("article", { hasText: name });
      check(await card.count() === 1, "queue.listed");
      const id = await card.locator('input[name="registrationId"]').getAttribute("value");
      await card.locator('textarea[name="reason"]').fill(`${ctx.tag} staging walk`);
      await Promise.all([staff.waitForLoadState("load"), card.locator('button[value="reject"]').click()]);
      ctx.record("company_registration", id ?? "unknown");
      await page.reload({ waitUntil: "load" });
      check(await page.locator("table tbody tr", { hasText: name }).filter({ hasText: `${ctx.tag} staging walk` }).count() === 1, "register.rejected");
    },
  },
  {
    screen: "O-02", case: "the owner opens the run's company overview", persona: "owner",
    async run(page, ctx) {
      await open(page, ctx, org(ctx), "overview");
      check((await heading(page)).startsWith(ctx.company.name), "overview.heading");
      for (const rest of ["/edit", "/stores"]) check(await page.locator(`main a[href="${org(ctx, rest)}"]`).count() >= 1, `overview.link${rest.replace("/", ".")}`);
    },
  },
  {
    screen: "O-03", case: "the owner changes the company description through preview and confirm", persona: "owner",
    async run(page, ctx) {
      const value = `${ctx.tag} description`;
      await open(page, ctx, org(ctx, "/edit"), "edit");
      check((await heading(page)).startsWith("Edit company details"), "edit.heading");
      const form = page.locator(`form[action="${org(ctx, "/edit/preview")}"]`, { has: page.locator('input[name="field"][value="description_en"]') });
      check(await form.count() === 1, "edit.form");
      await form.locator('[name="value"]').fill(value);
      await submit(page, form);
      check((await heading(page)).startsWith("Review company change"), "edit.review");
      check((await text(page)).includes(value), "edit.reviewValue");
      const confirm = page.locator("main form").filter({ has: page.locator('button[type="submit"]') }).first();
      await submit(page, confirm);
      await open(page, ctx, org(ctx), "edited");
      check((await text(page)).includes(value), "edit.shown");
      ctx.record("organization_profile", ctx.company.orgId);
    },
  },
  {
    screen: "O-04", case: "the owner's team page lists the owner and the store manager", persona: "owner",
    async run(page, ctx) {
      const team = `/workspace/companies/${encodeURIComponent(ctx.company.orgId)}/team`;
      await open(page, ctx, team, "team");
      check((await heading(page)).startsWith(ctx.company.name), "team.heading");
      check(await page.locator(`a[href="${team}/members/${encodeURIComponent(ctx.personas.owner.id)}"]`).count() >= 1, "team.owner");
      check(await page.locator(`a[href="${team}/stores/${ctx.store.storeId}/managers/${encodeURIComponent(ctx.personas.manager.id)}/remove"]`).count() === 1, "team.manager");
      check(await page.locator(`form[action="${team}/invite"]`).count() >= 1, "team.invite");
    },
  },
  {
    screen: "O-05", case: "the owner lists the company's stores and opens the run's store", persona: "owner",
    async run(page, ctx) {
      await open(page, ctx, org(ctx, "/stores"), "stores");
      check((await heading(page)).startsWith("Stores"), "stores.heading");
      check(await page.locator("table tbody tr", { hasText: ctx.store.name }).count() === 1, "stores.listed");
      await open(page, ctx, org(ctx, `/stores/${ctx.store.storeId}`), "store");
      check((await heading(page)).startsWith(ctx.store.name), "store.heading");
    },
  },
  {
    screen: "O-06", case: "staff add a tagged note to the run's company and open it", persona: "staff",
    async run(page, ctx) {
      const value = `${ctx.tag} note`;
      await open(page, ctx, org(ctx, "/notes"), "notes");
      check((await heading(page)).startsWith("Notes"), "notes.heading");
      const form = page.locator(`form[action="${org(ctx, "/notes/preview")}"]`);
      check(await form.count() === 1, "notes.form");
      const field = form.locator('[name="field"]');
      if (await field.evaluate((el) => el.tagName) === "SELECT") await field.selectOption({ index: 0 });
      await form.locator('[name="value"]').fill(value);
      await submit(page, form);
      check((await heading(page)).startsWith("Preview note"), "notes.preview");
      const confirm = page.locator("main form").filter({ has: page.locator('button[type="submit"]') }).first();
      await submit(page, confirm);
      await open(page, ctx, org(ctx, "/notes"), "notesAfter");
      // The run-tagged note, exactly once, links to its own detail page: open it and record its id.
      const item = page.locator("main ol > li", { hasText: value });
      check(await item.count() === 1, "notes.listed");
      const link = item.locator(`a[href^="${org(ctx, "/notes/")}"]`);
      check(await link.count() === 1, "notes.detailLink");
      const href = await link.getAttribute("href");
      const id = href?.slice(org(ctx, "/notes/").length);
      check(typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(decodeURIComponent(id)), "notes.detailId");
      await open(page, ctx, href, "note");
      check((await text(page)).includes(value), "note.shown");
      ctx.record("organization_note", decodeURIComponent(id));
    },
  },
  {
    screen: "A-05", case: "staff find the run's company in the company list", persona: "staff",
    async run(page, ctx) {
      const context = await staffWorkspace(page, ctx);
      await open(page, ctx, `/workspace/companies?org_id=${encodeURIComponent(context.get("org_id"))}&role=staff&q=${encodeURIComponent(ctx.tag)}`, "companies");
      check(await page.locator("main a", { hasText: ctx.company.name }).count() >= 1, "companies.listed");
    },
  },
  {
    screen: "A-06", case: "staff open the run's company admin page and preview a change without confirming", persona: "staff",
    async run(page, ctx) {
      const admin = `/workspace/companies/${encodeURIComponent(ctx.company.orgId)}/admin`;
      await open(page, ctx, admin, "admin");
      check((await heading(page)).startsWith("Company admin"), "admin.heading");
      check(await page.locator("#status-history-title").count() === 1, "admin.history");
      const form = page.locator(`form[action="${admin}/preview"]`, { has: page.locator('input[name="field"][value="approved_to_hire"]') });
      check(await form.count() === 1, "admin.form");
      const value = form.locator('[name="value"]');
      if (await value.evaluate((el) => el.tagName) === "SELECT") await value.selectOption({ index: 0 });
      const [preview] = await Promise.all([
        page.waitForResponse((r) => new URL(r.url()).pathname === `${admin}/preview` && r.request().method() === "POST", { timeout: 30_000 }),
        submit(page, form),
      ]);
      check(preview.status() === 200, "admin.previewStatus");
      // The review page only: nothing is confirmed, so the company is unchanged.
      // A failed preview ("The change wasn't saved", "Company admin unavailable") has another heading and no confirm form.
      check((await heading(page)) === "Review company change", "admin.review");
      check(await page.locator(`main form[action="${admin}/confirm"]`).count() === 1, "admin.reviewConfirm");
    },
  },
  {
    screen: "A-07", case: "staff open a reference-data list and review a tagged entry without adding it", persona: "staff",
    async run(page, ctx) {
      await open(page, ctx, "/reference-data/brand", "reference");
      check((await heading(page)).startsWith("Brands"), "reference.heading");
      const form = page.locator('form[action="/reference-data/brand/preview"]');
      check(await form.count() === 1, "reference.form");
      await form.locator('[name="name"]').fill(`${ctx.tag} Brand`);
      const code = form.locator('[name="code"]');
      if (await code.count()) await code.fill(ctx.tag.toUpperCase().slice(0, 10));
      await submit(page, form);
      // Reviewed, not confirmed: no entry is added to the shared list.
      check((await text(page)).includes(`${ctx.tag} Brand`), "reference.review");
    },
  },
];

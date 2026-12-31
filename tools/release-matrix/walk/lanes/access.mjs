// Staging walk journeys for the access lane's screens (design: the importer's staging-walk DESIGN.md).
//
// Each journey gets a Playwright page signed in as its persona and `ctx`:
//   ctx.base      the staging origin
//   ctx.tag       the run tag, `sw<run id>`
//   ctx.personas  { candidate, owner, manager, staff }, each { id, name, email } (synthetic, run-tagged)
//   ctx.company   the run's tagged company { orgId, name }; ctx.store its tagged store { storeId, name }
//   ctx.record(kind, id)  records a row the run created
//
// Rules (every lane): only the run's own tagged rows are opened or asserted on; nothing a page shows is
// kept or printed. A failed check throws `walk.access.<code>`, a fixed code with no page text. Nothing here
// sends an email, SMS, push or webhook. U-02 (sign-in itself) is not here: a session row can't prove it,
// so it has its own proof (DESIGN.md).

const fail = (code) => { throw new Error(`walk.access.${code}`); };
const check = (ok, code) => { if (!ok) fail(code); };

/** Opens a path on the staging origin and requires a 200 that stayed on that path (no sign-in bounce). */
async function open(page, ctx, path, code) {
  const response = await page.goto(new URL(path, ctx.base).href, { waitUntil: "load", timeout: 30_000 });
  check(response?.status() === 200, `${code}.status`);
  const at = new URL(page.url());
  check(at.origin === new URL(ctx.base).origin && !at.pathname.startsWith("/login"), `${code}.signIn`);
}
const heading = (page) => page.locator("h1").first().innerText();
const eyebrow = (page) => page.locator("main .eyebrow").first().innerText();
// The access pages say so when the gateway runs without its write key: a fixed code, so a run shows why.
async function writable(page, code) {
  check(!(await page.locator("main").first().innerText()).includes("Changes are unavailable right now."), `${code}.writesOff`);
}
const text = (page) => page.locator("main").first().innerText();
const person = (id) => `/admin/access/people/${encodeURIComponent(id)}`;

export const journeys = [
  {
    screen: "U-03", case: "account shows the signed-in person and their sign-ins", persona: "candidate",
    async run(page, ctx) {
      await open(page, ctx, "/account", "account");
      check((await heading(page)).startsWith("Account"), "account.heading");
      const main = await text(page);
      check(main.includes(ctx.personas.candidate.email), "account.who");
      check(main.includes("Where you are signed in") && main.includes("Sign out everywhere"), "account.sections");
      // The walk's own session is listed; signing out everywhere is not pressed (it would end the walk).
      check(await page.locator("table tbody tr").count() >= 1, "account.sessions");
    },
  },
  {
    screen: "U-08", case: "the context chooser offers the run's company to its owner", persona: "owner",
    async run(page, ctx) {
      await open(page, ctx, "/workspace", "chooser");
      const link = page.locator("a", { hasText: ctx.company.name });
      check(await link.count() >= 1, "chooser.company");
      await Promise.all([page.waitForLoadState("load"), link.first().click()]);
      const at = new URL(page.url());
      check(at.searchParams.get("org_id") === ctx.company.orgId && at.searchParams.get("role") === "org-owner", "chooser.selected");
      check((await text(page)).includes("This workspace is selected."), "chooser.opened");
    },
  },
  {
    screen: "M-01", case: "a store manager sees only the run's store and opens it", persona: "manager",
    async run(page, ctx) {
      await open(page, ctx, "/workspace/my-stores", "stores");
      check((await heading(page)).startsWith("My stores"), "stores.heading");
      const link = page.locator(`a[href="/workspace/stores/${encodeURIComponent(ctx.store.storeId)}"]`);
      check(await link.count() >= 1, "stores.listed");
      await open(page, ctx, `/workspace/stores/${encodeURIComponent(ctx.store.storeId)}`, "store");
      check((await heading(page)).startsWith(ctx.store.name), "store.heading");
      check((await eyebrow(page)).includes("STORE MANAGER"), "store.eyebrow");
    },
  },
  {
    screen: "A-15", case: "staff find the run's candidate by email", persona: "staff",
    async run(page, ctx) {
      await open(page, ctx, "/admin/access", "find");
      check((await heading(page)).startsWith("Access"), "find.heading");
      await page.locator('form[role="search"] input[type="search"], form[role="search"] input[type="email"], form[role="search"] input').first().fill(ctx.personas.candidate.email);
      await Promise.all([page.waitForLoadState("load"), page.locator('form[role="search"] button[type="submit"]').first().click()]);
      check(await page.locator(`a[href="${person(ctx.personas.candidate.id)}"]`).count() === 1, "find.result");
    },
  },
  {
    screen: "G-01", case: "the grant catalogue lists every role and opens one", persona: "staff",
    async run(page, ctx) {
      await open(page, ctx, "/admin/access/catalogue", "catalogue");
      check((await heading(page)).startsWith("Grant catalogue"), "catalogue.heading");
      const main = await text(page);
      check(main.includes("On StudentHub") && main.includes("On a company"), "catalogue.sections");
      check(await page.locator("table").count() >= 2, "catalogue.tables");
      const role = page.locator('a[href^="/admin/access/catalogue/"]').first();
      check(await role.count() === 1, "catalogue.roles");
      await Promise.all([page.waitForLoadState("load"), role.click()]);
      check((await text(page)).includes("Every scope of this role"), "catalogue.role");
    },
  },
  {
    screen: "G-02", case: "staff give the run's candidate a role on the run's company, then take it away", persona: "staff",
    async run(page, ctx) {
      const target = ctx.personas.candidate;
      const reason = `${ctx.tag} staging walk`;
      await open(page, ctx, `${person(target.id)}?org=${encodeURIComponent(ctx.company.name)}`, "give");
      check((await heading(page)).startsWith(target.name), "give.heading");
      await writable(page, "give");
      const offer = page.locator("form[action='/admin/access/preview']", { has: page.locator(`input[name="orgId"][value="${ctx.company.orgId}"]`) });
      check(await offer.count() === 1, "give.offer");
      await offer.locator('select[name="role"]').selectOption("recruiter");
      await offer.locator('select[name="scope"]').selectOption("self");
      await offer.locator('textarea[name="reason"]').fill(reason);
      await Promise.all([page.waitForLoadState("load"), offer.locator('button[type="submit"]').click()]);
      check((await heading(page)).startsWith("Review"), "give.review");
      check((await text(page)).includes("What changes for them"), "give.effect");
      await Promise.all([page.waitForLoadState("load"), page.locator("form[action='/admin/access/confirm'] button[type='submit']").click()]);
      check((await text(page)).includes("The role was given."), "give.done");
      ctx.record("grant", `${target.id}:${ctx.company.orgId}:recruiter`);
      // Take it away again, through the same review and confirm.
      const revoke = page.locator("form[action='/admin/access/preview']", { has: page.locator(`input[name="action"][value="revoke"]`) })
        .filter({ has: page.locator(`input[name="orgId"][value="${ctx.company.orgId}"]`) });
      check(await revoke.count() === 1, "revoke.offer");
      await revoke.locator('textarea[name="reason"]').fill(reason);
      await Promise.all([page.waitForLoadState("load"), revoke.locator('button[type="submit"]').click()]);
      check((await heading(page)).startsWith("Review"), "revoke.review");
      await Promise.all([page.waitForLoadState("load"), page.locator("form[action='/admin/access/confirm'] button[type='submit']").click()]);
      check((await text(page)).includes("The role was taken away."), "revoke.done");
      // Both changes are in the person's history, with the run's reason.
      check(await page.locator("table", { hasText: reason }).locator("tbody tr", { hasText: reason }).count() >= 2, "history");
    },
  },
  {
    screen: "G-02", case: "staff review store manager access for the run's store without confirming", persona: "staff",
    async run(page, ctx) {
      const target = ctx.personas.candidate;
      await open(page, ctx, `${person(target.id)}?store=${encodeURIComponent(ctx.store.name)}`, "storeFind");
      await writable(page, "storeFind");
      const offer = page.locator("form[action='/admin/access/store-preview']", { has: page.locator(`input[name="storeId"][value="${ctx.store.storeId}"]`) });
      check(await offer.count() === 1, "storeFind.offer");
      await offer.locator('textarea[name="reason"]').fill(`${ctx.tag} staging walk`);
      await Promise.all([page.waitForLoadState("load"), offer.locator('button[type="submit"]').click()]);
      check((await heading(page)).startsWith("Review"), "storePreview.review");
      check((await text(page)).includes("Nothing changes until you confirm"), "storePreview.unchanged");
      // Cancel: nothing is given.
      await Promise.all([page.waitForLoadState("load"), page.locator("a", { hasText: "Cancel" }).first().click()]);
      check((await text(page)).includes("manages no store"), "storePreview.cancelled");
    },
  },
  {
    screen: "G-03", case: "the audit page shows what the run's owner's access opens now", persona: "staff",
    async run(page, ctx) {
      const target = ctx.personas.owner;
      await open(page, ctx, `${person(target.id)}/audit`, "audit");
      check((await eyebrow(page)).includes("GRANT AUDIT"), "audit.eyebrow");
      const main = await text(page);
      check(main.includes("Everywhere on StudentHub"), "audit.global");
      check(main.includes(ctx.company.name), "audit.company");
    },
  },
  {
    screen: "A-16", case: "staff open a read-only view of the run's candidate", persona: "staff",
    async run(page, ctx) {
      const target = ctx.personas.candidate;
      await open(page, ctx, `${person(target.id)}/view`, "view");
      check((await eyebrow(page)).includes("STUDENTHUB STAFF"), "view.eyebrow");
      const form = page.locator(`form[action="${person(target.id)}/view"]`);
      check(await form.count() === 1, "view.form");
      await form.locator('textarea[name="reason"]').fill(`${ctx.tag} staging walk`);
      await Promise.all([page.waitForLoadState("load"), form.locator('button[type="submit"]').click()]);
      check(new URL(page.url()).pathname === `${person(target.id)}/view`, "view.path");
      const banner = page.locator('section.notice[role="status"]').first();
      check((await banner.innerText()).startsWith(`Viewing as ${target.name}, read-only`), "view.banner");
      // Read-only: the view carries no form and no field.
      check(await page.locator("form, input, textarea, select, button").count() === 0, "view.readOnly");
      ctx.record("staff_view", target.id);
    },
  },
];

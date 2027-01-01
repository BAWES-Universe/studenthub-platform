// Staging walk journeys for the people screens (contract: the importer's staging-walk CONTRACT.md).
// Only the run's own tagged rows and the seeded ids are opened or asserted on; nothing a page shows is kept.
// A failed check throws `walk.people.<code>`. Nothing here sends an email, SMS, push or webhook: no staff
// warning or message is sent, no civil ID number or bank account is saved, and nothing is merged.
// O-07, M-02 and M-05 need a candidate placed at the run's store: the harness seeds one as `ctx.placement`
// (`{ personId, assignmentId }`, the candidate persona placed at ctx.store from yesterday (Kuwait), ended yesterday again at unseed).

const fail = (code) => { throw new Error(`walk.people.${code}`); };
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
const person = (id, rest = "") => `/workspace/people/${encodeURIComponent(id)}${rest}`;
const storeCandidates = (ctx) => `/workspace/stores/${encodeURIComponent(ctx.store.storeId)}/candidates`;
/** A 1x1 PNG made here, so no real image is ever uploaded. */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

export const journeys = [
  {
    screen: "C-01", case: "the candidate opens their own profile and its edit links", persona: "candidate",
    async run(page, ctx) {
      await open(page, ctx, "/profile", "profile");
      check((await heading(page)).startsWith("My profile"), "profile.heading");
      check((await text(page)).includes("Your StudentHub profile"), "profile.own");
      for (const field of ["phone", "objective"]) check(await page.locator(`main a[href="/profile/edit/${field}"]`).count() >= 1, `profile.edit.${field}`);
    },
  },
  {
    screen: "C-02", case: "the candidate saves a tagged objective and sees it on the profile", persona: "candidate",
    async run(page, ctx) {
      const value = `${ctx.tag} objective`;
      await open(page, ctx, "/profile/edit/objective", "edit");
      check((await heading(page)).startsWith("Edit"), "edit.heading");
      const form = page.locator('form[action="/profile/edit/objective/save"]');
      check(await form.count() === 1, "edit.form");
      await form.locator('[name="value"]').fill(value);
      await submit(page, form);
      // Back on the profile. The walker follows redirects itself, so the address bar keeps the form's path: check the page.
      check((await text(page)).includes("Your StudentHub profile"), "edit.back");
      check((await text(page)).includes(value), "edit.shown");
      // An edited field is not a created row, so nothing is recorded.
    },
  },
  {
    screen: "C-03", case: "the candidate adds a tagged skill to their background", persona: "candidate",
    async run(page, ctx) {
      const value = `${ctx.tag} skill`;
      await open(page, ctx, "/profile/background", "background");
      check((await heading(page)).startsWith("Education and experience"), "background.heading");
      const form = page.locator('form[action="/profile/background/skill"]');
      check(await form.count() === 1, "background.form");
      // The form opens from its "Add" disclosure, as a person opens it.
      if (!(await form.locator('[name="name"]').isVisible())) await page.locator("summary", { hasText: /skill/i }).first().click();
      await form.locator('[name="name"]').fill(value);
      await submit(page, form);
      await open(page, ctx, "/profile/background", "backgroundAfter");
      // The created row's id is in its remove form's action.
      const remove = page.locator("main li, main .p-row, main tr", { hasText: value }).locator('form[action^="/profile/background/skill/"][action$="/remove"]');
      check(await remove.count() === 1, "background.shown");
      const id = /^\/profile\/background\/skill\/([^/]+)\/remove$/.exec(await remove.getAttribute("action") ?? "")?.[1];
      check(id !== undefined, "background.id");
      ctx.record("profile_record", id);
    },
  },
  {
    screen: "C-04", case: "the candidate uploads a made-up photo and sees it listed", persona: "candidate",
    async run(page, ctx) {
      await open(page, ctx, "/profile/documents", "documents");
      check((await heading(page)).startsWith("My documents"), "documents.heading");
      const form = page.locator('form[action="/profile/documents/personal-photo/upload"]');
      check(await form.count() === 1, "documents.form");
      await form.locator('input[type="file"]').setInputFiles({ name: `${ctx.tag}.png`, mimeType: "image/png", buffer: PNG });
      await submit(page, form);
      await open(page, ctx, "/profile/documents", "documentsAfter");
      // The page shows the upload form either way: only the slot's own status says the photo is on file.
      check((await page.locator("#document-personal-photo dd > strong").innerText()).trim() === "On file", "documents.onFile");
      // The page shows no document id, so nothing is recorded (the run's candidate holds the one photo).
    },
  },
  {
    screen: "C-05", case: "the candidate opens the civil ID page (nothing is saved)", persona: "candidate",
    async run(page, ctx) {
      await open(page, ctx, "/profile/civil-id", "civil");
      check((await heading(page)).startsWith("Civil ID"), "civil.heading");
      const form = page.locator('form[action="/profile/civil-id"]');
      check(await form.count() === 1, "civil.form");
      check(await form.locator('select[name="country"] option').count() >= 2 && await form.locator('[name="expiry"]').count() === 1, "civil.fields");
    },
  },
  {
    screen: "C-15", case: "the candidate opens bank details and reviews a made-up account without confirming", persona: "candidate",
    async run(page, ctx) {
      await open(page, ctx, "/profile/bank", "bank");
      check((await heading(page)).startsWith("Bank details"), "bank.heading");
      const form = page.locator('form[action="/profile/bank/review"]');
      check(await form.count() === 1, "bank.form");
      const banks = form.locator('select[name="bankId"] option:not([value=""])');
      // Without a bank to choose the review step cannot be exercised, so the case fails rather than passing unexercised.
      check(await banks.count() > 0, "bank.noBank");
      await form.locator('select[name="bankId"]').selectOption({ index: 1 });
      await form.locator('[name="beneficiaryName"]').fill(`${ctx.tag} holder`);
      await form.locator('[name="iban"]').fill("KW81CBKU0000000000001234560101");
      await submit(page, form);
      // The review only: nothing is confirmed, so no bank account is saved.
      check((await text(page)).includes(`${ctx.tag} holder`), "bank.review");
    },
  },
  {
    screen: "C-16", case: "the candidate opens their experience certificates", persona: "candidate",
    async run(page, ctx) {
      await open(page, ctx, "/profile/certificates", "certificates");
      check((await heading(page)).startsWith("Your experience certificates"), "certificates.heading");
    },
  },
  {
    screen: "O-07", case: "the owner opens the company's candidates", persona: "owner",
    async run(page, ctx) {
      const list = `/organization/${encodeURIComponent(ctx.company.orgId)}/candidates`;
      await open(page, ctx, list, "candidates");
      check((await heading(page)).startsWith("Candidates"), "candidates.heading");
      if (ctx.placement) {
        const link = page.locator(`main a[href="${list}/${encodeURIComponent(ctx.placement.personId)}"]`);
        check(await link.count() >= 1, "candidates.listed");
        await open(page, ctx, `${list}/${encodeURIComponent(ctx.placement.personId)}`, "candidate");
        check((await text(page)).includes(ctx.personas.candidate.name), "candidate.name");
      }
    },
  },
  {
    screen: "M-02", case: "the store manager opens the store's candidates", persona: "manager",
    async run(page, ctx) {
      await open(page, ctx, storeCandidates(ctx), "storeCandidates");
      check((await heading(page)).startsWith("Candidates"), "storeCandidates.heading");
      check((await text(page)).includes(ctx.store.name), "storeCandidates.store");
      if (ctx.placement) {
        await open(page, ctx, `${storeCandidates(ctx)}/${encodeURIComponent(ctx.placement.personId)}`, "storeCandidate");
        check((await text(page)).includes(ctx.personas.candidate.name), "storeCandidate.name");
      }
    },
  },
  {
    screen: "M-05", case: "the store manager opens a placed candidate's documents", persona: "manager",
    async run(page, ctx) {
      if (!ctx.placement) {
        // Without a placement the documents page is not reachable for this store: the empty list is all there is.
        await open(page, ctx, storeCandidates(ctx), "storeCandidates");
        return fail("noPlacement");
      }
      await open(page, ctx, `${storeCandidates(ctx)}/${encodeURIComponent(ctx.placement.personId)}/documents`, "storeDocuments");
      check((await text(page)).includes(ctx.personas.candidate.name), "storeDocuments.name");
    },
  },
  {
    screen: "A-01", case: "staff find the run's candidate in People and open their page", persona: "staff",
    async run(page, ctx) {
      await open(page, ctx, `/workspace/people?q=${encodeURIComponent(ctx.personas.candidate.name)}`, "people");
      check((await heading(page)).startsWith("People"), "people.heading");
      const link = page.locator(`main a[href="${person(ctx.personas.candidate.id)}"]`);
      check(await link.count() >= 1, "people.listed");
      await open(page, ctx, person(ctx.personas.candidate.id), "person");
      check((await heading(page)).startsWith(ctx.personas.candidate.name), "person.heading");
      await open(page, ctx, `/recruit/staff/fulltimers?q=${encodeURIComponent(ctx.tag)}`, "fulltimers");
      check((await heading(page)).startsWith("Full-timers"), "fulltimers.heading");
    },
  },
  {
    screen: "A-02", case: "staff add a tagged tag to the run's candidate (no warning is sent)", persona: "staff",
    async run(page, ctx) {
      const reason = `${ctx.tag} staging walk`;
      await open(page, ctx, person(ctx.personas.candidate.id, "/lifecycle"), "lifecycle");
      check((await heading(page)).startsWith("Warnings and tags for"), "lifecycle.heading");
      const form = page.locator(`form[action="${person(ctx.personas.candidate.id, "/tags")}"]`);
      check(await form.count() === 1, "lifecycle.tagForm");
      const tag = form.locator('[name="tag"]');
      if (await tag.evaluate((el) => el.tagName) === "SELECT") await tag.selectOption({ index: 1 }); else await tag.fill(`${ctx.tag}`);
      await form.locator('[name="reason"]').fill(reason);
      await submit(page, form);
      await open(page, ctx, person(ctx.personas.candidate.id, "/lifecycle"), "lifecycleAfter");
      check((await text(page)).includes(reason), "lifecycle.tagged");
      // The created tag's id is in its remove form's action.
      const tagsBase = person(ctx.personas.candidate.id, "/tags/");
      const remove = page.locator("main li", { hasText: reason }).locator(`form[action^="${tagsBase}"][action$="/remove"]`);
      check(await remove.count() === 1, "lifecycle.tagRemove");
      const action = await remove.getAttribute("action") ?? "";
      const tagId = action.startsWith(tagsBase) ? decodeURIComponent(action.slice(tagsBase.length, -"/remove".length)) : "";
      check(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(tagId), "lifecycle.tagId");
      ctx.record("person_tag", tagId);
      await open(page, ctx, person(ctx.personas.candidate.id, "/merge"), "merge");
    },
  },
  {
    screen: "A-03", case: "staff open the run's candidate's documents", persona: "staff",
    async run(page, ctx) {
      await open(page, ctx, person(ctx.personas.candidate.id, "/documents"), "personDocuments");
      check((await heading(page)).startsWith(`Documents for ${ctx.personas.candidate.name}`), "personDocuments.heading");
    },
  },
  {
    screen: "A-04", case: "staff open the ID card lists and search for the run's candidate", persona: "staff",
    async run(page, ctx) {
      await open(page, ctx, "/workspace/id-cards", "idCards");
      check((await heading(page)).startsWith("ID cards"), "idCards.heading");
      for (const view of ["expired", "issued"]) {
        await open(page, ctx, `/workspace/id-cards?view=${view}`, `idCards.${view}`);
        check((await heading(page)).startsWith("ID cards"), `idCards.${view}.heading`);
      }
      await open(page, ctx, `/workspace/id-cards?view=needs&name=${encodeURIComponent(ctx.tag)}`, "idCards.search");
    },
  },
];

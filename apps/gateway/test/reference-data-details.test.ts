import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import test, { type TestContext } from "node:test";
import { InMemoryAuthzStore } from "@studenthub/contracts";
import { createSyntheticLoginRig } from "@studenthub/login-contract";
import { InMemoryCatalogueStore, ReferenceCatalogue } from "@studenthub/reference-catalogue";
import { createGatewayServer, createLoginApplication } from "../src/index.js";
import { createContextNavigation } from "../src/context-navigation.js";

// A-07: an operator admin sets a bank's payment details and a currency's details from its entry page: preview, review, confirm.
const ORIGIN = "https://studenthub.invalid";
const sessions = { staff: "s".repeat(43), admin: "a".repeat(43), owner: "o".repeat(43) };
type Who = keyof typeof sessions;
const seed = { principalRef: "seed", orgId: "root", role: "admin" as const };
const KEY = Buffer.alloc(32, 7);
const ref = (id: string) => createHash("sha256").update(id).digest("hex");

async function fixture(t: TestContext, options: { writes?: boolean } = {}) {
  const rig = createSyntheticLoginRig(createLoginApplication);
  for (const [personId, id] of Object.entries(sessions)) await rig.sessions.put({ id, personId });
  const authz = new InMemoryAuthzStore({ principals: Object.keys(sessions).map((id) => ({ id, pbuuids: [`${id}@example.invalid`] })), organizations: [{ id: "root", name: "StudentHub" }, { id: "org-a", name: "A", parentOrgId: "root" }] });
  await authz.grantMany("staff", [{ orgId: "root", role: "staff", scope: "subtree" }]);
  await authz.grantMany("admin", [{ orgId: "root", role: "staff", scope: "subtree" }, { orgId: "root", role: "admin", scope: "subtree" }]);
  await authz.grantMany("owner", [{ orgId: "org-a", role: "org-owner" }]);
  let clock = Date.parse("2026-12-18T09:00:00.000Z");
  const catalogue = new ReferenceCatalogue(new InMemoryCatalogueStore(), () => new Date(clock += 1000));
  const bank = await catalogue.create(seed, "bank", { name: "Gulf Bank", code: "GBK" });
  const removed = await catalogue.create(seed, "bank", { name: "Old Bank" });
  await catalogue.remove(seed, "bank", removed.id);
  const currency = await catalogue.create(seed, "currency", { name: "Kuwaiti dinar", code: "KWD" });
  const tag = await catalogue.create(seed, "tag", { name: "Retail" });
  const login = { ...rig.app, navigation: createContextNavigation(rig.sessions, authz), web: { origin: ORIGIN, returnTo: `${ORIGIN}/` }, referenceData: { sessions: rig.sessions, ...(options.writes === false ? {} : { secret: KEY }) } } as never;
  const server = createGatewayServer(undefined, undefined, undefined, login, null, undefined, undefined, catalogue);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const get = (path: string, who: Who) => fetch(base + path, { redirect: "manual", headers: { accept: "text/html", cookie: `__Host-studenthub_session=${sessions[who]}` } });
  const post = (path: string, who: Who, form: Record<string, string>) => fetch(base + path, { method: "POST", redirect: "manual", body: new URLSearchParams(form).toString(),
    headers: { accept: "text/html", origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded", cookie: `__Host-studenthub_session=${sessions[who]}` } });
  return { get, post, catalogue, bank, removed, currency, tag };
}
const confirmForm = (html: string) => Object.fromEntries([...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((m) => [m[1]!, m[2]!.replace(/&amp;/g, "&").replace(/&quot;/g, '"')]));
const intentOf = (html: string) => JSON.parse(Buffer.from(confirmForm(html).intent!.split(".")[0]!, "base64url").toString("utf8")) as Record<string, unknown>;
const bankForm = (id: string, values: Partial<Record<"swift_code" | "iban_bank_code" | "abk_code" | "transfer_type", string>> = {}) =>
  ({ action: "details", id, swift_code: "gulfkwkw", iban_bank_code: "gulb", abk_code: "7", transfer_type: "local", ...values });
const admin = (id = "admin") => ({ principalRef: ref(id), orgId: "root", role: "admin" as const });

test("REFD_PAGES a bank and a currency show their details; only an operator admin gets the change form", async (t) => {
  const f = await fixture(t);
  const staffPage = await (await f.get(`/reference-data/bank/${f.bank.id}`, "staff")).text();
  assert.ok(staffPage.includes('<section aria-labelledby="details-title"><h2 id="details-title">Payment details</h2><dl><dt>SWIFT code</dt><dd>Not set</dd><dt>IBAN bank code</dt><dd>Not set</dd><dt>ABK code</dt><dd>Not set</dd><dt>Transfer type</dt><dd>Not set</dd></dl></section>'), "REFD_PAGES staff: details shown, not set, no form");
  const adminPage = await (await f.get(`/reference-data/bank/${f.bank.id}`, "admin")).text();
  assert.ok(adminPage.includes(`<form method="post" action="/reference-data/bank/preview"><input type="hidden" name="action" value="details"><input type="hidden" name="id" value="${f.bank.id}"><label>SWIFT code <input name="swift_code" maxlength="11" required></label><label>IBAN bank code <input name="iban_bank_code" maxlength="4" required></label><label>ABK code <input name="abk_code" maxlength="3" inputmode="numeric" required></label><label>Transfer type <select name="transfer_type" required><option value="" selected>Choose</option><option value="local">Local transfer</option><option value="international">International transfer</option><option value="within_bank">Within the bank</option></select></label><button class="button" type="submit">Review payment details</button></form>`), "REFD_PAGES admin: the payment details form");
  const currencyPage = await (await f.get(`/reference-data/currency/${f.currency.id}`, "admin")).text();
  assert.ok(currencyPage.includes('<h2 id="details-title">Currency details</h2><dl><dt>Symbol</dt><dd>Not set</dd><dt>Decimal places</dt><dd>Not set</dd></dl><form method="post" action="/reference-data/currency/preview">'), "REFD_PAGES admin: currency details and form");
  assert.doesNotMatch(await (await f.get(`/reference-data/tag/${f.tag.id}`, "admin")).text(), /details-title/, "REFD_PAGES other catalogues have no details");
  const removedPage = await (await f.get(`/reference-data/bank/${f.removed.id}`, "admin")).text();
  assert.match(removedPage, /<h2 id="details-title">Payment details<\/h2><dl>.*<\/dl><\/section>/, "REFD_PAGES a removed bank still shows its details");
  assert.doesNotMatch(removedPage, /name="action" value="details"/, "REFD_PAGES no details form on a removed bank");
  const off = await fixture(t, { writes: false });
  assert.doesNotMatch(await (await off.get(`/reference-data/bank/${off.bank.id}`, "admin")).text(), /name="action" value="details"/, "REFD_PAGES no form without the signing key");
  assert.equal((await f.get(`/reference-data/bank/${f.bank.id}`, "owner")).status, 404, "REFD_PAGES a company role gets the unknown-path 404");
});

test("REFD_FLOW an admin reviews and confirms bank payment details and currency details, each written once at the reviewed version", async (t) => {
  const f = await fixture(t);
  const preview = await f.post("/reference-data/bank/preview", "admin", bankForm(f.bank.id));
  const reviewed = await preview.text();
  assert.equal(preview.status, 200, "REFD_FLOW bank preview");
  assert.ok(reviewed.includes('<tbody><tr><th scope="row">SWIFT code</th><td>Not set</td><td>GULFKWKW</td></tr><tr><th scope="row">IBAN bank code</th><td>Not set</td><td>GULB</td></tr><tr><th scope="row">ABK code</th><td>Not set</td><td>7</td></tr><tr><th scope="row">Transfer type</th><td>Not set</td><td>Local transfer</td></tr></tbody>'), "REFD_FLOW the review shows now and the normalized values");
  const signed = intentOf(reviewed);
  assert.deepEqual({ ...signed, exp: typeof signed.exp }, { v: 1, actor: ref("admin"), role: "admin", orgId: "root", session: ref(sessions.admin), type: "bank", action: "details", id: f.bank.id, seen: f.bank.updatedAt, exp: "number",
    details: { swiftCode: "GULFKWKW", ibanBankCode: "GULB", abkCode: "7", transferType: "local" }, seenDetails: null }, "REFD_FLOW the review signs the values and that there were no details");
  await assert.rejects(f.catalogue.bankPaymentDetails(admin(), f.bank.id), /bank_payment_details_not_found/, "REFD_FLOW the preview writes nothing");
  const confirmed = await f.post("/reference-data/bank/confirm", "admin", confirmForm(reviewed));
  assert.equal(confirmed.status, 303, "REFD_FLOW bank confirm redirects");
  assert.equal(confirmed.headers.get("location"), `/reference-data/bank/${f.bank.id}`);
  const first = await f.catalogue.bankPaymentDetails(admin(), f.bank.id);
  assert.deepEqual({ ...first, updatedAt: "" }, { bankId: f.bank.id, swiftCode: "GULFKWKW", ibanBankCode: "GULB", abkCode: "7", transferType: "local", updatedAt: "" }, "REFD_FLOW written as reviewed");
  assert.equal((await f.post("/reference-data/bank/confirm", "admin", confirmForm(reviewed))).status, 409, "REFD_FLOW the same review confirmed again writes nothing more");
  const page = await (await f.get(`/reference-data/bank/${f.bank.id}`, "admin")).text();
  assert.ok(page.includes(`<dt>SWIFT code</dt><dd>GULFKWKW</dd><dt>IBAN bank code</dt><dd>GULB</dd><dt>ABK code</dt><dd>7</dd><dt>Transfer type</dt><dd>Local transfer</dd><dt>Details updated</dt><dd>${first.updatedAt}</dd>`), "REFD_FLOW the page shows the details");
  assert.ok(page.includes('<input name="swift_code" maxlength="11" required value="GULFKWKW">') && page.includes('<option value="local" selected>Local transfer</option>'), "REFD_FLOW the form starts from today's values");
  const again = await (await f.post("/reference-data/bank/preview", "admin", bankForm(f.bank.id, { transfer_type: "within_bank", abk_code: "12" }))).text();
  assert.equal(intentOf(again).seenDetails, first.updatedAt, "REFD_FLOW a second review signs the version it showed");
  assert.equal((await f.post("/reference-data/bank/confirm", "admin", confirmForm(again))).status, 303);
  assert.deepEqual([(await f.catalogue.bankPaymentDetails(admin(), f.bank.id)).transferType, (await f.catalogue.bankPaymentDetails(admin(), f.bank.id)).abkCode], ["within_bank", "12"], "REFD_FLOW the change is written");

  const currency = await (await f.post("/reference-data/currency/preview", "admin", { action: "details", id: f.currency.id, symbol: " KD ", decimal_places: "3" })).text();
  assert.ok(currency.includes('<tbody><tr><th scope="row">Symbol</th><td>Not set</td><td>KD</td></tr><tr><th scope="row">Decimal places</th><td>Not set</td><td>3</td></tr></tbody>'), "REFD_FLOW the currency review");
  assert.equal((await f.post("/reference-data/currency/confirm", "admin", confirmForm(currency))).status, 303, "REFD_FLOW currency confirm");
  const written = await f.catalogue.currencyDetails(admin(), f.currency.id);
  assert.deepEqual([written.symbol, written.decimalPlaces], ["KD", 3], "REFD_FLOW currency written as reviewed");
});

test("REFD_STALE details changed after the review: the confirm writes nothing", async (t) => {
  const f = await fixture(t);
  const reviewed = await (await f.post("/reference-data/bank/preview", "admin", bankForm(f.bank.id))).text();
  await f.catalogue.setBankPaymentDetails(admin("other"), f.bank.id, { swiftCode: "NBOKKWKW", ibanBankCode: "NBOK", abkCode: "1", transferType: "international" });
  const stale = await f.post("/reference-data/bank/confirm", "admin", confirmForm(reviewed));
  assert.equal(stale.status, 409, "REFD_STALE status");
  assert.match(await stale.text(), /<h1>Nothing was changed<\/h1><p>The entry changed while you were reviewing/, "REFD_STALE says so");
  assert.equal((await f.catalogue.bankPaymentDetails(admin(), f.bank.id)).swiftCode, "NBOKKWKW", "REFD_STALE the other write stands");
});

test("REFD_REFUSED staff, other catalogues, bad values and changed tokens write nothing", async (t) => {
  const f = await fixture(t);
  const staff = await f.post("/reference-data/bank/preview", "staff", bankForm(f.bank.id));
  assert.equal(staff.status, 403, "REFD_REFUSED staff preview");
  assert.match(await staff.text(), /Only an operator admin can change these details/);
  const adminReview = await (await f.post("/reference-data/bank/preview", "admin", bankForm(f.bank.id))).text();
  assert.equal((await f.post("/reference-data/bank/confirm", "staff", confirmForm(adminReview))).status, 400, "REFD_REFUSED another person's review");
  const [payload, signature] = confirmForm(adminReview).intent!.split(".");
  const changed = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload!, "base64url").toString("utf8")), details: { swiftCode: "EVILKWKW", ibanBankCode: "EVIL", abkCode: "9", transferType: "local" } })).toString("base64url");
  assert.equal((await f.post("/reference-data/bank/confirm", "admin", { intent: `${changed}.${signature}` })).status, 400, "REFD_REFUSED changed values break the signature");
  const swift = await f.post("/reference-data/bank/preview", "admin", bankForm(f.bank.id, { swift_code: "GULF" }));
  assert.equal(swift.status, 400, "REFD_REFUSED a bad SWIFT code");
  assert.match(await swift.text(), /A SWIFT code is 8 or 11 letters and digits/);
  assert.match(await (await f.post("/reference-data/bank/preview", "admin", bankForm(f.bank.id, { abk_code: "101" }))).text(), /An ABK code is a whole number from 0 to 100/, "REFD_REFUSED ABK code range");
  assert.match(await (await f.post("/reference-data/bank/preview", "admin", bankForm(f.bank.id, { transfer_type: "wire" }))).text(), /Choose a transfer type/, "REFD_REFUSED unknown transfer type");
  assert.match(await (await f.post("/reference-data/currency/preview", "admin", { action: "details", id: f.currency.id, symbol: "KD", decimal_places: "5" })).text(), /Decimal places is a whole number from 0 to 4/, "REFD_REFUSED decimal places range");
  assert.equal((await f.post("/reference-data/bank/preview", "admin", { ...bankForm(f.bank.id), extra: "1" })).status, 400, "REFD_REFUSED an extra field");
  const { transfer_type: _dropped, ...partial } = bankForm(f.bank.id);
  const missing = await f.post("/reference-data/bank/preview", "admin", partial);
  assert.equal(missing.status, 400, "REFD_REFUSED a missing transfer type");
  assert.doesNotMatch(await missing.text(), /name="intent"/, "REFD_REFUSED a partial set is not signed");
  const empty = await f.post("/reference-data/bank/preview", "admin", bankForm(f.bank.id, { iban_bank_code: "" }));
  assert.equal(empty.status, 400, "REFD_REFUSED an empty IBAN bank code");
  assert.match(await empty.text(), /An IBAN bank code is 4 letters or digits\./, "REFD_REFUSED the empty code is named");
  assert.equal((await f.post("/reference-data/tag/preview", "admin", { action: "details", id: f.tag.id, symbol: "KD", decimal_places: "3" })).status, 400, "REFD_REFUSED details on a catalogue without them");
  assert.equal((await f.post("/reference-data/currency/preview", "admin", bankForm(f.currency.id))).status, 400, "REFD_REFUSED bank fields on a currency");
  assert.equal((await f.post("/reference-data/bank/preview", "admin", bankForm(f.removed.id))).status, 404, "REFD_REFUSED a removed bank");
  await assert.rejects(f.catalogue.bankPaymentDetails(admin(), f.bank.id), /bank_payment_details_not_found/, "REFD_REFUSED nothing was written");
});

test("REFD_PURPOSE a details review is signed for details only, and no confirm reads an unknown action as a removal", async (t) => {
  const f = await fixture(t);
  const listed = async () => (await f.catalogue.list("bank")).items.some((item) => item.id === f.bank.id);
  const oldMac = (payload: string) => createHmac("sha256", KEY).update(`reference-data-confirm-v1\0${payload}`).digest("base64url");
  const reviewed = await (await f.post("/reference-data/bank/preview", "admin", bankForm(f.bank.id))).text();
  const [payload, signature] = confirmForm(reviewed).intent!.split(".");
  assert.notEqual(signature, oldMac(payload!), "REFD_PURPOSE a details review does not hold as an add, change or removal signature");
  const asCatalogue = await f.post("/reference-data/bank/confirm", "admin", { intent: `${payload}.${oldMac(payload!)}` });
  assert.equal(asCatalogue.status, 400, "REFD_PURPOSE details signed as a catalogue review are refused");
  const { details: _values, seenDetails: _seen, ...rest } = intentOf(reviewed);
  const unknown = Buffer.from(JSON.stringify({ ...rest, action: "purge" })).toString("base64url");
  const purge = await f.post("/reference-data/bank/confirm", "admin", { intent: `${unknown}.${oldMac(unknown)}` });
  assert.equal(purge.status, 400, "REFD_PURPOSE an unknown action is refused");
  assert.match(await purge.text(), /<h1>Nothing was changed<\/h1><p>The form was not as expected\./, "REFD_PURPOSE says the form was not as expected");
  assert.ok(await listed(), "REFD_PURPOSE the bank was not removed");
  await assert.rejects(f.catalogue.bankPaymentDetails(admin(), f.bank.id), /bank_payment_details_not_found/, "REFD_PURPOSE nothing was written");
  assert.ok((await (await f.get(`/reference-data/currency/${f.currency.id}`, "admin")).text()).includes('<label>Symbol <input name="symbol" required></label>'), "REFD_PURPOSE the symbol length is left to the server's own rule");
});

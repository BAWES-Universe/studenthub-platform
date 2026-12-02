import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test, { type TestContext } from "node:test";
import { InMemoryAuthzStore } from "@studenthub/contracts";
import { createSyntheticLoginRig } from "@studenthub/login-contract";
import { InMemoryCatalogueStore, ReferenceCatalogue, type CatalogueActor } from "@studenthub/reference-catalogue";
import { createGatewayServer, createLoginApplication } from "../src/index.js";
import { createContextNavigation } from "../src/context-navigation.js";

// A-07: operator staff and admin add, change and remove reference data entries: preview, review, confirm.
const ORIGIN = "https://studenthub.invalid";
const sessions = { staff: "s".repeat(43), colleague: "c".repeat(43), admin: "a".repeat(43), owner: "o".repeat(43), recruiter: "r".repeat(43), local: "l".repeat(43), none: "n".repeat(43) };
type Who = keyof typeof sessions;
const seed = { principalRef: "seed", orgId: "root", role: "staff" as const };
const KEY = Buffer.alloc(32, 7);
/** A second session of the staff person, so a review can be tried from another session of the same person. */
const OTHER_STAFF_SESSION = "t".repeat(43);

async function fixture(t: TestContext, options: { writes?: boolean; writeThrows?: boolean; now?: () => Date } = {}) {
  const rig = createSyntheticLoginRig(createLoginApplication);
  for (const [personId, id] of Object.entries(sessions)) await rig.sessions.put({ id, personId });
  await rig.sessions.put({ id: OTHER_STAFF_SESSION, personId: "staff" });
  const authz = new InMemoryAuthzStore({ principals: Object.keys(sessions).map((id) => ({ id, pbuuids: [`${id}@example.invalid`] })), organizations: [{ id: "root", name: "StudentHub" }, { id: "org-a", name: "A", parentOrgId: "root" }] });
  await authz.grantMany("staff", [{ orgId: "root", role: "staff", scope: "subtree" }]);
  await authz.grantMany("colleague", [{ orgId: "root", role: "staff", scope: "subtree" }]);
  // Admin also holds staff, listed first: the write must still be made as admin.
  await authz.grantMany("admin", [{ orgId: "root", role: "staff", scope: "subtree" }, { orgId: "root", role: "admin", scope: "subtree" }]);
  await authz.grantMany("owner", [{ orgId: "org-a", role: "org-owner" }]);
  await authz.grantMany("recruiter", [{ orgId: "org-a", role: "recruiter" }]);
  await authz.grantMany("local", [{ orgId: "org-a", role: "staff" }]);
  let clock = Date.parse("2026-11-28T09:00:00.000Z");
  const catalogue = new ReferenceCatalogue(new InMemoryCatalogueStore(), () => new Date(clock += 1000));
  const alpha = await catalogue.create(seed, "bank", { name: "Alpha", code: "ALP" });
  await catalogue.create(seed, "bank", { name: "Beta" });
  // writes are the catalogue writes that took effect; attempts include those the catalogue refused.
  const writes: { kind: string; actor: CatalogueActor; args: unknown[] }[] = [];
  const attempts: { kind: string; args: unknown[] }[] = [];
  const hooks: { beforeWrite?: () => Promise<void> } = {};
  for (const kind of ["create", "update", "remove"] as const) {
    const original = (catalogue[kind] as (...args: unknown[]) => Promise<unknown>).bind(catalogue);
    (catalogue as unknown as Record<string, unknown>)[kind] = async (actor: CatalogueActor, ...args: unknown[]) => {
      attempts.push({ kind, args });
      if (options.writeThrows) throw new Error("private catalogue detail");
      const before = hooks.beforeWrite;
      hooks.beforeWrite = undefined;
      if (before) await before();
      const result = await original(actor, ...args);
      writes.push({ kind, actor, args });
      return result;
    };
  }
  const real = createContextNavigation(rig.sessions, authz);
  let opens = 0;
  // Contexts come back in reverse, so nothing may depend on their order (admin is not listed first).
  const navigation = { open: async (...args: Parameters<typeof real.open>) => {
    opens++;
    const result = await real.open(...args);
    return result.status === 200 ? { ...result, body: { ...result.body, contexts: [...result.body.contexts].reverse() } } : result;
  } };
  const login = { ...rig.app, navigation, web: { origin: ORIGIN, returnTo: `${ORIGIN}/` }, referenceData: { sessions: rig.sessions, ...(options.writes === false ? {} : { secret: KEY }), ...(options.now ? { now: options.now } : {}) } } as never;
  const server = createGatewayServer(undefined, undefined, undefined, login, null, undefined, undefined, catalogue);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const get = (path: string, who?: Who) => fetch(base + path, { redirect: "manual", headers: { accept: "text/html", ...(who ? { cookie: `__Host-studenthub_session=${sessions[who]}` } : {}) } });
  const post = (path: string, who: Who | undefined, form: Record<string, string> | string, headers: Record<string, string> = {}) => fetch(base + path, { method: "POST", redirect: "manual",
    body: typeof form === "string" ? form : new URLSearchParams(form).toString(),
    headers: { accept: "text/html", origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded", ...(who ? { cookie: `__Host-studenthub_session=${sessions[who]}` } : {}), ...headers } });
  return { base, get, post, rig, catalogue, alpha, writes, attempts, hooks, opens: () => opens, unknownPath: async () => (await get("/no-such-page", "staff")).text() };
}
/** The hidden fields of the review's confirm form, as the browser would send them. */
const confirmForm = (html: string) => Object.fromEntries([...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((m) => [m[1]!, m[2]!.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")]));
const ref = (id: string) => createHash("sha256").update(id).digest("hex");
/** What a review signed, read back from its token (the browser cannot change it without breaking the signature). */
const intentOf = (html: string) => JSON.parse(Buffer.from(confirmForm(html).intent!.split(".")[0]!, "base64url").toString("utf8")) as Record<string, unknown>;
/** The token with its payload changed and the old signature kept. */
const tampered = (html: string, change: Record<string, unknown>) => {
  const [, signature] = confirmForm(html).intent!.split(".");
  return `${Buffer.from(JSON.stringify({ ...intentOf(html), ...change })).toString("base64url")}.${signature}`;
};

test("REFW_PAGES the list offers an add form and links each entry; an entry page offers change and remove", async (t) => {
  const f = await fixture(t);
  const list = await (await f.get("/reference-data/bank", "staff")).text();
  assert.ok(list.includes(`<a href="/reference-data/bank/${f.alpha.id}">Alpha</a>`), "REFW_PAGES the list links the entry");
  assert.ok(list.includes('<form method="post" action="/reference-data/bank/preview"><input type="hidden" name="action" value="add"><label>Name <input name="name" maxlength="160" required></label><label>Code <input name="code" maxlength="32"></label><button class="button" type="submit">Review new entry</button></form>'), "REFW_PAGES add form");
  const entry = await f.get(`/reference-data/bank/${f.alpha.id}`, "staff");
  const html = await entry.text();
  assert.equal(entry.status, 200);
  assert.equal(entry.headers.get("cache-control"), "no-store");
  assert.match(html, /<h1>Alpha<\/h1><dl><dt>Code<\/dt><dd>ALP<\/dd><dt>State<\/dt><dd>Active<\/dd>/, "REFW_PAGES entry facts");
  assert.ok(html.includes(`<input type="hidden" name="action" value="change"><input type="hidden" name="id" value="${f.alpha.id}"><label>Name <input name="name" maxlength="160" required value="Alpha"></label><label>Code <input name="code" maxlength="32" value="ALP"></label><button class="button" type="submit">Review change</button>`), "REFW_PAGES change form with today's values");
  assert.ok(html.includes(`<input type="hidden" name="action" value="remove"><input type="hidden" name="id" value="${f.alpha.id}"><button class="button" type="submit">Review removal</button>`), "REFW_PAGES remove form");
  const off = await fixture(t, { writes: false });
  assert.doesNotMatch(await (await off.get("/reference-data/bank", "staff")).text(), /Review new entry/, "REFW_PAGES no add form without writes");
  const offEntry = await (await off.get(`/reference-data/bank/${off.alpha.id}`, "staff")).text();
  assert.match(offEntry, /<h1>Alpha<\/h1>/, "REFW_PAGES the entry still shows without writes");
  assert.doesNotMatch(offEntry, /Review change|Review removal|<form/, "REFW_PAGES no forms without writes");
  assert.equal(f.writes.length + off.writes.length, 0, "REFW_PAGES reading writes nothing");
});

test("REFW_FLOW add, change and remove each review the exact change and commit it once as the operator", async (t) => {
  const f = await fixture(t);
  const preview = await f.post("/reference-data/bank/preview", "staff", { action: "add", name: "  Gulf   Bank ", code: "gb-1" });
  const reviewed = await preview.text();
  assert.equal(preview.status, 200, "REFW_FLOW add preview");
  assert.ok(reviewed.includes("<tbody><tr><th scope=\"row\">Name</th><td>—</td><td>Gulf Bank</td></tr><tr><th scope=\"row\">Code</th><td>—</td><td>GB-1</td></tr></tbody>"), "REFW_FLOW add review shows the normalized values");
  assert.equal(f.writes.length, 0, "REFW_FLOW preview writes nothing");
  assert.deepEqual(Object.keys(confirmForm(reviewed)), ["intent"], "REFW_FLOW confirm carries only the signed review");
  const signed = intentOf(reviewed);
  assert.deepEqual({ ...signed, addId: typeof signed.addId, exp: typeof signed.exp }, { v: 1, actor: ref("staff"), role: "staff", orgId: "root", session: ref(sessions.staff), type: "bank", action: "add", name: "Gulf Bank", code: "GB-1", addId: "string", exp: "number" }, "REFW_FLOW the review signs who, where and exactly what was reviewed");
  const added = await f.post("/reference-data/bank/confirm", "staff", confirmForm(reviewed));
  assert.equal(added.status, 303, "REFW_FLOW add confirm redirects");
  assert.equal(added.headers.get("location"), "/reference-data/bank");
  assert.deepEqual(f.writes.map((w) => [w.kind, w.actor, w.args]), [["create", { principalRef: ref("staff"), orgId: "root", role: "staff" }, ["bank", { name: "Gulf Bank", code: "GB-1" }, { id: signed.addId }]]], "REFW_FLOW one create, as the operator, under the review's id");

  const change = await (await f.post("/reference-data/bank/preview", "admin", { action: "change", id: f.alpha.id, name: "Alpha Bank", code: "" })).text();
  assert.ok(change.includes("<tbody><tr><th scope=\"row\">Name</th><td>Alpha</td><td>Alpha Bank</td></tr><tr><th scope=\"row\">Code</th><td>ALP</td><td>None</td></tr></tbody>"), "REFW_FLOW change review shows now and after; an empty code clears it");
  const changed = await f.post("/reference-data/bank/confirm", "admin", confirmForm(change));
  assert.equal(changed.status, 303, "REFW_FLOW change confirm redirects");
  assert.equal(changed.headers.get("location"), `/reference-data/bank/${f.alpha.id}`);
  assert.deepEqual(f.writes.at(-1)!.actor.role, "admin", "REFW_FLOW admin writes as admin");
  assert.deepEqual(f.writes.at(-1)!.args, ["bank", f.alpha.id, { name: "Alpha Bank" }, { expectedUpdatedAt: f.alpha.updatedAt }], "REFW_FLOW the change is written only at the reviewed version");
  assert.deepEqual(await f.catalogue.resolveHistorical("bank", f.alpha.id).then((i) => [i?.name, i?.code]), ["Alpha Bank", undefined], "REFW_FLOW the change is stored");

  const removal = await (await f.post("/reference-data/bank/preview", "staff", { action: "remove", id: f.alpha.id })).text();
  assert.match(removal, /Remove <strong>Alpha Bank<\/strong> \(code None\) from Banks\./, "REFW_FLOW removal review names the entry");
  const removed = await f.post("/reference-data/bank/confirm", "staff", confirmForm(removal));
  assert.equal(removed.status, 303, "REFW_FLOW remove confirm redirects");
  assert.equal(removed.headers.get("location"), "/reference-data/bank");
  assert.deepEqual(f.writes.map((w) => w.kind), ["create", "update", "remove"], "REFW_FLOW one write per confirm");
  assert.equal((f.writes.at(-1)!.args[2] as { expectedUpdatedAt?: string }).expectedUpdatedAt, intentOf(removal).seen, "REFW_FLOW the removal is written only at the reviewed version");
  const gone = await f.get(`/reference-data/bank/${f.alpha.id}`, "staff");
  const goneHtml = await gone.text();
  assert.equal(gone.status, 200, "REFW_FLOW a removed entry keeps its record page");
  assert.match(goneHtml, /<dt>State<\/dt><dd>Removed<\/dd>/, "REFW_FLOW the record shows it removed");
  assert.doesNotMatch(goneHtml, /<form/, "REFW_FLOW a removed entry offers no change or removal");
});

test("REFW_CONFLICT a change made while reviewing, a replay or a duplicate name writes nothing", async (t) => {
  const f = await fixture(t);
  const review = await (await f.post("/reference-data/bank/preview", "staff", { action: "change", id: f.alpha.id, name: "Mine", code: "ALP" })).text();
  await f.catalogue.update(seed, "bank", f.alpha.id, { name: "Theirs", code: "ALP" });
  const before = f.writes.length;
  const stale = await f.post("/reference-data/bank/confirm", "staff", confirmForm(review));
  assert.equal(stale.status, 409, "REFW_CONFLICT a stale review is refused");
  assert.match(await stale.text(), /The entry changed while you were reviewing\./);
  assert.equal(f.writes.length, before, "REFW_CONFLICT a stale review writes nothing");
  assert.equal((await f.catalogue.resolveHistorical("bank", f.alpha.id))?.name, "Theirs", "REFW_CONFLICT the other change stays");
  const removal = await (await f.post("/reference-data/bank/preview", "staff", { action: "remove", id: f.alpha.id })).text();
  assert.equal((await f.post("/reference-data/bank/confirm", "staff", confirmForm(removal))).status, 303);
  const replay = await f.post("/reference-data/bank/confirm", "staff", confirmForm(removal));
  assert.equal(replay.status, 409, "REFW_CONFLICT a replayed removal is refused");
  assert.equal(f.writes.filter((w) => w.kind === "remove").length, 1, "REFW_CONFLICT a replay writes nothing");
  const adding = await (await f.post("/reference-data/bank/preview", "staff", { action: "add", name: "Gamma", code: "" })).text();
  const once = await f.post("/reference-data/bank/confirm", "staff", confirmForm(adding));
  const again = await f.post("/reference-data/bank/confirm", "staff", confirmForm(adding));
  assert.deepEqual([once.status, again.status], [303, 303], "REFW_CONFLICT a repeated add confirm answers as done");
  assert.equal(f.writes.filter((w) => w.kind === "create").length, 1, "REFW_CONFLICT a repeated add confirm writes once");
  assert.equal((await f.catalogue.list("bank")).items.filter((item) => item.name === "Gamma").length, 1, "REFW_CONFLICT one Gamma entry");
  const dupe = await (await f.post("/reference-data/bank/preview", "staff", { action: "add", name: "beta", code: "" })).text();
  const duplicate = await f.post("/reference-data/bank/confirm", "staff", confirmForm(dupe));
  assert.equal(duplicate.status, 409, "REFW_CONFLICT a duplicate name is refused");
  assert.match(await duplicate.text(), /Banks already has an entry with that name\./);
});

test("REFW_ACCESS everyone but operator staff and admin gets the unknown-path 404 and writes nothing", async (t) => {
  const f = await fixture(t);
  const missing = await f.unknownPath();
  const same = async (response: Response, message: string) => {
    assert.equal(response.status, 404, `${message} status`);
    assert.equal(await response.text(), missing, `${message} body`);
  };
  for (const who of ["none", "owner", "recruiter", "local"] as const) {
    await same(await f.get(`/reference-data/bank/${f.alpha.id}`, who), `REFW_ACCESS ${who} entry page`);
    await same(await f.get("/reference-data/bank", who), `REFW_ACCESS ${who} list`);
    await same(await f.post("/reference-data/bank/preview", who, { action: "remove", id: f.alpha.id }), `REFW_ACCESS ${who} preview`);
    await same(await f.post("/reference-data/bank/confirm", who, { action: "remove", id: f.alpha.id, seen: f.alpha.updatedAt }), `REFW_ACCESS ${who} confirm`);
  }
  for (const path of ["/reference-data/planets", "/reference-data/bank/not-a-uuid", "/reference-data/bank/00000000-0000-4000-8000-000000000000", `/reference-data/country/${f.alpha.id}`]) {
    await same(await f.get(path, "staff"), `REFW_ACCESS ${path}`);
  }
  await same(await f.post("/reference-data/bank/preview", "staff", { action: "remove", id: "00000000-0000-4000-8000-000000000000" }), "REFW_ACCESS preview of an unknown entry");
  assert.equal((await f.post("/reference-data/bank/confirm", undefined, { action: "add", name: "X", code: "" })).status, 401, "REFW_ACCESS no session is 401");
  assert.equal(f.writes.length, 0, "REFW_ACCESS refusals write nothing");
});

test("REFW_GUARDS same origin first, exact form keys, the catalogue's own rules, and safe failures", async (t) => {
  const f = await fixture(t);
  for (const headers of [{ origin: "https://elsewhere.invalid" }, { "sec-fetch-site": "cross-site" }] as Record<string, string>[]) {
    for (const step of ["preview", "confirm"]) assert.equal((await f.post(`/reference-data/bank/${step}`, "staff", { action: "add", name: "X", code: "" }, headers)).status, 403, `REFW_GUARDS ${step} ${JSON.stringify(headers)}`);
  }
  assert.equal(f.opens(), 0, "REFW_GUARDS origin is checked before any context is opened");
  const invalid = async (form: Record<string, string> | string, step = "preview", headers: Record<string, string> = {}) =>
    assert.equal((await f.post(`/reference-data/bank/${step}`, "staff", form, headers)).status, 400, `REFW_GUARDS ${step} ${JSON.stringify(form)}`);
  await invalid({ action: "add", name: "X", code: "", extra: "1" });
  await invalid("action=add&name=X&name=Y&code=");
  await invalid({ action: "rename", name: "X", code: "" });
  await invalid({ action: "change", name: "X", code: "" });
  await invalid({ action: "change", id: f.alpha.id, name: "X", code: "", seen: f.alpha.updatedAt });
  await invalid({ action: "remove", id: "not-a-uuid" });
  await invalid({ action: "add", name: "X", code: "" }, "preview", { "content-type": "text/plain" });
  await invalid("action=add&name=" + "x".repeat(9000) + "&code=");
  // Confirm takes the signed review alone: the old client fields, extra keys or two reviews are refused.
  const reviewed = await (await f.post("/reference-data/bank/preview", "staff", { action: "add", name: "X", code: "" })).text();
  await invalid({ action: "add", name: "X", code: "" }, "confirm");
  await invalid({ action: "remove", id: f.alpha.id, seen: f.alpha.updatedAt }, "confirm");
  await invalid({ ...confirmForm(reviewed), name: "Y" }, "confirm");
  await invalid(`intent=${confirmForm(reviewed).intent}&intent=${confirmForm(reviewed).intent}`, "confirm");
  await invalid(confirmForm(reviewed), "confirm", { "content-type": "text/plain" });
  // A character split across two body chunks is read whole.
  const raw = Buffer.from("action=add&code=&name=بنك الخليج", "utf8");
  const mid = raw.indexOf(Buffer.from("ب", "utf8")) + 1;
  const chunked = await fetch(`${f.base}/reference-data/bank/preview`, { method: "POST", duplex: "half", redirect: "manual",
    headers: { accept: "text/html", origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded", cookie: `__Host-studenthub_session=${sessions.staff}` },
    body: new ReadableStream({ async start(controller) { controller.enqueue(raw.subarray(0, mid)); await new Promise((r) => setTimeout(r, 20)); controller.enqueue(raw.subarray(mid)); controller.close(); } }) } as RequestInit);
  assert.equal(chunked.status, 200, "REFW_GUARDS a body split inside a character is read");
  assert.ok((await chunked.text()).includes("<td>بنك الخليج</td>"), "REFW_GUARDS the split character is read whole");
  const name = await f.post("/reference-data/bank/preview", "staff", { action: "add", name: "   ", code: "" });
  assert.equal(name.status, 400, "REFW_GUARDS an empty name is refused");
  assert.match(await name.text(), /A name is 1 to 160 characters/);
  const code = await f.post("/reference-data/bank/preview", "staff", { action: "add", name: "X", code: "no spaces" });
  assert.match(await code.text(), /A code is 1 to 32 letters/, "REFW_GUARDS a bad code is refused with the rule");
  assert.equal((await fetch(`${f.base}/reference-data/bank/preview?x=1`, { method: "POST", headers: { origin: ORIGIN, cookie: `__Host-studenthub_session=${sessions.staff}`, "content-type": "application/x-www-form-urlencoded" }, body: "action=add&name=X&code=" })).status, 400, "REFW_GUARDS a query is refused");
  assert.equal(f.writes.length, 0, "REFW_GUARDS refused forms write nothing");

  const off = await fixture(t, { writes: false });
  assert.equal((await off.post("/reference-data/bank/preview", "staff", { action: "add", name: "X", code: "" })).status, 503, "REFW_GUARDS no signing key is 503");
  assert.equal((await off.post("/reference-data/bank/confirm", "staff", confirmForm(reviewed))).status, 503, "REFW_GUARDS no signing key confirms nothing");
  assert.equal(off.attempts.length, 0, "REFW_GUARDS no signing key writes nothing");
  const broken = await fixture(t, { writeThrows: true });
  const brokenReview = await (await broken.post("/reference-data/bank/preview", "staff", { action: "add", name: "X", code: "" })).text();
  const failed = await broken.post("/reference-data/bank/confirm", "staff", confirmForm(brokenReview));
  assert.equal(failed.status, 503, "REFW_GUARDS a failing write is 503");
  assert.doesNotMatch(await failed.text(), /private/, "REFW_GUARDS no internal detail");
});


test("REFW_BINDING confirm writes only the review the server signed for this person, role, session and catalogue, before it expires", async (t) => {
  let now = Date.parse("2026-12-02T09:00:00.000Z");
  const f = await fixture(t, { now: () => new Date(now) });
  const review = await (await f.post("/reference-data/bank/preview", "staff", { action: "change", id: f.alpha.id, name: "Mine", code: "ALP" })).text();
  const refused = async (response: Response, message: string) => {
    assert.equal(response.status, 400, `${message} status`);
    assert.match(await response.text(), /This review has expired or was not made by you here\./, `${message} says why`);
  };
  await refused(await f.post("/reference-data/bank/confirm", "staff", { intent: tampered(review, { name: "Changed after review" }) }), "REFW_BINDING a changed value");
  await refused(await f.post("/reference-data/bank/confirm", "staff", { intent: tampered(review, { seen: "2000-01-01T00:00:00.000Z" }) }), "REFW_BINDING a changed version");
  await refused(await f.post("/reference-data/bank/confirm", "staff", { intent: tampered(review, { action: "remove" }) }), "REFW_BINDING a changed operation");
  await refused(await f.post("/reference-data/bank/confirm", "staff", { intent: `${confirmForm(review).intent!.split(".")[0]}.` }), "REFW_BINDING an unsigned review");
  await refused(await f.post("/reference-data/bank/confirm", "colleague", confirmForm(review)), "REFW_BINDING another staff member");
  await refused(await f.post("/reference-data/bank/confirm", "admin", confirmForm(review)), "REFW_BINDING another operator");
  await refused(await f.post("/reference-data/bank/confirm", undefined, confirmForm(review), { cookie: `__Host-studenthub_session=${OTHER_STAFF_SESSION}` }), "REFW_BINDING another session of the same person");
  await refused(await f.post("/reference-data/country/confirm", "staff", confirmForm(review)), "REFW_BINDING another catalogue");
  // The person is part of the binding in its own right: the same session now answering for another staff member is refused.
  await f.rig.sessions.put({ id: sessions.staff, personId: "colleague" });
  await refused(await f.post("/reference-data/bank/confirm", "staff", confirmForm(review)), "REFW_BINDING the review's session now held by another person");
  await f.rig.sessions.put({ id: sessions.staff, personId: "staff" });
  const late = await (await f.post("/reference-data/bank/preview", "staff", { action: "change", id: f.alpha.id, name: "Late", code: "ALP" })).text();
  now += 15 * 60 * 1000;
  await refused(await f.post("/reference-data/bank/confirm", "staff", confirmForm(late)), "REFW_BINDING an expired review");
  assert.equal(f.attempts.length, 0, "REFW_BINDING a refused review reaches no catalogue write");
  now -= 60 * 1000;
  const fresh = await f.post("/reference-data/bank/confirm", "staff", confirmForm(review));
  assert.equal(fresh.status, 303, "REFW_BINDING the signed review itself, within its time, is written");
  assert.equal((await f.catalogue.resolveHistorical("bank", f.alpha.id))?.name, "Mine", "REFW_BINDING exactly the reviewed value is stored");
});

test("REFW_RACE two operators confirming changes to one entry: one is written and the other writes nothing", async (t) => {
  const f = await fixture(t);
  const mine = await (await f.post("/reference-data/bank/preview", "staff", { action: "change", id: f.alpha.id, name: "Staff's name", code: "ALP" })).text();
  const theirs = await (await f.post("/reference-data/bank/preview", "admin", { action: "change", id: f.alpha.id, name: "Admin's name", code: "ALP" })).text();
  const both = await Promise.all([f.post("/reference-data/bank/confirm", "staff", confirmForm(mine)), f.post("/reference-data/bank/confirm", "admin", confirmForm(theirs))]);
  assert.deepEqual(both.map((r) => r.status).sort(), [303, 409], "REFW_RACE one confirm wins and the other is refused");
  assert.equal(f.writes.length, 1, "REFW_RACE only one change is written");
  const winner = both[0]!.status === 303 ? "Staff's name" : "Admin's name";
  assert.equal((await f.catalogue.resolveHistorical("bank", f.alpha.id))?.name, winner, "REFW_RACE the stored name is the one confirm that was written");

  // Another writer lands after the review and just before this confirm's write: the write itself refuses.
  const current = (await f.catalogue.resolveHistorical("bank", f.alpha.id))!;
  const removal = await (await f.post("/reference-data/bank/preview", "staff", { action: "remove", id: f.alpha.id })).text();
  const change = await (await f.post("/reference-data/bank/preview", "staff", { action: "change", id: f.alpha.id, name: "Late change", code: "ALP" })).text();
  f.hooks.beforeWrite = async () => { await f.catalogue.update(seed, "bank", f.alpha.id, { name: "Landed between", code: "ALP" }); };
  const late = await f.post("/reference-data/bank/confirm", "staff", confirmForm(change));
  assert.equal(late.status, 409, "REFW_RACE a change whose version moved just before its write is refused");
  assert.match(await late.text(), /The entry changed while you were reviewing\./);
  assert.equal((await f.catalogue.resolveHistorical("bank", f.alpha.id))?.name, "Landed between", "REFW_RACE the write that landed first stays");
  f.hooks.beforeWrite = async () => { await f.catalogue.update(seed, "bank", f.alpha.id, { name: "Landed again", code: "ALP" }); };
  const gone = await f.post("/reference-data/bank/confirm", "staff", confirmForm(removal));
  assert.equal(gone.status, 409, "REFW_RACE a removal whose version moved just before its write is refused");
  assert.equal((await f.catalogue.resolveHistorical("bank", f.alpha.id))?.status, "active", "REFW_RACE the entry is not removed");
  assert.notEqual(current.updatedAt, (await f.catalogue.resolveHistorical("bank", f.alpha.id))?.updatedAt);
});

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
const sessions = { staff: "s".repeat(43), admin: "a".repeat(43), owner: "o".repeat(43), recruiter: "r".repeat(43), local: "l".repeat(43), none: "n".repeat(43) };
type Who = keyof typeof sessions;
const seed = { principalRef: "seed", orgId: "root", role: "staff" as const };

async function fixture(t: TestContext, options: { writes?: boolean; writeThrows?: boolean } = {}) {
  const rig = createSyntheticLoginRig(createLoginApplication);
  for (const [personId, id] of Object.entries(sessions)) await rig.sessions.put({ id, personId });
  const authz = new InMemoryAuthzStore({ principals: Object.keys(sessions).map((id) => ({ id, pbuuids: [`${id}@example.invalid`] })), organizations: [{ id: "root", name: "StudentHub" }, { id: "org-a", name: "A", parentOrgId: "root" }] });
  await authz.grantMany("staff", [{ orgId: "root", role: "staff", scope: "subtree" }]);
  // Admin also holds staff, listed first: the write must still be made as admin.
  await authz.grantMany("admin", [{ orgId: "root", role: "staff", scope: "subtree" }, { orgId: "root", role: "admin", scope: "subtree" }]);
  await authz.grantMany("owner", [{ orgId: "org-a", role: "org-owner" }]);
  await authz.grantMany("recruiter", [{ orgId: "org-a", role: "recruiter" }]);
  await authz.grantMany("local", [{ orgId: "org-a", role: "staff" }]);
  let clock = Date.parse("2026-11-28T09:00:00.000Z");
  const catalogue = new ReferenceCatalogue(new InMemoryCatalogueStore(), () => new Date(clock += 1000));
  const alpha = await catalogue.create(seed, "bank", { name: "Alpha", code: "ALP" });
  await catalogue.create(seed, "bank", { name: "Beta" });
  const writes: { kind: string; actor: CatalogueActor; args: unknown[] }[] = [];
  for (const kind of ["create", "update", "remove"] as const) {
    const original = (catalogue[kind] as (...args: unknown[]) => Promise<unknown>).bind(catalogue);
    (catalogue as unknown as Record<string, unknown>)[kind] = async (actor: CatalogueActor, ...args: unknown[]) => {
      writes.push({ kind, actor, args });
      if (options.writeThrows) throw new Error("private catalogue detail");
      return original(actor, ...args);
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
  const login = { ...rig.app, navigation, web: { origin: ORIGIN, returnTo: `${ORIGIN}/` }, ...(options.writes === false ? {} : { referenceData: { sessions: rig.sessions } }) } as never;
  const server = createGatewayServer(undefined, undefined, undefined, login, null, undefined, undefined, catalogue);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const get = (path: string, who?: Who) => fetch(base + path, { redirect: "manual", headers: { accept: "text/html", ...(who ? { cookie: `__Host-studenthub_session=${sessions[who]}` } : {}) } });
  const post = (path: string, who: Who | undefined, form: Record<string, string> | string, headers: Record<string, string> = {}) => fetch(base + path, { method: "POST", redirect: "manual",
    body: typeof form === "string" ? form : new URLSearchParams(form).toString(),
    headers: { accept: "text/html", origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded", ...(who ? { cookie: `__Host-studenthub_session=${sessions[who]}` } : {}), ...headers } });
  return { base, get, post, catalogue, alpha, writes, opens: () => opens, unknownPath: async () => (await get("/no-such-page", "staff")).text() };
}
/** The hidden fields of the review's confirm form, as the browser would send them. */
const confirmForm = (html: string) => Object.fromEntries([...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((m) => [m[1]!, m[2]!.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")]));
const ref = (id: string) => createHash("sha256").update(id).digest("hex");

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
  assert.deepEqual(confirmForm(reviewed), { action: "add", name: "Gulf Bank", code: "GB-1" }, "REFW_FLOW confirm carries what was reviewed");
  const added = await f.post("/reference-data/bank/confirm", "staff", confirmForm(reviewed));
  assert.equal(added.status, 303, "REFW_FLOW add confirm redirects");
  assert.equal(added.headers.get("location"), "/reference-data/bank");
  assert.deepEqual(f.writes.map((w) => [w.kind, w.actor, w.args]), [["create", { principalRef: ref("staff"), orgId: "root", role: "staff" }, ["bank", { name: "Gulf Bank", code: "GB-1" }]]], "REFW_FLOW one create, as the operator");

  const change = await (await f.post("/reference-data/bank/preview", "admin", { action: "change", id: f.alpha.id, name: "Alpha Bank", code: "" })).text();
  assert.ok(change.includes("<tbody><tr><th scope=\"row\">Name</th><td>Alpha</td><td>Alpha Bank</td></tr><tr><th scope=\"row\">Code</th><td>ALP</td><td>None</td></tr></tbody>"), "REFW_FLOW change review shows now and after; an empty code clears it");
  const changed = await f.post("/reference-data/bank/confirm", "admin", confirmForm(change));
  assert.equal(changed.status, 303, "REFW_FLOW change confirm redirects");
  assert.equal(changed.headers.get("location"), `/reference-data/bank/${f.alpha.id}`);
  assert.deepEqual(f.writes.at(-1)!.actor.role, "admin", "REFW_FLOW admin writes as admin");
  assert.deepEqual(await f.catalogue.resolveHistorical("bank", f.alpha.id).then((i) => [i?.name, i?.code]), ["Alpha Bank", undefined], "REFW_FLOW the change is stored");

  const removal = await (await f.post("/reference-data/bank/preview", "staff", { action: "remove", id: f.alpha.id })).text();
  assert.match(removal, /Remove <strong>Alpha Bank<\/strong> \(code None\) from Banks\./, "REFW_FLOW removal review names the entry");
  const removed = await f.post("/reference-data/bank/confirm", "staff", confirmForm(removal));
  assert.equal(removed.status, 303, "REFW_FLOW remove confirm redirects");
  assert.equal(removed.headers.get("location"), "/reference-data/bank");
  assert.deepEqual(f.writes.map((w) => w.kind), ["create", "update", "remove"], "REFW_FLOW one write per confirm");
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
  const removal = await (await f.post("/reference-data/bank/preview", "staff", { action: "remove", id: f.alpha.id })).text();
  assert.equal((await f.post("/reference-data/bank/confirm", "staff", confirmForm(removal))).status, 303);
  const replay = await f.post("/reference-data/bank/confirm", "staff", confirmForm(removal));
  assert.equal(replay.status, 409, "REFW_CONFLICT a replayed removal is refused");
  assert.equal(f.writes.filter((w) => w.kind === "remove").length, 1, "REFW_CONFLICT a replay writes nothing");
  const duplicate = await f.post("/reference-data/bank/confirm", "staff", { action: "add", name: "beta", code: "" });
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
  const invalid = async (form: Record<string, string> | string, step = "confirm", headers: Record<string, string> = {}) =>
    assert.equal((await f.post(`/reference-data/bank/${step}`, "staff", form, headers)).status, 400, `REFW_GUARDS ${step} ${JSON.stringify(form)}`);
  await invalid({ action: "add", name: "X", code: "", extra: "1" });
  await invalid("action=add&name=X&name=Y&code=");
  await invalid({ action: "rename", name: "X", code: "" });
  await invalid({ action: "change", id: f.alpha.id, name: "X", code: "" });
  await invalid({ action: "change", id: f.alpha.id, name: "X", code: "", seen: f.alpha.updatedAt }, "preview");
  await invalid({ action: "remove", id: "not-a-uuid", seen: f.alpha.updatedAt });
  await invalid({ action: "add", name: "X", code: "" }, "confirm", { "content-type": "text/plain" });
  await invalid("action=add&name=" + "x".repeat(9000) + "&code=");
  const name = await f.post("/reference-data/bank/preview", "staff", { action: "add", name: "   ", code: "" });
  assert.equal(name.status, 400, "REFW_GUARDS an empty name is refused");
  assert.match(await name.text(), /A name is 1 to 160 characters/);
  const code = await f.post("/reference-data/bank/preview", "staff", { action: "add", name: "X", code: "no spaces" });
  assert.match(await code.text(), /A code is 1 to 32 letters/, "REFW_GUARDS a bad code is refused with the rule");
  assert.equal((await fetch(`${f.base}/reference-data/bank/preview?x=1`, { method: "POST", headers: { origin: ORIGIN, cookie: `__Host-studenthub_session=${sessions.staff}`, "content-type": "application/x-www-form-urlencoded" }, body: "action=add&name=X&code=" })).status, 400, "REFW_GUARDS a query is refused");
  assert.equal(f.writes.length, 0, "REFW_GUARDS refused forms write nothing");

  const off = await fixture(t, { writes: false });
  assert.equal((await off.post("/reference-data/bank/preview", "staff", { action: "add", name: "X", code: "" })).status, 503, "REFW_GUARDS no write port is 503");
  const broken = await fixture(t, { writeThrows: true });
  const failed = await broken.post("/reference-data/bank/confirm", "staff", { action: "add", name: "X", code: "" });
  assert.equal(failed.status, 503, "REFW_GUARDS a failing write is 503");
  assert.doesNotMatch(await failed.text(), /private/, "REFW_GUARDS no internal detail");
});


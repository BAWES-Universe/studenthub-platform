import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { LoginSession, SessionStore } from "@studenthub/login-contract";
import { InMemoryProfileRecordStore, InMemoryReferenceResolver, ProfileRecords } from "@studenthub/profile-records";
import { createGatewayServer } from "../src/index.js";

const SESSION = "d".repeat(43), OTHER = "o".repeat(43);
const UNIVERSITY = "11111111-1111-4111-8111-111111111111";
const DEGREE = "22222222-2222-4222-8222-222222222222";
const MAJOR = "33333333-3333-4333-8333-333333333333";
class Sessions implements SessionStore {
  async put(_record: LoginSession): Promise<void> {}
  async get(id: string): Promise<LoginSession | undefined> { return id === SESSION ? { id, personId: "mine" } : id === OTHER ? { id, personId: "other" } : undefined; }
  async delete(_id: string): Promise<void> {}
}
const cookie = (id = SESSION) => ({ cookie: `__Host-studenthub_session=${id}` });

async function rig(context: TestContext, configured = true) {
  const store = new InMemoryProfileRecordStore(), references = new InMemoryReferenceResolver();
  for (const [type, id] of [["university", UNIVERSITY], ["degree", DEGREE], ["major", MAJOR]] as const) references.set(type, id);
  const service = new ProfileRecords(store, references, () => new Date("2026-11-20T10:11:12.000Z"));
  const calls: string[] = [];
  const holder = { origin: "" };
  const runtime = { service, sessions: new Sessions(), get origin() { return holder.origin; }, options: async (type: "university" | "degree" | "major") => {
    calls.push(type); return [{ id: type === "university" ? UNIVERSITY : type === "degree" ? DEGREE : MAJOR, name: `${type} catalogue name` }];
  } };
  const server = createGatewayServer(undefined, undefined, undefined, undefined, null, undefined, undefined, undefined, configured ? runtime : undefined);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== "string");
  holder.origin = `http://127.0.0.1:${address.port}`;
  return { origin: holder.origin, service, runtime, calls, store };
}

test("RECORDDET_SHOW renders each owned record read-only with escaped labelled values", async (context) => {
  const { origin, service, calls } = await rig(context);
  const education = await service.create("mine", "education", { educationType: "standard", universityId: UNIVERSITY, degreeId: DEGREE, majorId: MAJOR, graduationYear: 2028, currentlyStudying: true });
  const experience = await service.create("mine", "experience", { title: "Dev <lead>", employer: "A & B", startYear: 2020 });
  const skill = await service.create("mine", "skill", { name: "TypeScript <script>" });
  const link = await service.create("mine", "link", { title: "My <site>", url: "https://example.test/a?x=1&y=2" });
  const custom = await service.create("mine", "education", { educationType: "custom_university", institutionName: "Custom <school>", customMajor: "Art & Design", graduationYear: 2020, currentlyStudying: false });
  const removed = await service.create("mine", "experience", { title: "Former role", employer: "Old place", startYear: 2018, endYear: 2019 });
  await service.remove("mine", "experience", removed.id);
  for (const record of [education, experience, skill, link]) {
    const response = await fetch(`${origin}/profile/background/${record.kind}/${record.id}`, { headers: cookie() });
    assert.equal(response.status, 200); const html = await response.text();
    assert.match(html, new RegExp(`href="/profile/background#${record.kind}"`), "RECORDDET_SHOW back link");
    assert.match(html, new RegExp(`<div class="eyebrow">${record.kind === "skill" ? "Skills" : record.kind[0]!.toUpperCase() + record.kind.slice(1) + (record.kind === "link" ? "s" : "")}</div>`), "RECORDDET_SHOW kind title eyebrow");
    assert.match(html, /Created/); assert.match(html, /Updated/); assert.match(html, /Active/);
    assert.doesNotMatch(html, /<form[^>]+\/profile\/background\/(education|experience|skill|link)/, "RECORDDET_SHOW no record form");
  }
  assert.deepEqual(calls, ["university", "degree", "major"], "RECORDDET_SHOW education catalogue reads once each");
  const educationHtml = await (await fetch(`${origin}/profile/background/education/${education.id}`, { headers: cookie() })).text();
  for (const id of [UNIVERSITY, DEGREE, MAJOR]) assert.ok(!educationHtml.includes(id), "RECORDDET_SHOW no raw catalogue id");
  for (const name of ["university catalogue name", "degree catalogue name", "major catalogue name"]) assert.match(educationHtml, new RegExp(name), "RECORDDET_SHOW catalogue name");
  const customResponse = await fetch(`${origin}/profile/background/education/${custom.id}`, { headers: cookie() }); assert.equal(customResponse.status, 200);
  const customHtml = await customResponse.text();
  assert.ok(customHtml.includes("Custom &lt;school&gt;") && customHtml.includes("Art &amp; Design"), "RECORDDET_SHOW typed education escaped");
  const removedResponse = await fetch(`${origin}/profile/background/experience/${removed.id}`, { headers: cookie() }); assert.equal(removedResponse.status, 200);
  const removedHtml = await removedResponse.text();
  assert.match(removedHtml, /<dt>State<\/dt><dd>Removed<\/dd>/); assert.match(removedHtml, /<dt>Removed<\/dt><dd>2026-11-20T10:11:12.000Z<\/dd>/, "RECORDDET_SHOW removed date");
  assert.ok((await (await fetch(`${origin}/profile/background/skill/${skill.id}`, { headers: cookie() })).text()).includes("&lt;script&gt;"), "RECORDDET_SHOW field escaped");
  const linkHtml = await (await fetch(`${origin}/profile/background/link/${link.id}`, { headers: cookie() })).text();
  assert.ok(linkHtml.includes("https://example.test/a?x=1&amp;y=2"), "RECORDDET_SHOW escaped URL text");
  assert.doesNotMatch(linkHtml, /href="https:\/\/example\.test/, "RECORDDET_SHOW URL is not a link");
  assert.ok((await (await fetch(`${origin}/profile/background/experience/${experience.id}`, { headers: cookie() })).text()).includes("Dev &lt;lead&gt;"));
});

test("RECORDDET_INHERITS selects exact owned kind and id from one background read", async (context) => {
  const { origin, service, runtime, calls, store } = await rig(context);
  await service.create("mine", "skill", { name: "First" });
  await service.create("mine", "skill", { name: "Wanted" });
  // background() has an id tie-breaker when records share a timestamp. Select
  // the second returned row so the first-record mutant is deterministic.
  const ordered = (await service.background("mine")).skill;
  const first = ordered[0]!;
  const wanted = ordered[1]!;
  const foreign = await service.create("other", "skill", { name: "Foreign" });
  const education = await service.create("mine", "education", { educationType: "standard", universityId: UNIVERSITY, degreeId: DEGREE, majorId: MAJOR, currentlyStudying: false });
  const original = service.background.bind(service); let reads = 0;
  service.background = async (owner) => { reads++; return original(owner); };
  const writes = { create: 0, update: 0, remove: 0, restore: 0, replaceSkills: 0 };
  for (const name of Object.keys(writes) as (keyof typeof writes)[]) {
    const method = service[name].bind(service) as (...args: unknown[]) => Promise<unknown>;
    (service[name] as unknown) = async (...args: unknown[]) => { writes[name]++; return method(...args); };
  }
  const ok = await fetch(`${origin}/profile/background/skill/${wanted.id}`, { headers: cookie() });
  assert.match(await ok.text(), new RegExp(String(wanted.fields.name)), "RECORDDET_INHERITS requested record"); assert.equal(reads, 1, "RECORDDET_INHERITS one background read");
  assert.deepEqual(calls, [], "RECORDDET_INHERITS no options for skill");
  const baseline = await fetch(`${origin}/profile/background/nope/${first.id}`, { headers: cookie() }); const denied = await baseline.text();
  assert.equal(reads, 1, "RECORDDET_INHERITS unknown kind does not read");
  for (const path of [`skill/${foreign.id}`, `experience/${wanted.id}`, "skill/not-an-id", `skill/00000000-0000-4000-8000-000000000000`, `skill/${wanted.id}/x`]) {
    const response = await fetch(`${origin}/profile/background/${path}`, { headers: cookie() }); assert.equal(response.status, 404); assert.equal(await response.text(), denied, "RECORDDET_INHERITS identical denied page");
  }
  const attempts: string[] = []; runtime.options = async (type) => { attempts.push(type); throw new Error("catalogue down"); };
  const fallback = await (await fetch(`${origin}/profile/background/education/${education.id}`, { headers: cookie() })).text();
  assert.match(fallback, /Listed university/); for (const id of [UNIVERSITY, DEGREE, MAJOR]) assert.ok(!fallback.includes(id), "RECORDDET_INHERITS failed catalogue hides id");
  assert.deepEqual(attempts, ["university", "degree", "major"], "RECORDDET_INHERITS education options once each");
  assert.deepEqual(writes, { create: 0, update: 0, remove: 0, restore: 0, replaceSkills: 0 }, "RECORDDET_INHERITS no write methods");
  assert.equal(store.auditLog.length, 4, "RECORDDET_INHERITS detail reads add no audit");
});

test("RECORDDET_READONLY detail is GET HTML only and existing APIs stay unchanged", async (context) => {
  const { origin, service } = await rig(context); const record = await service.create("mine", "skill", { name: "Read only" });
  assert.equal((await fetch(`${origin}/profile/background/skill/${record.id}`, { method: "POST", headers: cookie(), redirect: "manual" })).status, 403);
  assert.equal((await fetch(`${origin}/profile/background/skill/${record.id}`, { method: "POST", headers: { ...cookie(), origin }, redirect: "manual" })).status, 404, "RECORDDET_READONLY same-origin non-GET unchanged");
  assert.equal((await fetch(`${origin}/profile/records/skill/${record.id}`, { headers: cookie() })).status, 404);
});

test("RECORDDET_DENY signed out matches the background page", async (context) => {
  const { origin } = await rig(context); const detail = await fetch(`${origin}/profile/background/skill/00000000-0000-4000-8000-000000000000`), page = await fetch(`${origin}/profile/background`);
  assert.equal(detail.status, 401); assert.equal(await detail.text(), await page.text());
});

test("RECORDDET_PASSTHROUGH background page and deeper paths preserve behavior", async (context) => {
  const { origin, service } = await rig(context); for (const query of ["", "?saved=skill", "?removed=skill", "?restored=skill", "?error=x"]) assert.equal((await fetch(`${origin}/profile/background${query}`, { headers: cookie() })).status, 200);
  const form = { ...cookie(), origin, "content-type": "application/x-www-form-urlencoded" };
  assert.equal((await fetch(`${origin}/profile/background/skill`, { method: "POST", headers: form, body: "name=Pass", redirect: "manual" })).status, 303);
  const record = (await service.background("mine")).skill[0]!;
  assert.equal((await fetch(`${origin}/profile/background/skill/${record.id}/remove`, { method: "POST", headers: form, body: "", redirect: "manual" })).status, 303);
  assert.equal((await fetch(`${origin}/profile/background/skill/${record.id}/restore`, { method: "POST", headers: form, body: "", redirect: "manual" })).status, 303);
  assert.equal((await fetch(`${origin}/profile/records`, { headers: cookie() })).status, 200);
  assert.equal((await fetch(`${origin}/profile/background/skill/00000000-0000-4000-8000-000000000000/x`, { headers: cookie() })).status, 404);
});

test("RECORDDET_UNAVAILABLE failures and missing runtime match background unavailable", async (context) => {
  const configured = await rig(context); configured.service.background = async () => { throw new Error("down"); };
  const response = await fetch(`${configured.origin}/profile/background/skill/00000000-0000-4000-8000-000000000000`, { headers: cookie() }); assert.equal(response.status, 503, "RECORDDET_UNAVAILABLE thrown background is 503"); assert.match(await response.text(), /Try again/);
  const sessionFailure = await rig(context); sessionFailure.runtime.sessions.get = async () => { throw new Error("sessions down"); };
  const failedSession = await fetch(`${sessionFailure.origin}/profile/background/skill/00000000-0000-4000-8000-000000000000`, { headers: cookie() });
  assert.equal(failedSession.status, 503); assert.match(await failedSession.text(), /Try again/, "RECORDDET_UNAVAILABLE session failure");
  const absent = await rig(context, false); const detail = await fetch(`${absent.origin}/profile/background/skill/00000000-0000-4000-8000-000000000000`, { headers: cookie() }); const page = await fetch(`${absent.origin}/profile/background`, { headers: cookie() });
  assert.equal(detail.status, 503); assert.equal(await detail.text(), await page.text(), "RECORDDET_UNAVAILABLE missing runtime same page");
});

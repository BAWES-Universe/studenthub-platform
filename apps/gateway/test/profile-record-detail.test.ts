import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { LoginSession, SessionStore } from "@studenthub/login-contract";
import { InMemoryProfileRecordStore, InMemoryReferenceResolver, ProfileRecordError, ProfileRecords, type ProfileRecordKind } from "@studenthub/profile-records";
import { createGatewayServer } from "../src/index.js";

const P = "p".repeat(43), Q = "q".repeat(43);
class Sessions implements SessionStore {
  async put(_record: LoginSession): Promise<void> {}
  async get(id: string): Promise<LoginSession | undefined> { return id === P ? { id, personId: "person-p" } : id === Q ? { id, personId: "person-q" } : undefined; }
  async delete(_id: string): Promise<void> {}
}
const cookie = (id = P) => ({ cookie: `__Host-studenthub_session=${id}` });

async function listen(context: TestContext, runtime?: object) {
  const server = createGatewayServer(undefined, undefined, undefined, undefined, null, undefined, undefined, undefined, runtime as never);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

async function rig(context: TestContext) {
  const store = new InMemoryProfileRecordStore();
  const service = new ProfileRecords(store, new InMemoryReferenceResolver(), () => new Date("2026-11-02T03:04:05.000Z"));
  const calls = { background: 0, create: 0, update: 0, remove: 0, restore: 0, replaceSkills: 0, options: 0 };
  const background = service.background.bind(service);
  service.background = async (...args) => { calls.background++; return background(...args); };
  for (const name of ["create", "update", "remove", "restore", "replaceSkills"] as const) {
    const original = service[name].bind(service) as (...args: never[]) => Promise<never>;
    (service[name] as unknown as (...args: never[]) => Promise<never>) = async (...args) => { calls[name]++; return original(...args); };
  }
  const holder = { origin: "" };
  const sessions = new Sessions();
  const runtime = { service, sessions, get origin() { return holder.origin; }, options: async () => { calls.options++; return []; } };
  holder.origin = await listen(context, runtime);
  return { origin: holder.origin, service, store, calls, sessions };
}

const inputs: Record<ProfileRecordKind, Record<string, unknown>> = {
  education: { educationType: "custom_university", institutionName: "College & Academy", customMajor: "Art & Design", graduationYear: 2027, currentlyStudying: false },
  experience: { title: "Lead & Builder", employer: "Tea & Co", startYear: 2020, endYear: 2024 },
  skill: { name: "Research & design" },
  link: { title: "Work & notes", url: "https://example.com/a?x=1&y=2" },
};

test("RECORDDET_SHOW each active or removed kind renders escaped labelled fields, state, dates and back link", async (context) => {
  const { origin, service } = await rig(context);
  for (const kind of ["education", "experience", "skill", "link"] as const) {
    const record = await service.create("person-p", kind, inputs[kind]);
    if (kind === "experience" || kind === "link") await service.remove("person-p", kind, record.id);
    const response = await fetch(`${origin}/profile/background/${kind}/${record.id}`, { headers: cookie() });
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, new RegExp(`<div class="eyebrow">${kind === "skill" ? "Skills" : kind === "link" ? "Links" : kind[0]!.toUpperCase() + kind.slice(1)}</div>`));
    for (const label of kind === "education" ? ["University", "Major", "Graduation year"] : kind === "experience" ? ["Role", "Employer", "Start year", "End year"] : kind === "skill" ? ["Skill"] : ["Title", "Web address"]) assert.match(html, new RegExp(`<dt>${label}</dt>`));
    assert.match(html, /<dt>Created<\/dt><dd>2026-11-02T03:04:05.000Z<\/dd>/);
    assert.match(html, new RegExp(`<dt>State</dt><dd>${kind === "experience" || kind === "link" ? "Removed" : "Active"}</dd>`));
    assert.match(html, new RegExp(`href="/profile/background#${kind}"`));
    assert.doesNotMatch(html, /<form|<button/);
    assert.match(html, /&amp;/, "RECORDDET_SHOW record fields are escaped");
    if (kind === "link") {
      assert.match(html, /<dt>Web address<\/dt><dd>https:\/\/example.com\/a\?x=1&amp;y=2<\/dd>/, "RECORDDET_SHOW URL is text, not a link");
      assert.doesNotMatch(html, /href="https:\/\/example.com/, "RECORDDET_SHOW URL is text, not a link");
    }
    if (kind === "experience" || kind === "link") assert.match(html, /<dt>Removed<\/dt>/);
  }
});

test("RECORDDET_READONLY detail is GET-only HTML and leaves forms and JSON routes unchanged", async (context) => {
  const { origin, service, store } = await rig(context);
  const record = await service.create("person-p", "skill", inputs.skill);
  const before = store.auditLog.length;
  const post = await fetch(`${origin}/profile/background/skill/${record.id}`, { method: "POST", headers: { ...cookie(), origin }, redirect: "manual" });
  assert.equal(post.status, 404);
  assert.equal(store.auditLog.length, before);
  assert.equal((await fetch(`${origin}/profile/records/skill/${record.id}`, { headers: cookie() })).status, 404);
});

test("RECORDDET_INHERITS selects only the requested owned kind and id from one background read", async (context) => {
  const { origin, service, calls, store } = await rig(context);
  const own = await service.create("person-p", "skill", { name: "Owned" });
  const otherKind = await service.create("person-p", "link", inputs.link);
  const otherPerson = await service.create("person-q", "skill", { name: "Private other person" });
  const baseline = await fetch(`${origin}/profile/background/skill/not-a-uuid`, { headers: cookie() });
  assert.equal(baseline.status, 404); const denied = await baseline.text();
  calls.background = 0; const audit = store.auditLog.length;
  const ok = await fetch(`${origin}/profile/background/skill/${own.id}`, { headers: cookie() });
  assert.equal(ok.status, 200); assert.equal(calls.background, 1, "RECORDDET_INHERITS exactly one owned background read");
  for (const path of [`skill/${otherPerson.id}`, `skill/${otherKind.id}`, `skill/00000000-0000-4000-8000-000000000000`, `skill/not-a-uuid`, `unknown/${own.id}`, `skill/${own.id}/x`]) {
    calls.background = 0;
    const response = await fetch(`${origin}/profile/background/${path}`, { headers: cookie() });
    assert.equal(response.status, 404, `RECORDDET_INHERITS refused ${path} is byte-identical`); assert.equal(await response.text(), denied, `RECORDDET_INHERITS refused ${path} is byte-identical`);
    assert.equal(calls.background, path.startsWith("skill/") && path.split("/").length === 2 && !path.endsWith("not-a-uuid") ? 1 : 0);
  }
  assert.equal(store.auditLog.length, audit, "RECORDDET_INHERITS detail never writes");
  assert.deepEqual({ create: calls.create, update: calls.update, remove: calls.remove, restore: calls.restore, replaceSkills: calls.replaceSkills }, { create: 3, update: 0, remove: 0, restore: 0, replaceSkills: 0 });
});

test("RECORDDET_DENY signed-out detail matches the background signed-out page", async (context) => {
  const { origin } = await rig(context);
  const detail = await fetch(`${origin}/profile/background/skill/00000000-0000-4000-8000-000000000000`);
  const page = await fetch(`${origin}/profile/background`);
  assert.equal(detail.status, 401); assert.equal(await detail.text(), await page.text());
});

test("RECORDDET_PASSTHROUGH existing page, mutation, JSON and deeper paths retain their behavior", async (context) => {
  const { origin, service } = await rig(context);
  const record = await service.create("person-p", "skill", inputs.skill);
  for (const query of ["", "?saved=skill", "?removed=skill", "?restored=skill", "?error=x"]) assert.equal((await fetch(`${origin}/profile/background${query}`, { headers: cookie() })).status, 200);
  assert.equal((await fetch(`${origin}/profile/records`, { headers: cookie() })).status, 200);
  assert.equal((await fetch(`${origin}/profile/background/skill/${record.id}/x`, { headers: cookie() })).status, 404);
});

test("RECORDDET_UNAVAILABLE detail maps thrown reads and missing runtime to the background 503 page", async (context) => {
  const { origin, service, calls, sessions } = await rig(context);
  service.background = async () => { calls.background++; throw new Error("private stack canary"); };
  const response = await fetch(`${origin}/profile/background/skill/00000000-0000-4000-8000-000000000000`, { headers: cookie() });
  assert.equal(response.status, 503, "RECORDDET_UNAVAILABLE thrown background is 503");
  assert.doesNotMatch(await response.text(), /private stack canary/);
  service.background = async () => { throw new ProfileRecordError("missing", 404); };
  assert.equal((await fetch(`${origin}/profile/background/skill/00000000-0000-4000-8000-000000000000`, { headers: cookie() })).status, 404);
  sessions.get = async () => { throw new Error("session stack canary"); };
  const sessionFailure = await fetch(`${origin}/profile/background/skill/00000000-0000-4000-8000-000000000000`, { headers: cookie() });
  assert.equal(sessionFailure.status, 503); assert.doesNotMatch(await sessionFailure.text(), /session stack canary/);
  const absent = await listen(context);
  const detail = await fetch(`${absent}/profile/background/skill/00000000-0000-4000-8000-000000000000`, { headers: cookie() });
  const page = await fetch(`${absent}/profile/background`, { headers: cookie() });
  assert.equal(detail.status, 503); assert.equal(await detail.text(), await page.text(), "RECORDDET_UNAVAILABLE missing runtime matches background");
});

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { LoginSession, SessionStore } from "@studenthub/login-contract";
import { InMemoryProfileRecordStore, InMemoryReferenceResolver, ProfileRecords, type ProfileRecordKind } from "@studenthub/profile-records";
import { createGatewayServer } from "../src/index.js";

const SESSION = "d".repeat(43);
class Sessions implements SessionStore {
  fail = false;
  async put(): Promise<void> {}
  async get(id: string): Promise<LoginSession | undefined> { if (this.fail) throw new Error("sessions down"); return id === SESSION ? { id, personId: "person-detail" } : undefined; }
  async delete(): Promise<void> {}
}

async function rig(context: TestContext) {
  const store = new InMemoryProfileRecordStore();
  const service = new ProfileRecords(store, new InMemoryReferenceResolver(), () => new Date("2026-11-02T03:04:05.000Z"));
  const sessions = new Sessions();
  const calls = { background: [] as string[], options: 0, writes: 0 };
  const background = service.background.bind(service);
  service.background = async (owner) => { calls.background.push(owner); return background(owner); };
  for (const name of ["create", "update", "remove", "restore", "replaceSkills"] as const) {
    const original = service[name].bind(service) as (...args: never[]) => Promise<unknown>;
    (service[name] as unknown as (...args: never[]) => Promise<unknown>) = async (...args) => { calls.writes++; return original(...args); };
  }
  const holder = { origin: "" };
  const runtime = { service, sessions, get origin() { return holder.origin; }, options: async () => { calls.options++; return []; } };
  const server = createGatewayServer(undefined, undefined, undefined, undefined, null, undefined, undefined, undefined, runtime);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== "string");
  holder.origin = `http://127.0.0.1:${address.port}`;
  return { origin: holder.origin, service, store, sessions, calls, runtime };
}
const auth = { cookie: `__Host-studenthub_session=${SESSION}` };

test("RECORDDET_SHOW active and removed records render escaped labelled fields and text-only URLs", async (context) => {
  const { origin, service, calls } = await rig(context);
  const inputs = {
    education: { educationType: "custom_university", institutionName: `<Uni & "U">`, customMajor: "Arts <&>", graduationYear: 2028, currentlyStudying: true },
    experience: { title: "Dev <lead>", employer: "A&B", startYear: 2020, endYear: 2025 },
    skill: { name: `TypeScript <script>` },
    link: { title: `Portfolio "main"`, url: "https://example.test/a?x=1&y=2" },
  } as const;
  for (const kind of Object.keys(inputs) as ProfileRecordKind[]) {
    const record = await service.create("person-detail", kind, inputs[kind]);
    calls.background.length = 0; calls.writes = 0; calls.options = 0;
    const response = await fetch(`${origin}/profile/background/${kind}/${record.id}`, { headers: auth });
    const html = await response.text();
    assert.equal(response.status, 200);
    const title = { education: "Education", experience: "Experience", skill: "Skills", link: "Links" }[kind];
    assert.match(html, new RegExp(`class="eyebrow">${title}`));
    assert.match(html, /State<\/dt><dd>Active/);
    assert.match(html, /Created<\/dt><dd>2026-11-02T03:04:05.000Z/);
    assert.match(html, new RegExp(`href="/profile/background#${kind}"`));
    assert.doesNotMatch(html, /<form|<button|<input|<select|<textarea/);
    assert.deepEqual(calls.background, ["person-detail"]);
    assert.equal(calls.options, 0); assert.equal(calls.writes, 0);
    if (kind === "link") {
      assert.match(
        html,
        /Web address<\/dt><dd>https:\/\/example\.test\/a\?x=1&amp;y=2/,
        "RECORDDET_SHOW URL stays text",
      );
      assert.ok(!/href="https:\/\/example\.test/.test(html), "RECORDDET_SHOW URL stays text");
    }
    assert.ok(!/<script>|<Uni|<lead>/.test(html), "RECORDDET_SHOW field text is escaped");
  }
  const removed = await service.create("person-detail", "skill", { name: "Removed & safe" });
  await service.remove("person-detail", "skill", removed.id);
  calls.background.length = 0; calls.writes = 0;
  const html = await (await fetch(`${origin}/profile/background/skill/${removed.id}`, { headers: auth })).text();
  assert.match(html, /State<\/dt><dd>Removed/);
  assert.match(html, /Removed<\/dt><dd>2026-11-02T03:04:05.000Z/);
});

test("RECORDDET_READONLY detail is GET-only and leaves JSON detail behavior unchanged", async (context) => {
  const { origin, service, calls } = await rig(context);
  const record = await service.create("person-detail", "skill", { name: "Read only" }); calls.writes = 0;
  const post = await fetch(`${origin}/profile/background/skill/${record.id}`, { method: "POST", headers: { ...auth, origin }, redirect: "manual" });
  assert.equal(post.status, 404); assert.equal(calls.writes, 0);
  const json = await fetch(`${origin}/profile/records/skill/${record.id}`, { headers: auth });
  assert.equal(json.status, 404); assert.deepEqual(await json.json(), { error: "not_found" });
});

test("RECORDDET_INHERITS selects the exact owned kind and id in memory", async (context) => {
  const { origin, service, calls } = await rig(context);
  await service.create("person-detail", "skill", { name: "SKILL_RECORD_CANARY_A" });
  await service.create("person-detail", "skill", { name: "SKILL_RECORD_CANARY_B" });
  const [first, wanted] = (await service.background("person-detail")).skill;
  assert.ok(first && wanted);
  const otherKind = await service.create("person-detail", "link", { title: "Other", url: "https://example.test/" });
  await service.create("other-person", "skill", { name: "OTHER_PERSON_CANARY" });
  calls.background.length = 0; calls.writes = 0;
  const response = await fetch(`${origin}/profile/background/skill/${wanted.id}`, { headers: auth });
  const html = await response.text();
  assert.match(html, new RegExp(wanted.fields.name), "RECORDDET_INHERITS requested id renders");
  assert.doesNotMatch(html, new RegExp(`${first.fields.name}|OTHER_PERSON_CANARY`));
  assert.deepEqual(calls.background, ["person-detail"]); assert.equal(calls.writes, 0);
  const baseline = await (await fetch(`${origin}/profile/background/nope`, { headers: auth })).text();
  for (const path of [`skill/${first.id}x`, `skill/${otherKind.id}`, `skill/00000000-0000-0000-0000-000000000000`, `skill/${wanted.id}/x`]) {
    const denied = await fetch(`${origin}/profile/background/${path}`, { headers: auth });
    assert.equal(denied.status, 404); assert.equal(await denied.text(), baseline);
  }
  calls.background.length = 0;
  assert.equal((await fetch(`${origin}/profile/background/unknown/${wanted.id}`, { headers: auth })).status, 404);
  assert.deepEqual(calls.background, [], "RECORDDET_INHERITS unknown kind avoids background");
});

test("RECORDDET_DENY signed-out detail is byte-identical to signed-out background", async (context) => {
  const { origin } = await rig(context);
  const base = await fetch(`${origin}/profile/background`); const detail = await fetch(`${origin}/profile/background/skill/id`);
  assert.equal(detail.status, 401); assert.equal(await detail.text(), await base.text());
});

test("RECORDDET_UNAVAILABLE detail failures use the unavailable page", async (context) => {
  const { origin, service, sessions, calls } = await rig(context);
  const record = await service.create("person-detail", "skill", { name: "Secret" }); calls.background.length = 0;
  const original = service.background;
  service.background = async () => { throw new Error("down"); };
  const baseline = await fetch(`${origin}/profile/background/skill/${record.id}`, { headers: auth });
  assert.equal(baseline.status, 503, "RECORDDET_UNAVAILABLE thrown background is 503");
  assert.doesNotMatch(await baseline.text(), /Secret|down/);
  service.background = original; sessions.fail = true;
  assert.equal((await fetch(`${origin}/profile/background/skill/${record.id}`, { headers: auth })).status, 503);
});

test("RECORDDET_PASSTHROUGH deeper GET remains the existing denied page", async (context) => {
  const { origin, service } = await rig(context);
  const record = await service.create("person-detail", "skill", { name: "Deep" });
  const existing = await (await fetch(`${origin}/profile/background/nope`, { headers: auth })).text();
  const deeper = await fetch(`${origin}/profile/background/skill/${record.id}/x`, { headers: auth });
  assert.equal(deeper.status, 404); assert.equal(await deeper.text(), existing);
});

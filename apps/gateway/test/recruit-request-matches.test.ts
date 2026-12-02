import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createSyntheticLoginRig } from "@studenthub/login-contract";
import { createGatewayServer, createLoginApplication } from "../src/index.js";
import { createRecruitRequests, type RecruitRequestsStore, type RequestMatchRow } from "../src/recruit/requests-http.js";
import type { RequestRow } from "../../../packages/recruit/src/index.js";

// O-09 a request's matches page for its own company. Synthetic people, companies and requests only.
const sessions = { owner: "a".repeat(43), other: "b".repeat(43), staff: "c".repeat(43) };
const REQ = "123e4567-e89b-42d3-a456-426614174009";
const ROWS: RequestMatchRow[] = [
  { kind: "invited", person_principal_id: "badr", person_name: "Badr <Synthetic>", status: "accepted", at: "2026-11-21T10:00:00.000Z" },
  { kind: "invited", person_principal_id: "id/with space", person_name: null, status: "sent", at: "2026-11-20T10:00:00.000Z" },
  { kind: "invited", person_principal_id: "dana", person_name: "Dana", status: "declined", at: "2026-11-19T10:00:00.000Z" },
  { kind: "suggested", person_principal_id: "amal", person_name: "Amal", status: "suggested", at: "2026-11-18T10:00:00.000Z" },
  { kind: "suggested", person_principal_id: null, person_name: "Fahad <Full-timer>", status: "suggested", at: "2026-11-17T10:00:00.000Z" },
];

async function fixture(t: TestContext, option: { failing?: boolean; more?: boolean; unwired?: boolean; configured?: boolean } = {}) {
  const rig = createSyntheticLoginRig(createLoginApplication);
  for (const [personId, id] of Object.entries(sessions)) await rig.sessions.put({ id, personId });
  const calls: string[] = [];
  const row: RequestRow = {
    id: REQ, org_id: "org-1", org_name: "Sultan <Co>", store_id: "store-1", store_name: "Avenues", position_title: "Cashier & host", description: "d", compensation_text: "c",
    position_type: "part_time", headcount: 1, period_start: null, period_end: null, pay_model: null, gender: "any", location: null, priority: 0, status: "open", close_reason: null,
    assigned: false, created_at: "2026-11-17T10:00:00.000Z", updated_at: "2026-11-17T10:00:00.000Z", cursor_at: "2026-11-17T10:00:00.000000Z",
  };
  const store = {
    // The request page itself: the company reads it with the matches rule, operator staff read it without.
    get: async (principalId: string, requestId: string) => requestId === REQ && (principalId === "owner" || principalId === "staff")
      ? { request: row, events: [], canTransition: false, canSeeMatches: principalId === "owner", people: [] }
      : null,
    matches: option.unwired ? undefined : async (principalId: string, requestId: string) => {
      calls.push(`${principalId}:${requestId}`);
      if (option.failing) throw new Error("database down");
      return principalId === "owner" && requestId === REQ
        ? { request: { id: REQ, position_title: "Cashier & host", org_id: "org-1", org_name: "Sultan <Co>", store_name: "Avenues", status: "open" as const }, rows: ROWS, more: option.more === true }
        : null;
    },
  } as unknown as RecruitRequestsStore;
  const recruitRequests = createRecruitRequests({ sessions: rig.sessions, store });
  const login = { ...rig.app, ...(option.configured === false ? {} : { recruitRequests }), web: { origin: "https://studenthub.example.invalid", returnTo: "https://studenthub.example.invalid/workspace" } } as never;
  const server = createGatewayServer(undefined, undefined, undefined, login); await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)); t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const request = (path: string, who?: keyof typeof sessions, init: RequestInit = {}, accept = "text/html") => fetch(`http://127.0.0.1:${address.port}${path}`, { ...init, headers: { accept, ...(who ? { cookie: `__Host-studenthub_session=${sessions[who]}` } : {}), ...init.headers } });
  return { request, calls };
}

const rowsOf = (html: string) => [...html.matchAll(/<tr><th scope="row">(.*?)<\/tr>/g)].map((m) => m[1]!.replace(/<td><time.*$/, ""));

test("REQMATCH_LIST the company sees its request's suggestions and invitations, newest first, escaped, each person linked, a full-timer by name only", async (t) => {
  const f = await fixture(t);
  const response = await f.request(`/recruit/requests/${REQ.toUpperCase()}/matches`, "owner"), body = await response.text();
  assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "no-store");
  assert.match(body, /<h1>Matches<span class="accent">\.<\/span><\/h1><p>Cashier &amp; host · Sultan &lt;Co&gt; · Avenues · Open<\/p>/);
  assert.deepEqual(rowsOf(body), [
    `<a class="text-link" href="/recruit/requests/${REQ}/people/badr">Badr &lt;Synthetic&gt;</a></th><td>Invited, accepted</td>`,
    `<a class="text-link" href="/recruit/requests/${REQ}/people/id%2Fwith%20space">Unnamed person</a></th><td>Invited, not seen yet</td>`,
    `<a class="text-link" href="/recruit/requests/${REQ}/people/dana">Dana</a></th><td>Invited, declined</td>`,
    `<a class="text-link" href="/recruit/requests/${REQ}/people/amal">Amal</a></th><td>Suggested</td>`,
    `Fahad &lt;Full-timer&gt; (full-timer)</th><td>Suggested</td>`,
  ], "REQMATCH_LIST rows");
  assert.equal(body.includes("/people/null"), false, "REQMATCH_LIST a full-timer has no profile link");
  assert.match(body, /<time datetime="2026-11-21T10:00:00.000Z">/);
  assert.ok(body.includes(`<a class="text-link" href="/recruit/requests/${REQ}">Back to the request</a>`));
  assert.equal(body.includes("newest matches are shown"), false);
  assert.deepEqual(f.calls, [`owner:${REQ}`], "the id is read lower-cased");
  const json = await f.request(`/recruit/requests/${REQ}/matches`, "owner", {}, "application/json");
  assert.equal(json.status, 200);
  const parsed = await json.json() as { requestId: string; matches: { personId: string | null; kind: string; status: string }[]; more: boolean };
  assert.equal(parsed.requestId, REQ); assert.equal(parsed.matches.length, 5); assert.equal(parsed.more, false);
  assert.deepEqual(parsed.matches[3], { kind: "suggested", personId: "amal", personName: "Amal", status: "suggested", at: "2026-11-18T10:00:00.000Z" });
  assert.deepEqual(parsed.matches[4], { kind: "suggested", personId: null, personName: "Fahad <Full-timer>", status: "suggested", at: "2026-11-17T10:00:00.000Z" }, "REQMATCH_LIST a full-timer is name only");
});

test("REQMATCH_MORE a capped list says only the newest are shown", async (t) => {
  const f = await fixture(t, { more: true });
  assert.match(await (await f.request(`/recruit/requests/${REQ}/matches`, "owner")).text(), /Only the 5 newest matches are shown\./, "REQMATCH_MORE the cap is shown");
});

test("REQMATCH_HIDDEN another company, staff, a bad id, an unknown request and any write all get the byte-identical unknown-path answer", async (t) => {
  const f = await fixture(t);
  const unknown = await (await f.request("/no/such/page", "other")).text();
  for (const who of ["other", "staff"] as const) {
    const r = await f.request(`/recruit/requests/${REQ}/matches`, who);
    assert.equal(r.status, 404, `REQMATCH_HIDDEN ${who}`);
    assert.equal(await r.text(), unknown, `REQMATCH_HIDDEN ${who} byte-identical`);
  }
  for (const path of ["/recruit/requests/not-a-uuid/matches", "/recruit/requests/%E0%A4%A/matches", "/recruit/requests/223e4567-e89b-42d3-a456-426614174009/matches"]) {
    const r = await f.request(path, "owner");
    assert.equal(r.status, 404, path); assert.equal(await r.text(), unknown, `${path} byte-identical`);
  }
  const post = await f.request(`/recruit/requests/${REQ}/matches`, "owner", { method: "POST" });
  assert.equal(post.status, 404); assert.equal(await post.text(), unknown);
  assert.equal((await f.request(`/recruit/requests/${REQ}/matches`)).status, 401);
  assert.deepEqual(f.calls, [`other:${REQ}`, `staff:${REQ}`, "owner:223e4567-e89b-42d3-a456-426614174009"], "only valid ids reach the store; signed out and writes read nothing");
});

test("REQMATCH_QUIET a failing read, an unwired store or no recruit area answers 503 with no detail", async (t) => {
  const failing = await fixture(t, { failing: true });
  const r = await failing.request(`/recruit/requests/${REQ}/matches`, "owner"), body = await r.text();
  assert.equal(r.status, 503, "REQMATCH_QUIET a failing read is unavailable"); assert.equal(body.includes("database"), false);
  const json = await failing.request(`/recruit/requests/${REQ}/matches`, "owner", {}, "application/json");
  assert.equal(json.status, 503); assert.deepEqual(await json.json(), { error: "recruit_unavailable" });
  assert.equal((await (await fixture(t, { unwired: true })).request(`/recruit/requests/${REQ}/matches`, "owner")).status, 503);
  assert.equal((await (await fixture(t, { configured: false })).request(`/recruit/requests/${REQ}/matches`, "owner")).status, 503);
});

test("REQMATCH_LINK the request page links its matches page for the company only, not for a staff-only reader", async (t) => {
  const f = await fixture(t), link = `<a class="text-link" href="/recruit/requests/${REQ}/matches">Matches</a>`;
  const company = await f.request(`/recruit/requests/${REQ}`, "owner"), staff = await f.request(`/recruit/requests/${REQ}`, "staff");
  assert.equal(company.status, 200); assert.equal(staff.status, 200);
  assert.ok((await company.text()).includes(link), "REQMATCH_LINK request links matches");
  const staffPage = await staff.text();
  assert.ok(staffPage.includes(`/recruit/requests/${REQ}/applications`), "the staff page is the request page");
  assert.equal(staffPage.includes(`/recruit/requests/${REQ}/matches`), false, "REQMATCH_LINK staff see no matches link");
  const json = await (await f.request(`/recruit/requests/${REQ}`, "staff", {}, "application/json")).json() as { matches: boolean };
  assert.equal(json.matches, false);
});

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createSyntheticLoginRig } from "@studenthub/login-contract";
import { createGatewayServer, createLoginApplication } from "../src/index.js";
import { createRecruitInvitations, type OpenMatchRow, type RecruitInvitationsStore } from "../src/recruit/invitations-http.js";
import { createRecruitJobs, renderStaffJobs, type RecruitJobsStore } from "../src/recruit/jobs-http.js";

// A-10 the staff matches page. Synthetic people, companies and requests only.
const sessions = { staff: "a".repeat(43), owner: "b".repeat(43), candidate: "c".repeat(43) };
const REQ = "123e4567-e89b-42d3-a456-426614174001";
const ROWS: OpenMatchRow[] = [
  { kind: "invited", request_id: REQ, person_principal_id: "badr", person_name: "Badr <Synthetic>", org_name: "Sultan <Co>", store_name: "Avenues", position_title: "Cashier & host", status: "seen", at: "2026-11-20T10:00:00.000Z" },
  { kind: "invited", request_id: REQ, person_principal_id: "id/with space", person_name: null, org_name: "Sultan <Co>", store_name: "Avenues", position_title: "Cashier & host", status: "sent", at: "2026-11-19T10:00:00.000Z" },
  { kind: "suggested", request_id: REQ, person_principal_id: "amal", person_name: "Amal", org_name: "Sultan <Co>", store_name: "Avenues", position_title: "Cashier & host", status: "suggested", at: "2026-11-18T10:00:00.000Z" },
];

async function fixture(t: TestContext, option: { failing?: boolean; more?: boolean; noMatches?: boolean; configured?: boolean } = {}) {
  const rig = createSyntheticLoginRig(createLoginApplication);
  for (const [personId, id] of Object.entries(sessions)) await rig.sessions.put({ id, personId });
  const calls: string[] = [];
  const store = {
    openMatches: option.noMatches ? undefined : async (principalId: string) => {
      calls.push(principalId);
      if (option.failing) throw new Error("database down");
      return principalId === "staff" ? { rows: ROWS, more: option.more === true } : null;
    },
  } as unknown as RecruitInvitationsStore;
  const recruitInvitations = createRecruitInvitations({ sessions: rig.sessions, store });
  const recruitJobs = createRecruitJobs({ sessions: rig.sessions, store: { staffList: async (p: string) => (p === "staff" ? [] : null) } as unknown as RecruitJobsStore });
  const login = { ...rig.app, recruitJobs, ...(option.configured === false ? {} : { recruitInvitations }), web: { origin: "https://studenthub.example.invalid", returnTo: "https://studenthub.example.invalid/workspace" } } as never;
  const server = createGatewayServer(undefined, undefined, undefined, login); await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)); t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const request = (path: string, who?: keyof typeof sessions, init: RequestInit = {}, accept = "text/html") => fetch(`http://127.0.0.1:${address.port}${path}`, { ...init, headers: { accept, ...(who ? { cookie: `__Host-studenthub_session=${sessions[who]}` } : {}), ...init.headers } });
  return { request, calls };
}

const rowsOf = (html: string) => [...html.matchAll(/<tr><th scope="row">(.*?)<\/tr>/g)].map((m) => m[1]!);

test("RECMATCH_LIST staff see open matches across open requests, newest first, escaped, each linked to the person and the pipeline", async (t) => {
  const f = await fixture(t);
  const response = await f.request("/recruit/staff/matches", "staff"), body = await response.text();
  assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "no-store");
  assert.match(body, /<h1>Matches<span class="accent">\.<\/span><\/h1>/);
  assert.deepEqual(rowsOf(body).map((r) => r.replace(/<td><time.*$/, "")), [
    `<a class="text-link" href="/recruit/requests/${REQ}/people/badr">Badr &lt;Synthetic&gt;</a></th><td><a class="text-link" href="/recruit/staff/requests/${REQ}">Cashier &amp; host</a><br>Sultan &lt;Co&gt; · Avenues</td><td>Invited, seen</td>`,
    `<a class="text-link" href="/recruit/requests/${REQ}/people/id%2Fwith%20space">Unnamed person</a></th><td><a class="text-link" href="/recruit/staff/requests/${REQ}">Cashier &amp; host</a><br>Sultan &lt;Co&gt; · Avenues</td><td>Invited, not seen yet</td>`,
    `<a class="text-link" href="/recruit/requests/${REQ}/people/amal">Amal</a></th><td><a class="text-link" href="/recruit/staff/requests/${REQ}">Cashier &amp; host</a><br>Sultan &lt;Co&gt; · Avenues</td><td>Suggested</td>`,
  ], "RECMATCH_LIST rows");
  assert.match(body, /<time datetime="2026-11-20T10:00:00.000Z">/);
  assert.equal(body.includes("newest matches are shown"), false);
  const json = await f.request("/recruit/staff/matches", "staff", {}, "application/json");
  assert.equal(json.status, 200);
  const parsed = await json.json() as { matches: { personId: string; kind: string }[]; more: boolean };
  assert.equal(parsed.matches.length, 3); assert.equal(parsed.more, false);
});

test("RECMATCH_MORE a capped list says only the newest are shown", async (t) => {
  const f = await fixture(t, { more: true });
  assert.match(await (await f.request("/recruit/staff/matches", "staff")).text(), /Only the 3 newest matches are shown\./, "RECMATCH_MORE the cap is shown");
});

test("RECMATCH_HIDDEN anyone but staff gets the byte-identical unknown-path answer; signed out is the signed-out page", async (t) => {
  const f = await fixture(t);
  const unknown = await (await f.request("/no/such/page", "owner")).text();
  for (const who of ["owner", "candidate"] as const) {
    const r = await f.request("/recruit/staff/matches", who);
    assert.equal(r.status, 404, `RECMATCH_HIDDEN ${who}`);
    assert.equal(await r.text(), unknown, `RECMATCH_HIDDEN ${who} byte-identical`);
  }
  assert.equal((await f.request("/recruit/staff/matches")).status, 401);
  assert.deepEqual(f.calls, ["owner", "candidate"], "the signed-out caller reads nothing");
  const post = await f.request("/recruit/staff/matches", "staff", { method: "POST" });
  assert.equal(post.status, 404); assert.equal(await post.text(), unknown);
  assert.equal((await f.request("/recruit/staff/matches/x", "staff")).status, 404);
});

test("RECMATCH_QUIET a failing read or an unwired store answers 503 with no detail", async (t) => {
  const failing = await fixture(t, { failing: true });
  const r = await failing.request("/recruit/staff/matches", "staff"), body = await r.text();
  assert.equal(r.status, 503, "RECMATCH_QUIET a failing read is unavailable"); assert.equal(body.includes("database"), false);
  const none = await fixture(t, { noMatches: true });
  assert.equal((await none.request("/recruit/staff/matches", "staff")).status, 503);
  const off = await fixture(t, { configured: false });
  assert.equal((await off.request("/recruit/staff/matches", "staff")).status, 503);
});

test("RECMATCH_LINK the staff jobs page (also serving /recruiting/jobs) links the matches page", async (t) => {
  const link = '<a class="text-link" href="/recruit/staff/matches">Matches</a>';
  assert.ok(renderStaffJobs([], null).includes(link), "RECMATCH_LINK jobs links matches");
  const f = await fixture(t);
  const jobs = await f.request("/recruit/staff/jobs", "staff");
  assert.equal(jobs.status, 200); assert.ok((await jobs.text()).includes(link), "RECMATCH_LINK served jobs page links matches");
});

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { ProfileReviewPage, ProfileReviewRow } from "@studenthub/db/access";
import type { ProfileReviewHttp } from "../src/profile-review.js";
import { hasOperatorStaffGrant } from "../src/wiring/profile.js";
import { REAL_PROFILE_ORIGIN, REAL_PROFILE_OTHER_PERSON, REAL_PROFILE_OTHER_SESSION, REAL_PROFILE_PERSON, startRealProfileServer } from "./helpers/real-profile-server.js";

// PD-04: the profile review queue (legacy candidate.approved = 0), list and approve.
const LIST = "/workspace/profile-reviews";
type Call = readonly [string, ...unknown[]];

async function setup(t: TestContext, options: { staff?: boolean; failing?: boolean } = {}) {
  const calls: Call[] = [];
  const rows: ProfileReviewRow[] = [
    { legacyCandidateId: "1001", name: "Noor <Linked>", principalId: REAL_PROFILE_OTHER_PERSON, queuedAt: "2026-12-30T21:30:00.000Z" },
    { legacyCandidateId: "1002", name: null, principalId: null, queuedAt: "2026-12-30T21:30:00.000Z" },
  ];
  const approved = new Set<string>();
  let authzRef: { listGrantsForPrincipal(id: string): Promise<readonly { role: string; scope: string; orgId: string }[]> } | undefined;
  /** As the Postgres store: the caller's grants are checked again inside the call. */
  const allowed = async (actor: string) => hasOperatorStaffGrant(await authzRef!.listGrantsForPrincipal(actor));
  const store: ProfileReviewHttp["store"] = {
    async page(actor, query) {
      calls.push(["page", actor, query]);
      if (options.failing) throw new Error("db down");
      if (!await allowed(actor)) return null;
      const open = rows.filter((r) => !approved.has(r.legacyCandidateId) && (!query.q || (r.name ?? "").includes(query.q) || r.legacyCandidateId === query.q));
      return { rows: open, total: open.length, page: query.page, pageSize: 50 } satisfies ProfileReviewPage;
    },
    async approve(actor, id) {
      calls.push(["approve", actor, id]);
      if (await allowed(actor) && id === "1003") return { kind: "approved_in_legacy" };
      if (!await allowed(actor) || !rows.some((r) => r.legacyCandidateId === id)) return { kind: "not_found" };
      if (approved.has(id)) return { kind: "already_approved" };
      approved.add(id);
      return { kind: "approved" };
    },
  };
  const server = await startRealProfileServer(t, {
    extend: (services) => { authzRef = services.authz; return { profileReview: { sessions: services.sessions, authz: services.authz, store } } as never; },
  });
  if (options.staff !== false) await server.authz.grantMany(REAL_PROFILE_PERSON, [{ orgId: "root", role: "staff", scope: "subtree" }]);
  return { server, calls };
}
type Rig = Awaited<ReturnType<typeof setup>>;
const unknownPath = async (x: Rig) => (await x.server.get("/no-such-page")).text();
const post = (x: Rig, path: string, headers: Record<string, string> = {}, session?: string) => fetch(`${x.server.url}${path}`, { method: "POST", redirect: "manual", body: "",
  headers: { accept: "text/html", cookie: x.server.cookie(session), origin: REAL_PROFILE_ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded", ...headers } });

test("PD04_PAGE staff see the open queue, escaped, with the person link only for a linked candidate and one approve form each", async (t) => {
  const x = await setup(t);
  const response = await x.server.get(LIST);
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.match(html, /<h1>Profiles to review<\/h1><span class="badge" data-to-review="2">2 waiting<\/span>/, "PD04_PAGE heading and count");
  assert.ok(html.includes(`<a href="/workspace/people/${REAL_PROFILE_OTHER_PERSON}">Noor &lt;Linked&gt;</a><span class="field-meta">Legacy candidate 1001</span>`), "PD04_PAGE linked candidate links to the person page, escaped");
  assert.ok(html.includes("No name recorded<span class=\"field-meta\">Legacy candidate 1002. Not signed in to the new platform yet</span>"), "PD04_PAGE unlinked candidate has no link");
  assert.ok(html.includes(`<form method="post" action="${LIST}/1001/approve"><button type="submit">Approve</button></form>`), "PD04_PAGE approve form");
  assert.ok(html.includes(`<form method="post" action="${LIST}/1002/approve">`));
  assert.match(html, /Approving sends nothing to the person/, "PD04_PAGE says nothing is sent");
  assert.match(html, /31 Dec 2026/, "PD04_PAGE queued date in Kuwait time");
});

test("PD04_JSON a non-HTML request gets the page as JSON", async (t) => {
  const x = await setup(t);
  const response = await fetch(`${x.server.url}${LIST}`, { headers: { accept: "application/json", cookie: x.server.cookie() } });
  assert.equal(response.status, 200);
  const body = await response.json() as ProfileReviewPage;
  assert.equal(body.total, 2);
  assert.equal(body.rows[0]?.legacyCandidateId, "1001");
});

test("PD04_QUERY search and page reach the store; any other or repeated parameter is the unknown-path 404", async (t) => {
  const x = await setup(t);
  assert.equal((await x.server.get(`${LIST}?q=%20Noor%20&page=2`)).status, 200);
  assert.deepEqual(x.calls.at(-1), ["page", REAL_PROFILE_PERSON, { q: "Noor", page: 2 }]);
  const notFound = await unknownPath(x);
  for (const bad of ["?x=1", "?page=0", "?page=a", "?q=a&q=b", `?q=${"a".repeat(101)}`, "?done=nope"]) {
    const response = await x.server.get(`${LIST}${bad}`);
    assert.equal(response.status, 404, `PD04_QUERY ${bad}`);
    assert.equal(await response.text(), notFound);
  }
  assert.equal(x.calls.filter((c) => c[0] === "page").length, 1, "PD04_QUERY a refused query never reaches the store");
});

test("PD04_GATE signed out is 401; a person without an operator staff or admin grant gets the unknown-path 404", async (t) => {
  const x = await setup(t, { staff: false });
  const notFound = await unknownPath(x);
  const response = await x.server.get(LIST);
  assert.equal(response.status, 404);
  assert.equal(await response.text(), notFound);
  assert.equal((await post(x, `${LIST}/1001/approve`)).status, 404);
  assert.equal(x.calls.length, 0, "PD04_GATE nothing reaches the store");
  const signedOut = await fetch(`${x.server.url}${LIST}`, { headers: { accept: "text/html" } });
  assert.equal(signedOut.status, 401);
  const other = await x.server.get(LIST, REAL_PROFILE_OTHER_SESSION);
  assert.equal(other.status, 404);
});

test("PD04_APPROVE an approval redirects to the list with a notice; a second says already approved; unknown ids are 404", async (t) => {
  const x = await setup(t);
  const first = await post(x, `${LIST}/1001/approve`);
  assert.equal(first.status, 303);
  assert.equal(first.headers.get("location"), `${LIST}?done=approved`);
  const after = await (await x.server.get(`${LIST}?done=approved`)).text();
  assert.match(after, /<section class="notice" role="status"><p>Profile approved\. It has left the queue\.<\/p><\/section>/);
  assert.match(after, /data-to-review="1"/);
  const second = await post(x, `${LIST}/1001/approve`);
  assert.equal(second.headers.get("location"), `${LIST}?done=already`);
  assert.equal((await post(x, `${LIST}/9999/approve`)).status, 404);
  const legacy = await post(x, `${LIST}/1003/approve`);
  assert.equal(legacy.headers.get("location"), `${LIST}?done=legacy`, "PD04_APPROVE approved in legacy meanwhile");
  assert.match(await (await x.server.get(`${LIST}?done=legacy`)).text(), /That profile was approved in the old StudentHub, so it has left the queue\./);
  const notFound = await unknownPath(x);
  for (const bad of [`${LIST}/0123/approve`, `${LIST}/abc/approve`, `${LIST}/1001/approve?x=1`, `${LIST}/1001`]) {
    const response = await post(x, bad);
    assert.equal(response.status, 404, `PD04_APPROVE ${bad}`);
    assert.equal(await response.text(), notFound);
  }
  assert.deepEqual(x.calls.filter((c) => c[0] === "approve").map((c) => c[2]), ["1001", "1001", "9999", "1003"]);
});

test("PD04_ORIGIN a cross-site or originless approve is refused before the store", async (t) => {
  const x = await setup(t);
  assert.equal((await post(x, `${LIST}/1001/approve`, { origin: "https://evil.example" })).status, 403);
  assert.equal((await post(x, `${LIST}/1001/approve`, { "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal(x.calls.length, 0);
});

test("PD04_UNAVAILABLE a store failure is a 503, never a partial page", async (t) => {
  const x = await setup(t, { failing: true });
  assert.equal((await x.server.get(LIST)).status, 503);
});

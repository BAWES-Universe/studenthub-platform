import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { PeopleDirectoryRow, PeopleDirectoryStore } from "@studenthub/profile";
import type { PersonMergeLink } from "@studenthub/db/access";
import { createPeopleDirectory } from "../src/people-directory.js";
import type { PersonMergeHttp } from "../src/person-merge.js";
import { hasOperatorStaffGrant } from "../src/wiring/profile.js";
import { REAL_PROFILE_ORIGIN, REAL_PROFILE_OTHER_PERSON, REAL_PROFILE_OTHER_SESSION, REAL_PROFILE_PERSON, startRealProfileServer } from "./helpers/real-profile-server.js";

// A-02 slice 2: staff merge a duplicate account into another and restore it, from the person page.
const person: PeopleDirectoryRow = { principalId: REAL_PROFILE_OTHER_PERSON, name: "Dup <Noor>", universeName: null, arabicName: null, workStatus: null,
  nationality: null, detailsMissing: 0, civilState: "recorded", imported: false, employeeId: null, phoneLast4: null };
const KEEPER = "person-keeper";
const MERGE_IDS = ["0b8e5f0c-1111-4a6b-9c1d-000000000001", "0b8e5f0c-2222-4a6b-9c1d-000000000002"];
const base = `/workspace/people/${REAL_PROFILE_OTHER_PERSON}`, page = `${base}/merge`;

type Call = readonly [string, ...unknown[]];

async function setup(t: TestContext, options: { staff?: boolean; refuse?: string } = {}) {
  const calls: Call[] = [];
  const into: PersonMergeLink[] = [], from: PersonMergeLink[] = [{ mergeId: "m-old", principalId: "person-old", name: "Old \"Account\"", mergedByName: "Sara", mergedAt: "2026-11-20T06:30:00.000Z", state: "undone", undoneByName: "Adel", undoneAt: "2026-11-21T07:00:00.000Z" }];
  let authzRef: { listGrantsForPrincipal(id: string): Promise<readonly { role: string; scope: string; orgId: string }[]> } | undefined;
  const allowed = async (actor: string, principal: string) => principal === REAL_PROFILE_OTHER_PERSON && hasOperatorStaffGrant(await authzRef!.listGrantsForPrincipal(actor));
  const store: PersonMergeHttp["store"] = {
    async read(actor, principal) { calls.push(["read", actor, principal]); return await allowed(actor, principal) ? { into: [...into], from: [...from] } : null; },
    async merge(actor, source, destination) {
      calls.push(["merge", actor, source, destination]);
      if (options.refuse) return { kind: "refused", reason: options.refuse };
      if (into.some((m) => m.state === "live")) return { kind: "refused", reason: "already_paused" };
      const mergeId = MERGE_IDS[into.length]!;
      into.unshift({ mergeId, principalId: destination, name: "Noor", mergedByName: "Me", mergedAt: "2026-12-01T09:00:00.000Z", state: "live", undoneByName: null, undoneAt: null });
      return { kind: "merged", mergeId };
    },
    async restore(actor, source, mergeId) {
      calls.push(["restore", actor, source, mergeId]);
      const live = into.findIndex((m) => m.state === "live");
      if (live < 0) return { kind: "refused", reason: "not_paused" };
      if (into[live]!.mergeId !== mergeId) return { kind: "refused", reason: "stale_merge" };
      into[live] = { ...into[live]!, state: "undone", undoneByName: "Me", undoneAt: "2026-12-01T10:00:00.000Z" };
      return { kind: "restored", restored: 1, leftOut: 0 };
    },
  };
  const people: PeopleDirectoryStore = { async page() { return { rows: [person], total: 1 }; }, async person(id: string) { return id === person.principalId ? person : null; } };
  const server = await startRealProfileServer(t, {
    extend: (services) => { authzRef = services.authz; return { people: createPeopleDirectory({ sessions: services.sessions, authz: services.authz, store: people, choices: async () => ({ countries: [] }), now: services.now }), personMerge: { sessions: services.sessions, store } } as never; },
  });
  if (options.staff !== false) await server.authz.grantMany(REAL_PROFILE_PERSON, [{ orgId: "root", role: "staff", scope: "subtree" }]);
  return { server, calls, into };
}
type Rig = Awaited<ReturnType<typeof setup>>;
const unknownPath = async (x: Rig) => (await x.server.get("/no-such-page")).text();
const post = (x: Rig, path: string, body: string, headers: Record<string, string> = {}, session?: string) => fetch(`${x.server.url}${path}`, { method: "POST", redirect: "manual", body,
  headers: { accept: "text/html", cookie: x.server.cookie(session), origin: REAL_PROFILE_ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded", ...headers } });
const writes = (x: Rig) => x.calls.filter((c) => c[0] !== "read");

test("A02M_PAGE staff see the merge form and every merge both ways, escaped, linked from the person page", async (t) => {
  const x = await setup(t);
  const response = await x.server.get(page);
  const html = await response.text();
  assert.equal(response.status, 200, "A02M_PAGE 200");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.match(html, /<h1>Merge or restore Dup &lt;Noor&gt;<\/h1>/, "A02M_PAGE heading escaped");
  assert.ok(html.includes(`<form method="post" action="${page}"><h2>Merge this account into another</h2><label>The other person's ID<input name="destination" required`), "A02M_PAGE merge form");
  assert.match(html, /Its pay and work history are not moved; each account links to the other\./, "A02M_PAGE says history is not moved");
  assert.ok(html.includes('<li data-state="undone"><strong>Restored</strong>: <a href="/workspace/people/person-old">Old &quot;Account&quot;</a> into this account, by Sara, 20 Nov 2026, 09:30 Kuwait time. Restored by Adel, 21 Nov 2026, 10:00 Kuwait time</li>'), "A02M_PAGE history line");
  assert.doesNotMatch(html, /Restore this account/, "A02M_PAGE no restore while not merged");
  const detail = await (await x.server.get(base)).text();
  assert.ok(detail.includes(`<a class="text-link" href="${page}">Merge or restore</a>`), "A02M_PAGE the person page links here");
  const json = await (await fetch(x.server.url + page, { headers: { accept: "application/json", cookie: x.server.cookie() } })).json() as { person: unknown; from: unknown[] };
  assert.deepEqual(json.person, { principalId: REAL_PROFILE_OTHER_PERSON, name: "Dup <Noor>" });
  assert.equal(json.from.length, 1);
});

test("A02M_DENY non-staff, the person, no session, a bad id or a stray query get nothing and change nothing", async (t) => {
  const x = await setup(t, { staff: false });
  const unknown = await unknownPath(x);
  for (const path of [page, "/workspace/people/nobody/merge", "/workspace/people/%E0/merge"]) {
    const response = await x.server.get(path);
    assert.equal(response.status, 404, `A02M_DENY ${path}`);
    assert.equal(await response.text(), unknown);
  }
  for (const [path, body] of [[page, `destination=${KEEPER}`], [`${page}/restore`, `merge=${MERGE_IDS[0]}`]] as const) {
    const response = await post(x, path, body);
    assert.equal(response.status, 404, `A02M_DENY non-staff POST ${path}`);
    assert.equal(await response.text(), unknown);
  }
  assert.deepEqual(x.calls, [], "A02M_DENY no store call");
  const staff = await setup(t);
  assert.equal((await staff.server.get(page, REAL_PROFILE_OTHER_SESSION)).status, 404, "A02M_DENY the person themselves");
  assert.equal((await fetch(staff.server.url + page, { headers: { accept: "text/html" }, redirect: "manual" })).status, 401, "A02M_DENY no session");
  for (const query of ["?x=1", "?done=nope", "?done=merged&x=1", "?done=merged", "?done=merged&merge=not-a-uuid", `?done=nope&merge=${MERGE_IDS[0]}`, `?done=merged&merge=${MERGE_IDS[0]}&x=1`]) assert.equal((await staff.server.get(page + query)).status, 404, `A02M_DENY ${query}`);
  assert.equal((await post(staff, `${page}?x=1`, `destination=${KEEPER}`)).status, 404, "A02M_DENY POST query");
  assert.equal((await post(staff, page, `destination=${KEEPER}`, {}, REAL_PROFILE_OTHER_SESSION)).status, 404, "A02M_DENY the person cannot merge themselves away");
  for (const headers of [{ origin: "https://evil.invalid" }, { "sec-fetch-site": "cross-site" }] as Record<string, string>[]) {
    const response = await post(staff, page, `destination=${KEEPER}`, headers);
    assert.equal(response.status, 403, `A02M_DENY ${JSON.stringify(headers)}`);
  }
  assert.deepEqual(writes(staff), [], "A02M_DENY no write reached the store");
});

test("A02M_MERGE a merge needs a valid person id; it is made as the session's person and the page then offers restore", async (t) => {
  const x = await setup(t);
  for (const [body, why] of [["destination=", "blank"], ["destination=bad%20id", "bad id"], ["", "missing"], [`destination=${KEEPER}&x=1`, "unknown field"], [`destination=${"a".repeat(129)}`, "too long"]] as const) {
    const refused = await post(x, page, body);
    assert.equal(refused.status, 400, `A02M_MERGE ${why} is 400`);
    assert.match(await refused.text(), /role="alert"><p>Enter the other person&#39;s ID\.<\/p>/, `A02M_MERGE ${why} refusal`);
  }
  assert.deepEqual(writes(x), [], "A02M_MERGE invalid forms never reach the store");
  const response = await post(x, page, `destination=+${KEEPER}+`);
  assert.equal(response.status, 303, "A02M_MERGE 303");
  assert.equal(response.headers.get("location"), `${page}?done=merged&merge=${MERGE_IDS[0]}`, "A02M_MERGE the receipt names the merge it committed");
  assert.deepEqual(writes(x), [["merge", REAL_PROFILE_PERSON, REAL_PROFILE_OTHER_PERSON, KEEPER]], "A02M_MERGE trimmed, as the session's person");
  const html = await (await x.server.get(`${page}?done=merged&merge=${MERGE_IDS[0]}`)).text();
  assert.match(html, /<p>Merged 1 Dec 2026, 12:00 Kuwait time\. It is paused: it cannot sign in and companies do not see it\./, "A02M_MERGE receipt with its time");
  assert.ok(html.includes(`<h2 id="restore">Merged into <a href="/workspace/people/${KEEPER}">Noor</a></h2>`), "A02M_MERGE where it went");
  assert.ok(html.includes(`<form method="post" action="${page}/restore"><input type="hidden" name="merge" value="${MERGE_IDS[0]}"><button type="submit">Restore this account</button></form>`), "A02M_MERGE restore offered");
  assert.doesNotMatch(html, /Merge this account into another/, "A02M_MERGE no second merge form");
  const again = await post(x, page, `destination=${KEEPER}`);
  assert.equal(again.status, 409, "A02M_MERGE twice is 409");
  assert.match(await again.text(), /This account is already paused or merged\./);
});

test("A02M_REFUSED each store refusal is shown in words", async (t) => {
  for (const [reason, code, words] of [["unknown_destination", 400, /No person has that ID\./], ["destination_paused", 409, /That account is paused or merged itself\./],
    ["source_assigned", 409, /current or future work assignment\. End it before merging\./], ["not_allowed", 409, /Only an admin can merge or restore a StudentHub staff account\./],
    ["same_person", 400, /cannot be merged into itself/], ["source_is_destination", 409, /Other accounts are merged into this account\. Restore them first\./], ["busy", 409, /happened at the same moment\. Try again\./], ["something_new", 409, /This change could not be made\./]] as const) {
    const x = await setup(t, { refuse: reason });
    const response = await post(x, page, `destination=${KEEPER}`);
    assert.equal(response.status, code, `A02M_REFUSED ${reason}`);
    assert.match(await response.text(), words, `A02M_REFUSED ${reason} words`);
  }
});

test("A02M_RESTORE restore needs the merge the page showed and undoes it once", async (t) => {
  const x = await setup(t);
  assert.equal((await post(x, page, `destination=${KEEPER}`)).status, 303);
  for (const [body, why] of [["", "no merge id"], ["merge=nope", "a bad merge id"], [`merge=${MERGE_IDS[0]}&x=1`, "an unknown field"]] as const) {
    const refused = await post(x, `${page}/restore`, body);
    assert.equal(refused.status, 400, `A02M_RESTORE ${why} is 400`);
    assert.match(await refused.text(), /Open this page again, then restore\./, `A02M_RESTORE ${why} refusal`);
  }
  assert.equal(writes(x).filter((c) => c[0] === "restore").length, 0, "A02M_RESTORE invalid forms never reach the store");
  const response = await post(x, `${page}/restore`, `merge=${MERGE_IDS[0]}`);
  assert.equal(response.status, 303, "A02M_RESTORE 303");
  assert.equal(response.headers.get("location"), `${page}?done=restored&merge=${MERGE_IDS[0]}`);
  assert.deepEqual(writes(x).at(-1), ["restore", REAL_PROFILE_PERSON, REAL_PROFILE_OTHER_PERSON, MERGE_IDS[0]], "A02M_RESTORE as the session's person, for the merge shown");
  const html = await (await x.server.get(`${page}?done=restored&merge=${MERGE_IDS[0]}`)).text();
  assert.match(html, /<p>Restored 1 Dec 2026, 13:00 Kuwait time\. It can sign in again/, "A02M_RESTORE receipt with its time");
  assert.ok(html.includes(`<li data-state="undone"><strong>Restored</strong>: this account into <a href="/workspace/people/${KEEPER}">Noor</a>`), "A02M_RESTORE history shows it restored");
  const again = await post(x, `${page}/restore`, `merge=${MERGE_IDS[0]}`);
  assert.equal(again.status, 409, "A02M_RESTORE twice is 409");
  assert.match(await again.text(), /This account is not merged\./);
});

test("A02M_STALE a restore form from an earlier merge is refused and the page shows the newer merge", async (t) => {
  const x = await setup(t);
  assert.equal((await post(x, page, `destination=${KEEPER}`)).status, 303);
  assert.equal((await post(x, `${page}/restore`, `merge=${MERGE_IDS[0]}`)).status, 303);
  assert.equal((await post(x, page, `destination=${KEEPER}`)).status, 303, "merged again: a second merge");
  const stale = await post(x, `${page}/restore`, `merge=${MERGE_IDS[0]}`);
  assert.equal(stale.status, 409, "A02M_STALE the old form is 409");
  const html = await stale.text();
  assert.match(html, /This account was merged again since you opened this page\./, "A02M_STALE says why");
  assert.ok(html.includes(`<input type="hidden" name="merge" value="${MERGE_IDS[1]}">`), "A02M_STALE shows the current merge to restore");
  assert.equal(x.into.find((m) => m.state === "live")?.mergeId, MERGE_IDS[1], "A02M_STALE the newer merge stays live");
});

test("A02M_RECEIPT a revisited receipt never shows stale success: after a restore, and after a later merge", async (t) => {
  const x = await setup(t);
  assert.equal((await post(x, page, `destination=${KEEPER}`)).status, 303);
  assert.equal((await post(x, `${page}/restore`, `merge=${MERGE_IDS[0]}`)).status, 303);
  const mergedAt = `${page}?done=merged&merge=${MERGE_IDS[0]}`, restoredAt = `${page}?done=restored&merge=${MERGE_IDS[0]}`;
  const stale = await (await x.server.get(mergedAt)).text();
  assert.doesNotMatch(stale, /It is paused: it cannot sign in/, "A02M_RECEIPT no stale merge success after a restore");
  assert.match(stale, /<section class="notice" role="status"><p>The account has changed since then\. Its current state is below\.<\/p><\/section>/, "A02M_RECEIPT says it changed");
  assert.match(stale, /Merge this account into another/, "A02M_RECEIPT the current state: mergeable");
  assert.equal((await post(x, page, `destination=${KEEPER}`)).headers.get("location"), `${page}?done=merged&merge=${MERGE_IDS[1]}`, "A02M_RECEIPT a second merge has its own receipt");
  const oldRestore = await (await x.server.get(restoredAt)).text();
  assert.doesNotMatch(oldRestore, /It can sign in again/, "A02M_RECEIPT no stale restore success after a later merge");
  assert.match(oldRestore, /The account has changed since then\./);
  assert.ok(oldRestore.includes(`<input type="hidden" name="merge" value="${MERGE_IDS[1]}">`), "A02M_RECEIPT the current state: merged by the later merge");
  assert.match(await (await x.server.get(mergedAt)).text(), /<section class="notice" role="status"><p>The account has changed since then\./, "A02M_RECEIPT the first merge's receipt stays superseded");
  assert.match(await (await x.server.get(`${page}?done=merged&merge=${MERGE_IDS[1]}`)).text(), /<p>Merged 1 Dec 2026/, "A02M_RECEIPT the current merge's receipt still shows");
  assert.match(await (await x.server.get(`${page}?done=restored&merge=${MERGE_IDS[1]}`)).text(), /The account has changed since then\./, "A02M_RECEIPT a restore that didn't happen shows no success");
  // Restore the second merge too: both are restored now, but only the latest restore's receipt is current.
  assert.equal((await post(x, `${page}/restore`, `merge=${MERGE_IDS[1]}`)).headers.get("location"), `${page}?done=restored&merge=${MERGE_IDS[1]}`);
  assert.match(await (await x.server.get(`${page}?done=restored&merge=${MERGE_IDS[1]}`)).text(), /<p>Restored 1 Dec 2026, 13:00 Kuwait time\. It can sign in again/, "A02M_RECEIPT the latest restore's receipt shows");
  const older = await (await x.server.get(restoredAt)).text();
  assert.doesNotMatch(older, /It can sign in again/, "A02M_RECEIPT the first restore's receipt stays superseded after a second restore");
  assert.match(older, /The account has changed since then\./);
});

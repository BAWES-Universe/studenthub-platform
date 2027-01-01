import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { PeopleDirectoryRow, PeopleDirectoryStore } from "@studenthub/profile";
import type { PersonDeletionRecord } from "@studenthub/db/access";
import { createPeopleDirectory } from "../src/people-directory.js";
import type { PersonDeletionHttp } from "../src/person-deletion.js";
import { hasOperatorStaffGrant } from "../src/wiring/profile.js";
import { REAL_PROFILE_ORIGIN, REAL_PROFILE_OTHER_PERSON, REAL_PROFILE_OTHER_SESSION, REAL_PROFILE_PERSON, startRealProfileServer } from "./helpers/real-profile-server.js";

// PD-36: delete a candidate's account and restore it, from the person page (legacy admin actionDelete / actionRestore).
const person: PeopleDirectoryRow = { principalId: REAL_PROFILE_OTHER_PERSON, name: "Noor <Q>", universeName: null, arabicName: null, workStatus: null,
  nationality: null, detailsMissing: 0, civilState: "recorded", imported: false, employeeId: null, phoneLast4: null };
const IDS = ["0c8e5f0c-1111-4a6b-9c1d-000000000001", "0c8e5f0c-2222-4a6b-9c1d-000000000002"];
const base = `/workspace/people/${REAL_PROFILE_OTHER_PERSON}`, page = `${base}/delete`;

type Call = readonly [string, ...unknown[]];

async function setup(t: TestContext, options: { staff?: boolean; refuse?: string; pausedOtherwise?: boolean } = {}) {
  const calls: Call[] = [];
  const deletions: PersonDeletionRecord[] = [{ deletionId: "d-old", deletedByName: "Sara \"S\"", deletedAt: "2026-11-20T06:30:00.000Z", state: "restored", restoredByName: "Adel", restoredAt: "2026-11-21T07:00:00.000Z" }];
  let authzRef: { listGrantsForPrincipal(id: string): Promise<readonly { role: string; scope: string; orgId: string }[]> } | undefined;
  const allowed = async (actor: string, principal: string) => principal === REAL_PROFILE_OTHER_PERSON && hasOperatorStaffGrant(await authzRef!.listGrantsForPrincipal(actor));
  const store: PersonDeletionHttp["store"] = {
    async read(actor, principal) { calls.push(["read", actor, principal]); return await allowed(actor, principal) ? { deletions: [...deletions], pausedOtherwise: options.pausedOtherwise === true } : null; },
    async delete(actor, principal) {
      calls.push(["delete", actor, principal]);
      if (options.refuse) return { kind: "refused", reason: options.refuse };
      if (deletions.some((d) => d.state === "live")) return { kind: "refused", reason: "already_paused" };
      const deletionId = IDS[deletions.length - 1]!;
      deletions.unshift({ deletionId, deletedByName: "Me", deletedAt: "2026-12-31T09:00:00.000Z", state: "live", restoredByName: null, restoredAt: null });
      return { kind: "deleted", deletionId };
    },
    async restore(actor, principal, deletionId) {
      calls.push(["restore", actor, principal, deletionId]);
      const live = deletions.findIndex((d) => d.state === "live");
      if (live < 0) return { kind: "refused", reason: "not_paused" };
      if (deletions[live]!.deletionId !== deletionId) return { kind: "refused", reason: "stale_deletion" };
      deletions[live] = { ...deletions[live]!, state: "restored", restoredByName: "Me", restoredAt: "2026-12-31T10:00:00.000Z" };
      return { kind: "restored", restored: 1, leftOut: 0 };
    },
  };
  const people: PeopleDirectoryStore = { async page() { return { rows: [person], total: 1 }; }, async person(id: string) { return id === person.principalId ? person : null; } };
  const server = await startRealProfileServer(t, {
    extend: (services) => { authzRef = services.authz; return { people: createPeopleDirectory({ sessions: services.sessions, authz: services.authz, store: people, choices: async () => ({ countries: [] }), now: services.now }), personDeletion: { sessions: services.sessions, store } } as never; },
  });
  if (options.staff !== false) await server.authz.grantMany(REAL_PROFILE_PERSON, [{ orgId: "root", role: "staff", scope: "subtree" }]);
  return { server, calls, deletions };
}
type Rig = Awaited<ReturnType<typeof setup>>;
const post = (x: Rig, path: string, body: string, headers: Record<string, string> = {}, session?: string) => fetch(`${x.server.url}${path}`, { method: "POST", redirect: "manual", body,
  headers: { accept: "text/html", cookie: x.server.cookie(session), origin: REAL_PROFILE_ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded", ...headers } });
const writes = (x: Rig) => x.calls.filter((c) => c[0] !== "read");

test("PD36_PAGE staff see the deletions with who and when, escaped, and a delete form that needs a tick", async (t) => {
  const x = await setup(t);
  const response = await x.server.get(page);
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.match(html, /<h1>Delete or restore Noor &lt;Q&gt;<\/h1>/, "PD36_PAGE heading, escaped");
  assert.ok(html.includes(`<form method="post" action="${base}/delete"><h2>Delete this account</h2>`), "PD36_PAGE the delete form");
  assert.ok(html.includes('<input type="checkbox" name="confirm" value="yes" required> Delete Noor &lt;Q&gt;\'s account'), "PD36_PAGE a required confirmation");
  assert.match(html, /Nothing is erased: its pay, work, documents and history are kept, and it can be restored here\./, "PD36_PAGE says what deleting does");
  assert.ok(html.includes('<li data-state="restored"><strong>Restored</strong> by Sara &quot;S&quot;, 20 Nov 2026, 09:30 Kuwait time. Restored by Adel, 21 Nov 2026, 10:00 Kuwait time</li>'), "PD36_PAGE history");
  assert.match(html, /Password resets happen at sign-in, not here\./);
  const json = await (await fetch(x.server.url + page, { headers: { accept: "application/json", cookie: x.server.cookie() } })).json() as { person: unknown; deletions: unknown[]; pausedOtherwise: boolean };
  assert.deepEqual(json.person, { principalId: REAL_PROFILE_OTHER_PERSON, name: "Noor <Q>" });
  assert.equal(json.deletions.length, 1); assert.equal(json.pausedOtherwise, false);
  const detail = await (await x.server.get(base)).text();
  assert.ok(detail.includes(`<a class="text-link" href="${page}">Delete or restore</a>`), "PD36_PAGE the person page links here");
  const paused = await setup(t, { pausedOtherwise: true });
  const other = await (await paused.server.get(page)).text();
  assert.match(other, /<h2 id="paused">This account is paused<\/h2>/, "PD36_PAGE a merge or Access pause is named");
  assert.doesNotMatch(other, /<h2>Delete this account<\/h2>/, "PD36_PAGE and no delete form then");
});

test("PD36_FLOW delete then restore: 303s with receipts tied to the committed deletion; a revisited receipt never shows stale success", async (t) => {
  const x = await setup(t);
  const done = await post(x, page, "confirm=yes");
  assert.equal(done.status, 303);
  const deletedAt = `${page}?done=deleted&deletion=${IDS[0]}`;
  assert.equal(done.headers.get("location"), deletedAt, "PD36_FLOW the receipt names the deletion it committed");
  const after = await (await x.server.get(deletedAt)).text();
  assert.match(after, /<p>Deleted 31 Dec 2026, 12:00 Kuwait time\. It cannot sign in and companies do not see it\./, "PD36_FLOW the deletion receipt, with its time");
  assert.ok(after.includes(`<form method="post" action="${base}/delete/restore"><input type="hidden" name="deletion" value="${IDS[0]}"><button type="submit">Restore this account</button></form>`), "PD36_FLOW restore form");
  const restored = await post(x, `${base}/delete/restore`, `deletion=${IDS[0]}`);
  assert.equal(restored.status, 303);
  const restoredAt = `${page}?done=restored&deletion=${IDS[0]}`;
  assert.equal(restored.headers.get("location"), restoredAt);
  assert.match(await (await x.server.get(restoredAt)).text(), /<p>Restored 31 Dec 2026, 13:00 Kuwait time\. It can sign in again/);
  // The earlier deletion receipt, revisited after the restoration: no stale "cannot sign in", and the delete form.
  const stale = await (await x.server.get(deletedAt)).text();
  assert.doesNotMatch(stale, /It cannot sign in and companies do not see it\./, "PD36_FLOW no stale deletion success after a restore");
  assert.match(stale, /<section class="notice" role="status"><p>The account has changed since then\. Its current state is below\.<\/p><\/section>/, "PD36_FLOW says it changed");
  assert.ok(stale.includes(`<form method="post" action="${base}/delete"><h2>Delete this account</h2>`), "PD36_FLOW the current state: deletable");
  // A later deletion: the earlier restore receipt no longer says it can sign in; the new deletion is current.
  const again = await post(x, page, "confirm=yes");
  assert.equal(again.headers.get("location"), `${page}?done=deleted&deletion=${IDS[1]}`, "PD36_FLOW a second deletion has its own receipt");
  const oldRestore = await (await x.server.get(restoredAt)).text();
  assert.doesNotMatch(oldRestore, /It can sign in again/, "PD36_FLOW no stale restore success after a later deletion");
  assert.match(oldRestore, /The account has changed since then\./);
  assert.ok(oldRestore.includes(`<input type="hidden" name="deletion" value="${IDS[1]}">`), "PD36_FLOW the current state: deleted by the later deletion");
  assert.match(await (await x.server.get(deletedAt)).text(), /<section class="notice" role="status"><p>The account has changed since then\./, "PD36_FLOW the first deletion's receipt stays superseded, though the account is deleted again");
  assert.match(await (await x.server.get(`${page}?done=deleted&deletion=${IDS[1]}`)).text(), /<p>Deleted 31 Dec 2026/, "PD36_FLOW the current deletion's receipt still shows");
  assert.match(await (await x.server.get(`${page}?done=restored&deletion=${IDS[1]}`)).text(), /The account has changed since then\./, "PD36_FLOW a receipt for an operation that didn't happen shows no success");
  // Restore the second deletion too: both are restored now, but only the latest restore's receipt is current.
  assert.equal((await post(x, `${base}/delete/restore`, `deletion=${IDS[1]}`)).headers.get("location"), `${page}?done=restored&deletion=${IDS[1]}`);
  assert.match(await (await x.server.get(`${page}?done=restored&deletion=${IDS[1]}`)).text(), /<p>Restored 31 Dec 2026, 13:00 Kuwait time\. It can sign in again/, "PD36_FLOW the latest restore's receipt shows");
  const older = await (await x.server.get(restoredAt)).text();
  assert.doesNotMatch(older, /It can sign in again/, "PD36_FLOW the first restore's receipt stays superseded after a second restore");
  assert.match(older, /The account has changed since then\./);
  assert.deepEqual(writes(x), [["delete", REAL_PROFILE_PERSON, REAL_PROFILE_OTHER_PERSON], ["restore", REAL_PROFILE_PERSON, REAL_PROFILE_OTHER_PERSON, IDS[0]], ["delete", REAL_PROFILE_PERSON, REAL_PROFILE_OTHER_PERSON], ["restore", REAL_PROFILE_PERSON, REAL_PROFILE_OTHER_PERSON, IDS[1]]], "PD36_FLOW as the session's person");
});

test("PD36_REFUSE no tick, a bad deletion id, a stale form and the store's refusals change nothing and say why", async (t) => {
  const x = await setup(t);
  for (const body of ["", "confirm=no", "confirm=yes&x=1"]) {
    const response = await post(x, page, body);
    assert.equal(response.status, 400, `PD36_REFUSE delete body "${body}"`);
    assert.match(await response.text(), /Tick the box to confirm the deletion\./);
  }
  for (const body of ["", "deletion=not-a-uuid"]) assert.equal((await post(x, `${base}/delete/restore`, body)).status, 400, `PD36_REFUSE restore body "${body}"`);
  assert.deepEqual(writes(x), [], "PD36_REFUSE nothing reached the store");
  await post(x, page, "confirm=yes");
  const stale = await post(x, `${base}/delete/restore`, `deletion=${IDS[1]}`);
  assert.equal(stale.status, 409);
  assert.match(await stale.text(), /deleted again since you opened this page/);
  for (const [reason, message] of [["assigned", /current or future work assignment/], ["not_allowed", /Only an admin can delete or restore a StudentHub staff account\./], ["self_change", /your own account/]] as const) {
    const r = await setup(t, { refuse: reason });
    const response = await post(r, page, "confirm=yes");
    assert.equal(response.status, 409, `PD36_REFUSE ${reason} is 409`);
    assert.match(await response.text(), message);
  }
});

test("PD36_DENY non-staff, the person, no session, a bad id, a stray query or another site get nothing", async (t) => {
  const x = await setup(t, { staff: false });
  for (const path of [page, "/workspace/people/nobody/delete", "/workspace/people/%E0/delete"]) assert.equal((await x.server.get(path)).status, 404, `PD36_DENY ${path}`);
  assert.equal((await post(x, page, "confirm=yes")).status, 404, "PD36_DENY non-staff POST");
  assert.deepEqual(x.calls, [], "PD36_DENY no store call for a non-staff caller");
  const staff = await setup(t);
  assert.equal((await staff.server.get(page, REAL_PROFILE_OTHER_SESSION)).status, 404, "PD36_DENY the person themselves");
  assert.equal((await fetch(staff.server.url + page, { headers: { accept: "text/html" }, redirect: "manual" })).status, 401, "PD36_DENY no session");
  for (const query of ["?x=1", "?done=nope", "?done=deleted&x=1", "?done=deleted", `?done=deleted&deletion=not-a-uuid`, `?done=nope&deletion=${IDS[0]}`, `?done=deleted&deletion=${IDS[0]}&x=1`]) assert.equal((await staff.server.get(page + query)).status, 404, `PD36_DENY query ${query}`);
  assert.equal((await post(staff, `${page}?x=1`, "confirm=yes")).status, 404, "PD36_DENY POST query");
  assert.equal((await post(staff, page, "confirm=yes", {}, REAL_PROFILE_OTHER_SESSION)).status, 404, "PD36_DENY the person cannot delete themselves here");
  for (const headers of [{ origin: "https://evil.invalid" }, { "sec-fetch-site": "cross-site" }] as Record<string, string>[]) {
    const response = await post(staff, page, "confirm=yes", headers);
    assert.equal(response.status, 403, `PD36_DENY ${JSON.stringify(headers)}`);
  }
  assert.deepEqual(writes(staff), [], "PD36_DENY no write reached the store");
});

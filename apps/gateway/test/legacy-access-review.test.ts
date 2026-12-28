import assert from "node:assert/strict";
import test from "node:test";
import type { LegacyReviewRow, LegacyStaffSnapshot, PostgresLegacyAccessReview } from "@studenthub/db/legacy-access-review";
import { issueStoreGrantToken, type AccessReadStore } from "../../../packages/access/src/index.js";
import { legacyReviewWrites, mayAssignLegacyAccess } from "../../../packages/access/src/legacy-access-review.js";
import { emptyReads, fields, id, serveAccess, sessions, version } from "./legacy-access-http.js";

const queue = "/admin/access/legacy";
const preview = `${queue}/preview`, confirm = `${queue}/confirm`;
const admin = { role: "admin", scope: "subtree", orgId: "root" };
const staff = { ...admin, role: "staff" };
const key = Buffer.alloc(32, 8);
const row: LegacyReviewRow = {
  id, sourceRef: "company_contact:m-1", kind: "review", orgName: "Paper <Works>", storeName: null, role: "recruiter", scope: "self",
  contactDisplay: "Jess <script> · jess@example.invalid", reason: "access.unverified", state: "open",
  createdAt: "2026-12-01T00:00:00Z", replacedBy: null, withdrawnReason: null,
  actor: null, target: null, evidence: null, staffReason: null,
};
const person = { principalId: "person", displayName: "Jess <Taylor>", email: "new@example.invalid" };
const assign = { id, action: "assign", target: "person", reason: "Hiring team & lead", evidence: "Called owner <directly>" };
const dismiss = { id, action: "dismiss", reason: "notConfirmed" };

function fixture() {
  let lists = 0, previews = 0, changes = 0;
  const rows: LegacyReviewRow[] = [row];
  const used = new Set<string>();
  const store: Pick<PostgresLegacyAccessReview, "act" | "list"> = {
    async list(_caller, detailId, all) {
      lists++;
      if (detailId && !rows.some((item) => item.id === detailId)) return [];
      return rows.filter((item) => all || detailId || item.state === "open");
    },
    async act(_caller, request, proof) {
      if (request.id !== id) return { kind: "refused", reason: "notFound" };
      if (!proof) { previews++; return { kind: "preview", row: rows[0]!, version }; }
      if (used.has(proof.tokenId)) return { kind: "refused", reason: "token_already_used" };
      if (proof.version !== version) return { kind: "refused", reason: "state_changed" };
      used.add(proof.tokenId);
      changes++;
      return { kind: "applied" };
    },
  };
  const access = {
    sessions,
    reads: {
      ...emptyReads,
      async callerGrants(caller) { return caller === "admin" ? [admin] : caller === "staff" ? [staff] : []; },
      async person(principalId) { return principalId === person.principalId ? person : null; },
      async findPeople() { return [person, { ...person, principalId: "admin" }]; },
    } satisfies AccessReadStore,
  };
  const legacyReview = { reads: store, writes: legacyReviewWrites(store, key) };
  return { access, legacyReview, rows, counts: () => [lists, previews, changes] };
}

test("LEGACY_ASSIGN_AUTHORITY requires the Access pages and the ordinary role or store decision", () => {
  const input: LegacyStaffSnapshot = {
    callerGrants: [staff], orgId: "acme", ancestors: ["root"], storeId: null, role: "org-owner", scope: "subtree",
  };
  assert.equal(mayAssignLegacyAccess(input), false, "plain staff cannot assign subtree");
  assert.equal(mayAssignLegacyAccess({ ...input, role: "recruiter", scope: "self" }), true);
  assert.equal(mayAssignLegacyAccess({ ...input, callerGrants: [admin] }), true);
  assert.equal(mayAssignLegacyAccess({ ...input, callerGrants: [admin], ancestors: [] }), false);
  const store = { ...input, storeId: id, role: "store-manager", scope: "self" };
  assert.equal(mayAssignLegacyAccess(store), true);
  assert.equal(mayAssignLegacyAccess({ ...store, callerGrants: [{ ...admin, role: "org-owner" }] }), false);
  assert.equal(mayAssignLegacyAccess({ ...store, ancestors: [] }), false);
  assert.equal(mayAssignLegacyAccess({ ...store, callerGrants: [{ ...admin, scope: "self" }] }), false);
});

test("LEGACY_QUEUE staff-only list, history, search and disabled writes", async (t) => {
  const data = fixture();
  const request = await serveAccess(t, data);
  for (const actor of ["x", "p"]) {
    for (const path of [queue, `${queue}/history`, `${queue}/${id}?q=Jess`]) assert.equal((await request(path, actor)).status, 404);
    for (const path of [preview, confirm]) assert.equal((await request(path, actor, assign)).status, 404);
  }
  assert.deepEqual(data.counts(), [0, 0, 0]);
  assert.match(await (await request("/admin/access", "a")).text(), /href="\/admin\/access\/legacy"/);
  data.rows.unshift({ ...row, id: id.replace("1", "0"), state: "withdrawn", replacedBy: id, withdrawnReason: "policy" });
  const list = await request(queue, "s");
  assert.equal(list.status, 200);
  assert.equal(list.headers.get("cache-control"), "no-store");
  assert.match(list.headers.get("content-security-policy")!, /form-action 'self'/);
  const html = await list.text();
  assert.match(html, /Jess &lt;script&gt;/);
  assert.match(html, /Open items \(1\)/);
  assert.doesNotMatch(html, /withdrawn|<script>/);
  assert.match(await (await request(queue + "/history", "s")).text(), /History \(2\)/);
  const item = await (await request(`${queue}/${id}?q=Jess`, "a")).text();
  assert.match(item, /Claim policy changed/);
  assert.match(item, /company_contact:m-1/);
  assert.match(item, new RegExp(`href="#record-${id}"`));
  assert.match(item, /Jess &lt;Taylor&gt; · new@example\.invalid/);
  assert.doesNotMatch(item, /<option value="admin"/);
  const readOnly = await serveAccess(t, { access: data.access, legacyReview: { reads: data.legacyReview.reads } });
  const off = await (await readOnly(`${queue}/${id}`, "s")).text();
  assert.match(off, /Changes are switched off/);
  assert.doesNotMatch(off, /\/legacy\/preview/);
  assert.equal((await readOnly(preview, "s", assign)).status, 503);
});

test("LEGACY_REVIEW_CONFIRM assigns items and open offers, dismisses only by reason, and resists token replay", async (t) => {
  for (const [kind, form] of [["review", assign], ["offer", assign], ["review", dismiss]] as const) {
    const data = fixture();
    if (kind === "offer") data.rows[0] = { ...row, kind, contactDisplay: null, reason: null };
    const request = await serveAccess(t, data);
    const res = await request(preview, "a", form);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /Paper &lt;Works&gt;/);
    if (form.action === "assign") {
      assert.match(html, /Called owner &lt;directly&gt;/);
      assert.match(html, /Recruiters can review applications/);
      assert.match(html, /civil ID images before placement/);
      assert.match(html, /new@example\.invalid/);
    } else assert.match(html, /Couldn’t verify this person/);
    const token = fields(html);
    assert.deepEqual(data.counts(), [0, 1, 0]);
    assert.equal(token.version, version);
    assert.match(token.tokenId!, /^[a-f0-9]{64}$/);
    for (const [name, value] of Object.entries(token)) {
      const replacement = name === "reason" ? "duplicate" : name === "target" ? "different" : name === "evidence" ? "Changed" :
        name === "expiresAt" ? String(Number(value) + 1000) : (value[0] === "1" ? "2" : "1") + value.slice(1);
      assert.ok((await request(confirm, "a", { ...token, [name]: replacement })).status >= 400, name);
    }
    assert.equal((await request(confirm, "s", token)).status, 409);
    const other = issueStoreGrantToken({
      callerId: "admin", secret: key, held: false, now: new Date(),
      request: { action: "grant", targetPrincipalId: "person", storeId: id, reason: form.reason },
    });
    assert.equal((await request(confirm, "a", { ...token, tokenId: other.tokenId, mac: other.mac })).status, 409);
    assert.equal((await request(confirm, "a", { ...token, extra: "x" })).status, 400);
    assert.equal((await request(confirm, "a", token, { "sec-fetch-site": "cross-site" })).status, 403);
    assert.deepEqual(data.counts(), [0, 1, 0]);
    const done = await request(confirm, "a", token);
    assert.equal(done.status, 303);
    assert.equal(done.headers.get("location"), `${queue}/${id}`);
    assert.equal((await request(confirm, "a", token)).status, 409);
    assert.deepEqual(data.counts(), [0, 1, 1]);
  }
});

test("LEGACY_REVIEW_FIELDS blocks invalid previews and expired confirmations", async (t) => {
  const data = fixture();
  let now = Date.now();
  data.legacyReview.writes = legacyReviewWrites(data.legacyReview.reads, key, () => now);
  const request = await serveAccess(t, data);
  assert.equal((await request(preview, "s", assign, { origin: "https://other.invalid" })).status, 403);
  assert.equal((await request(preview, "s", { ...assign, target: "staff" })).status, 409);
  const invalid: (string | Record<string, string>)[] = [
    { ...assign, evidence: "  " }, { ...assign, reason: "X".repeat(501) }, { ...assign, evidence: "ok\u0000xx" },
    { ...assign, role: "admin" }, { ...dismiss, reason: "another" }, { ...dismiss, target: "person" },
    `${new URLSearchParams(assign)}&id=${id}`, `${new URLSearchParams(assign)}&__proto__=x`, `id=${"a".repeat(8200)}`,
  ];
  for (const form of invalid) assert.equal((await request(preview, "s", form)).status, 400);
  assert.deepEqual(data.counts(), [0, 0, 0]);
  const token = fields(await (await request(preview, "s", dismiss)).text());
  now = Number(token.expiresAt);
  assert.equal((await request(confirm, "s", token)).status, 409);
  assert.deepEqual(data.counts(), [0, 1, 0]);
});

test("LEGACY_REVIEW_EXPIRED an offer past its deadline shows as expired before the next import, with no assignment form, and staff get that answer, not a 503", async (t) => {
  const data = fixture();
  const offer: LegacyReviewRow = { ...row, kind: "offer", reason: null, contactDisplay: null, expired: true };
  data.rows.splice(0, 1, offer);
  let searches = 0, acts = 0;
  const reads = { ...data.access.reads, async findPeople() { searches++; return [person]; } };
  const store: Pick<PostgresLegacyAccessReview, "act" | "list"> = {
    list: data.legacyReview.reads.list,
    async act() { acts++; return { kind: "refused", reason: "access.offerExpired" }; },
  };
  const request = await serveAccess(t, { access: { ...data.access, reads }, legacyReview: { reads: store, writes: legacyReviewWrites(store, key) } });
  const list = await (await request(queue, "a")).text();
  assert.match(list, /expired, waiting for the next import/);
  const item = await (await request(`${queue}/${id}?q=Jess`, "a")).text();
  assert.match(item, /This invitation expired unclaimed\. The next import moves it to the staff queue/);
  assert.doesNotMatch(item, /\/legacy\/preview|Give access to/, "no assignment form");
  assert.equal(searches, 0, "no person search for an expired offer");
  const answer = await request(preview, "a", assign);
  assert.equal(answer.status, 409, "a stale preview gets a conflict, not a generic 503");
  assert.match(await answer.text(), /This invitation expired unclaimed/);
  assert.equal(acts, 1);
});

import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { refusalOnlyScreens, verifiedScreens, walk, walkPlan, walkReceipt, type BrowserPort, type Journey, type SeedPort } from "../walk/harness.js";
import { loadJourneys, selectJourneys, walkOrigin } from "../walk/run.js";
import { loadMatrix, repoRoot } from "../src/files.js";

const ORIGIN = "https://staging.studenthub.co";
const REV = "a".repeat(40);
const LANES = path.join(repoRoot(), "tools/release-matrix/walk/lanes");

function fakeDb(failSeed = false) {
  const log: string[] = [];
  const sessions = new Map<string, string>(), grants = new Set<string>(), access = new Set<string>();
  const db: SeedPort = {
    async seed(tag, personas, company, store) {
      log.push(`seed ${tag} ${company.orgId} ${store.name}`);
      if (failSeed) throw new Error("db down");
      grants.add(personas.staff.id); grants.add(personas.owner.id); access.add(personas.manager.id);
    },
    async unseed(ids) { log.push("unseed"); for (const id of ids) { grants.delete(id); access.delete(id); } for (const [t, p] of sessions) if (ids.includes(p)) sessions.delete(t); },
    async putSession(token, id) { sessions.set(token, id); log.push(`session+ ${id}`); },
    async deleteSession(token) { log.push(`session- ${sessions.get(token)}`); sessions.delete(token); },
    async leftovers(ids) {
      return { sessions: [...sessions.values()].filter((v) => ids.includes(v)).length, grants: [...grants].filter((v) => ids.includes(v)).length, storeAccess: [...access].filter((v) => ids.includes(v)).length };
    },
  };
  return { db, log, sessions };
}

function fakeBrowser() {
  const contexts: { width: number; cookie: string; closed: boolean }[] = [];
  const browser: BrowserPort = {
    async newContext(o) {
      const c = { width: o.viewport.width, cookie: "", closed: false };
      contexts.push(c);
      return {
        async addCookies(k) { c.cookie = `${k[0]!.name}@${k[0]!.domain} secure=${k[0]!.secure} httpOnly=${k[0]!.httpOnly}`; },
        async route() { /* stagingOnly itself is covered by the legacy-twin tests */ },
        async newPage() { return { width: c.width }; },
        async close() { c.closed = true; },
      };
    },
  };
  return { browser, contexts };
}

const J = (screen: string, c: string, persona: Journey["persona"], run: Journey["run"]): Journey => ({ screen, case: c, persona, run });
const base = (db: SeedPort, browser: BrowserPort) => ({ run: "42", revision: REV, origin: ORIGIN, db, browser });

test("WALK_CLEANUP: every session is deleted and the seed unwound, even when journeys fail or hand off", async () => {
  const d = fakeDb(), b = fakeBrowser();
  const result = await walk([
    J("A-08", "staff passes", "staff", async (_page, ctx) => { await ctx.pageAs("candidate", 390); }),
    J("A-09", "staff throws", "staff", async () => { throw new Error("some page text here"); }),
  ], base(d.db, b.browser));
  assert.deepEqual(result.cases.map((c) => c.status), ["pass", "walk.harness.error"]);
  assert.equal(d.sessions.size, 0);
  assert.deepEqual(result.cleanup, { sessionsLeft: 0, grantsLeft: 0, storeAccessLeft: 0 });
  assert.ok(b.contexts.every((c) => c.closed));
  assert.deepEqual(b.contexts.map((c) => c.width), [1280, 390, 1280]);
  assert.ok(b.contexts.every((c) => c.cookie === "__Host-studenthub_session@staging.studenthub.co secure=true httpOnly=true"));
  assert.equal(d.log.at(-1), "unseed");
  assert.deepEqual(d.log.filter((l) => l.startsWith("session+")), ["session+ sw42-staff", "session+ sw42-candidate", "session+ sw42-staff"]);
  assert.equal(d.log.filter((l) => l.startsWith("session-")).length, 3);
});

test("WALK_SEED_FAILED: no journey runs signed in and nothing verifies", async () => {
  const d = fakeDb(true), b = fakeBrowser();
  let ran = 0;
  const result = await walk([J("C-06", "x", "candidate", async () => { ran++; })], base(d.db, b.browser));
  assert.equal(ran, 0);
  assert.equal(result.seeded, null);
  assert.deepEqual(result.cases.map((c) => c.status), ["walk.harness.seed"]);
  assert.deepEqual(verifiedScreens(result), []);
  assert.equal(b.contexts.length, 0);
  assert.equal(d.log.at(-1), "unseed");
});

test("WALK_CODES: a fixed walk code is kept; other messages, bad records, widths, personas and timeouts become harness codes", async () => {
  const d = fakeDb(), b = fakeBrowser();
  const result = await walk([
    J("C-01", "lane code", "candidate", async () => { throw new Error("walk.recruit.board.heading"); }),
    J("C-02", "hyphen code", "candidate", async () => { throw new Error("walk.comms.U-04.structure"); }),
    J("C-03", "page text", "candidate", async () => { throw new Error("Expected 'Noor Al-Sabah' to be visible"); }),
    J("C-04", "not an error", "candidate", async () => { throw "walk.recruit.x"; }),
    J("C-05", "bad record", "candidate", async (_p, ctx) => { ctx.record("job", "has space"); }),
    J("C-06", "slow", "candidate", async () => { await new Promise((r) => setTimeout(r, 200)); }),
    J("C-07", "bad width", "candidate", async (_p, ctx) => { await ctx.pageAs("candidate", 333); }),
    J("C-08", "no admin", "candidate", async (_p, ctx) => { await ctx.pageAs("admin" as never); }),
  ], { ...base(d.db, b.browser), caseTimeoutMs: 50 });
  assert.deepEqual(result.cases.map((c) => c.status), ["walk.recruit.board.heading", "walk.comms.U-04.structure", "walk.harness.error", "walk.harness.error",
    "walk.harness.badRecord", "walk.harness.timeout", "walk.harness.persona", "walk.harness.persona"]);
  assert.equal(d.sessions.size, 0);
});

test("WALK_RESULT: ids and codes only; a screen verifies only when all its cases pass and nothing is left", async () => {
  const d = fakeDb(), b = fakeBrowser();
  const result = await walk([
    J("O-08", "first", "owner", async (_p, ctx) => { ctx.record("request", "req-1"); }),
    J("O-08", "second", "owner", async () => { throw new Error("walk.recruit.x"); }),
    J("O-09", "first", "owner", async () => undefined),
  ], base(d.db, b.browser));
  assert.deepEqual(verifiedScreens(result), ["O-09"]);
  assert.deepEqual(result.cases[0]!.created, [{ kind: "request", id: "req-1" }]);
  assert.deepEqual(Object.keys(result).sort(), ["cases", "cleanup", "finishedAt", "origin", "revision", "run", "schemaVersion", "seeded", "startedAt", "syntheticOnly"]);
  const receipt = walkReceipt(result);
  assert.ok(receipt.every((l) => /^walk [ -~]+$/.test(l)));
  assert.ok(!receipt.some((l) => /first|second/.test(l)), "the receipt carries no case title");
  assert.deepEqual(verifiedScreens({ ...result, cleanup: { sessionsLeft: 0, grantsLeft: 1, storeAccessLeft: 0 } }), []);
});

test("WALK_REFUSAL_ONLY: refusal evidence never verifies a screen, even when every refusal check passes and nothing is left", async () => {
  const d = fakeDb(), b = fakeBrowser();
  const refusal = (screen: string): Journey => ({ ...J(screen, "refused-to-others", "staff", async () => undefined), evidence: "refusal" });
  const result = await walk([refusal("A-27"), refusal("A-28"), refusal("A-29"),
    { ...J("A-06", "refused", "staff", async () => undefined), evidence: "refusal" }, J("A-06", "works", "staff", async () => undefined),
    { ...J("A-07", "typo", "staff", async () => undefined), evidence: "refusals" as never }], base(d.db, b.browser));
  assert.deepEqual(result.cases.map((c) => c.status), ["pass", "pass", "pass", "pass", "pass", "walk.harness.evidence"]);
  assert.deepEqual(result.cleanup, { sessionsLeft: 0, grantsLeft: 0, storeAccessLeft: 0 }, "cleanup is zero");
  assert.deepEqual(verifiedScreens(result), ["A-06"], "refusal-only screens are not verified; a screen with a functional case is");
  assert.deepEqual(refusalOnlyScreens(result), ["A-27", "A-28", "A-29"]);
  assert.ok(walkReceipt(result).filter((l) => / A-2[789] /.test(l)).every((l) => l.includes(" evidence=refusal ")));
});

test("WALK_PLATFORM_LANE: the platform lane's A-27, A-28 and A-29 cases are all refusal evidence, so they verify nothing", async () => {
  const { journeys } = await import(new URL("../../../../tools/release-matrix/walk/lanes/platform.mjs", import.meta.url).href) as { journeys: Journey[] };
  const admin = journeys.filter((j) => ["A-27", "A-28", "A-29"].includes(j.screen));
  assert.equal(admin.length, 3);
  assert.ok(admin.every((j) => j.evidence === "refusal"));
});

test("WALK_OPERATOR: the seed's operator root reaches every journey as ctx.operator; a seed that names none leaves it unset", async () => {
  const d = fakeDb(), b = fakeBrowser();
  const seen: unknown[] = [];
  const db: SeedPort = { ...d.db, seed: async (...a) => { await d.db.seed(...a); return { operatorOrgId: "operator-root" }; } };
  await walk([J("A-06", "sees", "staff", async (_p, ctx) => { seen.push(ctx.operator); })], base(db, b.browser));
  await walk([J("A-06", "sees", "staff", async (_p, ctx) => { seen.push(ctx.operator); })], base(d.db, b.browser));
  assert.deepEqual(seen, [{ orgId: "operator-root" }, undefined]);
});

test("WALK_PLAN: run-tagged synthetic names only; the store id is a uuid", () => {
  const p = walkPlan("7");
  assert.equal(p.tag, "sw7");
  assert.deepEqual(Object.keys(p.personas), ["candidate", "newcomer", "owner", "manager", "staff"]);
  for (const v of Object.values(p.personas)) { assert.match(v.id, /^sw7-/); assert.match(v.email, /^sw7-[a-z]+@walk\.invalid$/); assert.match(v.name, /sw7$/); }
  assert.equal(p.company.orgId, "sw7-company");
  assert.match(p.store.storeId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
});

test("WALK_CONFIG: refuses a bad run, revision, origin, journey or duplicate case", async () => {
  const d = fakeDb(), b = fakeBrowser();
  const ok = J("A-08", "x", "staff", async () => undefined);
  await assert.rejects(walk([ok], { ...base(d.db, b.browser), run: "1a" }), /walk.config.run/);
  await assert.rejects(walk([ok], { ...base(d.db, b.browser), revision: "abc" }), /walk.config.revision/);
  await assert.rejects(walk([ok], { ...base(d.db, b.browser), origin: "http://staging.studenthub.co" }), /walk.config.origin/);
  await assert.rejects(walk([J("a-8", "x", "staff", async () => undefined)], base(d.db, b.browser)), /walk.config.journey/);
  await assert.rejects(walk([J("A-08", "x", "admin" as never, async () => undefined)], base(d.db, b.browser)), /walk.config.journey/);
  await assert.rejects(walk([ok, ok], base(d.db, b.browser)), /walk.config.duplicateCase/);
  assert.equal(walkOrigin(undefined), ORIGIN);
  assert.equal(walkOrigin("https://localhost:8443"), "https://localhost:8443");
  for (const bad of ["https://studenthub.co", "http://localhost:8443", "https://localhost:8443/x", "not a url"]) assert.throws(() => walkOrigin(bad), /walk.config.origin/);
});

test("WALK_LANES: every lane journey names a matrix screen and a persona, once per case", async () => {
  const journeys = await loadJourneys(LANES);
  const screens = new Set(Object.keys(loadMatrix(repoRoot()).screens));
  assert.ok(journeys.length > 0);
  for (const j of journeys) {
    assert.ok(screens.has(j.screen), j.screen);
    assert.ok(["candidate", "newcomer", "owner", "manager", "staff"].includes(j.persona), `${j.screen} ${j.persona}`);
    assert.equal(typeof j.run, "function");
  }
  assert.equal(new Set(journeys.map((j) => `${j.screen}/${j.case}`)).size, journeys.length);
  assert.deepEqual(selectJourneys(journeys, "C-06").map((j) => j.screen), ["C-06"]);
  assert.throws(() => selectJourneys(journeys, "C-06,Z-99"), /walk.config.screens/);
});

test("WALK_DEADLINE_SIGNIN: the case deadline covers the first sign-in, and a sign-in that completes late removes its own session", async () => {
  const d = fakeDb(), b = fakeBrowser();
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const slow: SeedPort = { ...d.db, async putSession(token, id) { await gate; await d.db.putSession(token, id); } };
  let ran = 0;
  const result = await walk([J("C-06", "slow sign-in", "candidate", async () => { ran++; })], { ...base(slow, b.browser), caseTimeoutMs: 5, settleMs: 50 });
  assert.deepEqual([result.cases[0]!.status, ran], ["walk.harness.timeout", 0], "the case times out while signing in");
  assert.equal(result.cleanup.sessionsLeft, -1, "a sign-in still in flight leaves the session count unknown, never zero");
  release();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(d.sessions.size, 0, "the late session row is deleted by its own sign-in");
  assert.ok(b.contexts.every((c) => c.closed), "and its context closed");
});

test("WALK_DEADLINE_LATE_PAGE: after a case ends no sign-in starts, and one that settles within the bound leaves cleanup counted", async () => {
  const d = fakeDb(), b = fakeBrowser();
  let later: Promise<unknown> | undefined;
  const result = await walk([J("A-08", "late hand-off", "staff", async (_page, ctx) => {
    setTimeout(() => { later = ctx.pageAs("candidate").catch((e: Error) => e.message); }, 15);
    await new Promise((r) => setTimeout(r, 60));
  })], { ...base(d.db, b.browser), caseTimeoutMs: 5 });
  assert.equal(result.cases[0]!.status, "walk.harness.timeout");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(await later, "walk.harness.ended", "a hand-off after the case ended is refused");
  assert.deepEqual(result.cleanup, { sessionsLeft: 0, grantsLeft: 0, storeAccessLeft: 0 });
  assert.equal(d.sessions.size, 0);
});

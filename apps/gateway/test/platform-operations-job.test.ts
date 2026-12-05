import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { createGatewayServer } from "../src/index.js";
import { createPlatformOperations, type PlatformOperations } from "../src/platform/operations-page.js";
import { MemoryJobRunsStore, createJobRegistry, type JobName, type JobOutcome } from "../../../packages/observability/src/jobs.js";
import type { EmailDeliverySummary } from "../../../packages/db/src/postgres-email-outbox-store.js";

const NOW = new Date("2026-11-27T09:00:00.000Z");
const ADMIN = "a".repeat(43), STAFF = "s".repeat(43), COMPANY = "c".repeat(43), NONE = "n".repeat(43);
const grants: Record<string, { orgId: string; role: string }[]> = {
  a: [{ orgId: "root", role: "admin" }], s: [{ orgId: "root", role: "staff" }], c: [{ orgId: "company", role: "admin" }], n: [],
};
const quiet: EmailDeliverySummary = { waiting: 0, overdue: 0, oldestWaitingSince: null, last24Hours: { sent: 0, failed: 0, not_sent: 0, suppressed: 0 } };

async function server(t: TestContext, platformOperations?: PlatformOperations) {
  const gateway = createGatewayServer(undefined, undefined, undefined, platformOperations ? { platformOperations } as never : undefined);
  await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve));
  t.after(() => { gateway.closeAllConnections(); gateway.close(); });
  const base = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;
  return (path: string, session?: string, accept = "text/html", method = "GET") => fetch(base + path, {
    method, headers: { accept, ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}) }, redirect: "manual",
  });
}

async function rig(t: TestContext, options: { runs?: readonly [JobName, number, JobOutcome][]; throws?: boolean } = {}) {
  const store = new MemoryJobRunsStore(), reads = { grants: 0, email: 0 };
  for (const [name, minutes, outcome] of options.runs ?? []) {
    const startedAt = new Date(NOW.getTime() - minutes * 60_000);
    await store.record({ runId: `${name}-${minutes}-${outcome}`, jobName: name, startedAt, finishedAt: new Date(startedAt.getTime() + 250), durationMs: 250, outcome });
  }
  const operations = createPlatformOperations({
    sessions: { get: async id => grants[id[0]!] ? { id, personId: id[0]! } as never : undefined },
    authz: { listGrantsForPrincipal: async person => { reads.grants++; return (grants[person] ?? []).map((g, index) => ({ id: String(index), principalId: person, scope: "subtree", ...g })) as never; } },
    jobRuns: store, jobs: createJobRegistry(store, () => undefined), now: () => NOW,
    email: { deliverySummary: async () => { reads.email++; if (options.throws) throw new Error("private database failure"); return quiet; } },
  });
  return { call: await server(t, operations), reads };
}

const shape = async (response: Response) => ({ status: response.status, type: response.headers.get("content-type"), body: await response.text() });

test("OPSJOB_SHOW a scheduled job is shown as HTML, JSON and HEAD", async (t) => {
  const { call, reads } = await rig(t, { runs: [["heartbeat", 1, "succeeded"], ["missed_run_check", 1, "failed"]] });
  const htmlResponse = await call("/platform/operations/jobs/heartbeat", ADMIN);
  assert.equal(htmlResponse.status, 200, "OPSJOB_SHOW HTML status");
  assert.equal(htmlResponse.headers.get("cache-control"), "no-store"); assert.equal(htmlResponse.headers.get("vary"), "Accept");
  const html = await htmlResponse.text();
  assert.match(html, /<h1>Worker heartbeat<\/h1>/, "OPSJOB_SHOW selected job heading");
  assert.match(html, /27 Nov 2026, 11:59 Kuwait time/, "OPSJOB_SHOW last run start");
  assert.match(html, /<dt>Duration<\/dt><dd>250 ms<\/dd>/, "OPSJOB_SHOW duration");
  assert.match(html, /<dt>Outcome<\/dt><dd>Succeeded<\/dd>/, "OPSJOB_SHOW succeeded outcome");
  assert.match(html, /<dt>Schedule<\/dt><dd>On time<\/dd>/, "OPSJOB_SHOW on-time wording");
  assert.match(html, /A job is late when it has not succeeded for one and a half of its intervals\. A job whose latest run failed needs attention even when it is on schedule\./, "OPSJOB_SHOW lateness rule");
  assert.match(html, /Checked 27 Nov 2026, 12:00 Kuwait time\./); assert.match(html, /href="\/platform\/operations"/);
  assert.doesNotMatch(html, /<form|<button|<input|<select|<textarea/i, "OPSJOB_SHOW no controls");

  const failed = await (await call("/platform/operations/jobs/missed_run_check", ADMIN)).text();
  assert.match(failed, /<dt>Outcome<\/dt><dd>Failed<\/dd>/, "OPSJOB_SHOW failed outcome");
  const never = await (await call("/platform/operations/jobs/email_delivery", ADMIN)).text();
  assert.match(never, /<dt>Last run<\/dt><dd>Never run<\/dd>/); assert.doesNotMatch(never, /<dt>Outcome<\/dt>/); assert.match(never, /<dt>Schedule<\/dt><dd>Late<\/dd>/, "OPSJOB_SHOW late wording");

  const jsonResponse = await call("/platform/operations/jobs/heartbeat", ADMIN, "application/json");
  assert.match(jsonResponse.headers.get("content-type") ?? "", /^application\/json/);
  const json = await jsonResponse.json();
  assert.deepEqual(Object.keys(json), ["status", "checkedAt", "job"], "OPSJOB_SHOW JSON has only accepted keys");
  assert.deepEqual(json, { status: "ok", checkedAt: NOW.toISOString(), job: { name: "heartbeat", late: false, lastRun: { startedAt: "2026-11-27T08:59:00.000Z", durationMs: 250, outcome: "succeeded" } } });
  const head = await call("/platform/operations/jobs/heartbeat", ADMIN, "text/html", "HEAD");
  assert.equal(head.status, 200); assert.equal(await head.text(), "", "OPSJOB_SHOW HEAD has no body");
  assert.equal(reads.email, 5, "OPSJOB_SHOW one existing open read per request");
  assert.equal(reads.grants, 5, "OPSJOB_SHOW one grant read per request");
});

test("OPSJOB_READONLY detail pages accept only GET and HEAD", async (t) => {
  const { call, reads } = await rig(t);
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    assert.deepEqual(await shape(await call("/platform/operations/jobs/heartbeat", ADMIN, "text/html", method)), await shape(await call("/no/such/page", ADMIN, "text/html", method)), `OPSJOB_READONLY ${method} is unknown`);
  }
  assert.deepEqual(reads, { grants: 0, email: 0 }, "OPSJOB_READONLY rejected methods do not read services");
});

test("OPSJOB_INHERITS validates the path and selects only from one open result", async (t) => {
  const { call, reads } = await rig(t);
  for (const accept of ["text/html", "application/json"]) {
    for (const path of ["/platform/operations/jobs/not_a_job", "/platform/operations/jobs/heartbeat%2Fx"]) {
      assert.deepEqual(await shape(await call(path, ADMIN, accept)), await shape(await call("/no/such/page", ADMIN, accept)), `OPSJOB_INHERITS unknown ${path} ${accept}`);
    }
  }
  assert.equal(reads.email, 2, "OPSJOB_INHERITS an unknown valid name calls open once");
  assert.equal(reads.grants, 2, "OPSJOB_INHERITS an unknown valid name reads grants once");
  const before = { ...reads };
  for (const path of ["/platform/operations/jobs/%ZZ", "/platform/operations/jobs/Heartbeat", "/platform/operations/jobs/heartbeat?x=1"]) {
    assert.deepEqual(await shape(await call(path, ADMIN)), await shape(await call("/no/such/page", ADMIN)), `OPSJOB_INHERITS malformed ${path}`);
  }
  assert.deepEqual(reads, before, "OPSJOB_INHERITS malformed names and queries do not call open");
});

test("OPSJOB_DENY inherits operator-admin authorization and hides the service", async (t) => {
  const { call, reads } = await rig(t);
  for (const accept of ["text/html", "application/json"]) {
    for (const session of [undefined, "x".repeat(43), NONE, STAFF, COMPANY]) {
      assert.deepEqual(await shape(await call("/platform/operations/jobs/heartbeat", session, accept)), await shape(await call("/no/such/page", session, accept)), `OPSJOB_DENY ${session?.[0] ?? "signed-out"} ${accept}`);
    }
  }
  assert.equal(reads.email, 0, "OPSJOB_DENY refused callers never read email summary");
  assert.equal(reads.grants, 6, "OPSJOB_DENY only known sessions read grants");
  const noService = await server(t);
  assert.deepEqual(await shape(await noService("/platform/operations/jobs/heartbeat", ADMIN)), await shape(await noService("/no/such/page", ADMIN)), "OPSJOB_DENY missing service is unknown");
});

test("OPSJOB_PASSTHROUGH existing paths pass through and operation rows link to detail", async (t) => {
  const { call, reads } = await rig(t, { runs: [["heartbeat", 1, "succeeded"]] });
  const index = await (await call("/platform/operations", ADMIN)).text();
  assert.match(index, /<td>On time<\/td><td><a class="text-link" href="\/platform\/operations\/jobs\/heartbeat">View job<\/a><\/td>/, "OPSJOB_PASSTHROUGH row detail link");
  for (const path of ["/platform/operations/x", "/platform/operations/jobs", "/platform/operations/jobs/heartbeat/x", "/other/path"]) {
    for (const method of ["GET", "HEAD"]) assert.deepEqual(await shape(await call(path, ADMIN, "text/html", method)), await shape(await call("/no/such/page", ADMIN, "text/html", method)), `OPSJOB_PASSTHROUGH ${method} ${path}`);
  }
  assert.deepEqual(reads, { grants: 1, email: 1 }, "OPSJOB_PASSTHROUGH only the index reads services");
});

test("OPSJOB_UNAVAILABLE a throwing read uses the existing gateway error boundary", async (t) => {
  const { call, reads } = await rig(t, { throws: true });
  for (const accept of ["text/html", "application/json"]) {
    const detail = await shape(await call("/platform/operations/jobs/heartbeat", ADMIN, accept));
    const index = await shape(await call("/platform/operations", ADMIN, accept));
    assert.deepEqual(detail, index, `OPSJOB_UNAVAILABLE matches operations ${accept}`);
    assert.notEqual(detail.status, 200); assert.doesNotMatch(detail.body, /private database failure|heartbeat|at /i, "OPSJOB_UNAVAILABLE hides error and job data");
  }
  assert.deepEqual(reads, { grants: 4, email: 4 }, "OPSJOB_UNAVAILABLE each request makes one existing read");
});

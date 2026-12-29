import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { OwnerReportError, readOwnerReport } from "../src/import/owner-report.js";

// The owner report's own client handling, without a database: a connection that drops while the report holds the
// client emits `error` on the client (pg does so for a checked-out client, not the pool). The report must turn it into
// its fixed failure and destroy the client, never let the event end the process.

class FakeClient extends EventEmitter {
  readonly sent: string[] = [];
  released: unknown = "not released";
  constructor(private readonly dropAt: number) { super(); }
  async query(text: string): Promise<{ rows: unknown[] }> {
    this.sent.push(text);
    if (this.sent.length === this.dropAt) {
      // pg emits the error on the client, then rejects the pending query.
      this.emit("error", new Error("Connection terminated unexpectedly"));
      throw new Error("Connection terminated unexpectedly");
    }
    return { rows: [] };
  }
  release(error?: unknown): void { this.released = error; }
}

test("OWNER_REPORT_CLIENT_ERROR a dropped connection during the report is its fixed failure, and the broken client is destroyed", async () => {
  for (const dropAt of [1, 3, 4]) {
    const client = new FakeClient(dropAt);
    const pool = { connect: async () => client } as unknown as Parameters<typeof readOwnerReport>[0];
    await assert.rejects(readOwnerReport(pool), (error) => error instanceof OwnerReportError && error.message === "m4.owner.reportFailed",
      `a drop at statement ${dropAt} rejects with m4.owner.reportFailed`);
    assert.equal(client.released, true, `a drop at statement ${dropAt}: the client is released as broken (destroyed)`);
    assert.ok(!client.sent.includes("ROLLBACK"), `a drop at statement ${dropAt}: no ROLLBACK is sent on a broken connection`);
    assert.equal(client.listenerCount("error"), 0, `a drop at statement ${dropAt}: the listener is removed before release`);
  }
});

test("OWNER_REPORT_CLIENT_CLEAN a report that reads nothing releases the client whole and keeps no listener", async () => {
  const client = new FakeClient(0);
  const pool = { connect: async () => client } as unknown as Parameters<typeof readOwnerReport>[0];
  const report = await readOwnerReport(pool);
  assert.deepEqual(report, { imported: { companies: 0, stores: 0 }, ids: { "owner.company": [], "owner.store": [], "owner.storeAndCompany": [] } });
  assert.equal(client.released, false, "the client goes back to the pool unbroken");
  assert.equal(client.listenerCount("error"), 0, "and without the report's listener");
});

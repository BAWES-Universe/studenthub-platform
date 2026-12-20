import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { assertLoopbackDatabase } from "../src/loopback-database.js";

// The browser runners' database guard. Synthetic URLs only; the runner check below proves the refusal comes before any
// connection, against a listener that counts every connection made to it.

test("LOOPBACK_DB_ALLOWED a loopback URL, with or without sslmode, passes", () => {
  for (const url of ["postgres://u:p@localhost:5432/db", "postgresql://u:p@127.0.0.1/db", "postgres://u:p@[::1]:5432/db", "postgres://u:p@localhost/db?sslmode=disable"]) {
    assert.equal(assertLoopbackDatabase(url, {}), url);
  }
  assert.equal(assertLoopbackDatabase("postgres://u:p@localhost/db", { PGHOST: "localhost", PGHOSTADDR: "127.0.0.1" }), "postgres://u:p@localhost/db");
});

test("LOOPBACK_DB_REFUSED any other host, any routing override in the URL or the environment, and a missing or malformed URL are refused, and the refusal never shows the URL", () => {
  const cases: [string | undefined, Record<string, string>, RegExp][] = [
    [undefined, {}, /is required/],
    ["not a url", {}, /not a URL/],
    ["mysql://u:p@localhost/db", {}, /not a postgres URL/],
    ["postgres://u:secretpw@db.example.test/db", {}, /host must be/],
    ["postgres://u:secretpw@10.0.0.5/db", {}, /host must be/],
    ["postgres://u:secretpw@/db", {}, /not a URL/],
    ["postgres:///db", {}, /host must be/],
    ["postgres://u:secretpw@localhost/db?host=db.example.test", {}, /may not set host/],
    ["postgres://u:secretpw@localhost/db?HOST=db.example.test", {}, /may not set HOST/],
    ["postgres://u:secretpw@localhost/db?hostaddr=203.0.113.9", {}, /may not set hostaddr/],
    ["postgres://u:secretpw@localhost/db?host=/var/run/postgresql", {}, /may not set host/],
    ["postgres://u:secretpw@localhost/db?port=6543", {}, /may not set port/],
    ["postgres://u:secretpw@localhost/db?service=prod", {}, /may not set service/],
    ["postgres://u:secretpw@localhost/db", { PGHOST: "db.example.test" }, /PGHOST must be/],
    ["postgres://u:secretpw@localhost/db", { PGHOSTADDR: "203.0.113.9" }, /PGHOSTADDR must be/],
    ["postgres://u:secretpw@localhost/db", { PGSERVICE: "prod" }, /PGSERVICE must be unset/],
    ["postgres://u:secretpw@localhost/db", { PGSERVICEFILE: "/etc/pg_service.conf" }, /PGSERVICEFILE must be unset/],
  ];
  for (const [url, env, message] of cases) {
    assert.throws(() => assertLoopbackDatabase(url, env), (error: Error) => {
      assert.match(error.message, message, String(url));
      assert.ok(!error.message.includes("secretpw"), "the URL's password never shows");
      return true;
    });
  }
});

test("LOOPBACK_DB_BEFORE_CONNECT the ID cards runner refuses an overridden URL before it makes any connection", async () => {
  // A listener on loopback that only counts connections. The URL names it through a ?host= override, and through
  // PGHOST, so a runner that connected anyway would be counted here.
  let connections = 0;
  const server = createServer((socket) => { connections += 1; socket.destroy(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const root = path.resolve(import.meta.dirname, "../../../..");
    for (const [url, extra] of [[`postgres://u:p@localhost:${port}/db?host=127.0.0.1`, {}], [`postgres://u:p@localhost:${port}/db`, { PGSERVICE: "elsewhere" }]] as const) {
      const out = mkdtempSync(path.join(tmpdir(), "loopback-guard-"));
      const env = { ...process.env, COMMS_BROWSER_DATABASE_URL: url, DATABASE_URL: "", COMMS_ID_CARDS_BROWSER_ARTIFACTS: out, BROWSER_ACCEPTANCE_SHA: "", ...extra };
      const result = spawnSync(process.execPath, ["tools/browser-acceptance/comms-id-cards.mjs"], { cwd: root, env, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" });
      assert.equal(result.status, 1, `the runner fails\n${result.stdout}${result.stderr}`);
      const evidence = JSON.parse(readFileSync(path.join(out, "evidence.json"), "utf8")) as { valid: boolean; blocker: string; cases: { status: string }[] };
      assert.equal(evidence.valid, false, "the run is invalid");
      assert.match(evidence.blocker, /^loopback database: /, "the guard is the blocker");
      assert.ok(evidence.cases.every((c) => c.status === "NOT_RUN"), "no case ran");
    }
    assert.equal(connections, 0, "no connection reached the listener");
  } finally { server.close(); }
});

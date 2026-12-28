/**
 * Preload for the direct-run drop control (see comms-drop-control.mjs), loaded with `node --import`. Each part is
 * switched on by its own variable; every other query runs as usual. Synthetic control only.
 *
 * - CONTROL_DROP_MODE=slow|hang holds back the runner's own DROP DATABASE of a database starting with
 *   CONTROL_DROP_MATCH: slow sends it CONTROL_DROP_DELAY_MS late, hang never sends it.
 * - CONTROL_OTHER_SERVER=1 makes every connection to the maintenance database `postgres` look like another server, as an
 *   endpoint that changed after the fixture was created would: the identity query answers "1", a catalog lookup of a
 *   database starting with CONTROL_DROP_MATCH answers that it is gone, and the runner's own DROP DATABASE of such a
 *   database returns normally without reaching the real server (the name is absent "there"), so the fixture survives. The fixture's own pool (on its own database) is
 *   left alone, so the identity bound at creation is the real one.
 * - CONTROL_QUERY_LOG=<file> appends one JSON line per identity query, backend termination or DROP DATABASE, naming the
 *   client it ran on (a serial number per pg.Client), so the control can see which connection did what.
 */
import { appendFileSync } from "node:fs";
import pg from "pg";

const mode = process.env.CONTROL_DROP_MODE, match = process.env.CONTROL_DROP_MATCH;
if (mode !== undefined && mode !== "slow" && mode !== "hang") throw new Error("CONTROL_DROP_MODE is slow or hang");
if (!/^[a-z][a-z0-9_]{0,40}$/.test(match ?? "")) throw new Error("CONTROL_DROP_MATCH is a database name prefix");
const delay = Number(process.env.CONTROL_DROP_DELAY_MS ?? "3000");
if (!Number.isSafeInteger(delay) || delay <= 0) throw new Error("CONTROL_DROP_DELAY_MS is a whole number of milliseconds");
const otherServer = process.env.CONTROL_OTHER_SERVER === "1", log = process.env.CONTROL_QUERY_LOG;
const statement = `DROP DATABASE IF EXISTS "${match}`;
const IDENTITY = /system_identifier/, WATCHED = /system_identifier|pg_terminate_backend|^DROP DATABASE/;
const ids = new WeakMap();
let next = 0;
const query = pg.Client.prototype.query;
pg.Client.prototype.query = function (text, ...rest) {
  const sql = typeof text === "string" ? text : text?.text;
  if (typeof sql !== "string") return query.call(this, text, ...rest);
  if (log && WATCHED.test(sql)) {
    if (!ids.has(this)) ids.set(this, ++next);
    appendFileSync(log, JSON.stringify({ client: ids.get(this), database: this.database, sql: sql.slice(0, 120), values: Array.isArray(rest[0]) ? rest[0] : [] }) + "\n");
  }
  if (otherServer && this.database === "postgres") {
    if (IDENTITY.test(sql)) return Promise.resolve({ rows: [{ id: "1" }], rowCount: 1 });
    const values = Array.isArray(rest[0]) ? rest[0] : [];
    if (/FROM pg_database WHERE datname = \$1/.test(sql) && typeof values[0] === "string" && values[0].startsWith(match)) return Promise.resolve({ rows: [], rowCount: 0 });
    if (sql.startsWith(statement)) return Promise.resolve({ rows: [], rowCount: 0 });
  }
  if (mode && sql.startsWith(statement)) {
    if (mode === "hang") return new Promise(() => {});
    return new Promise((resolve) => setTimeout(resolve, delay)).then(() => query.call(this, text, ...rest));
  }
  return query.call(this, text, ...rest);
};

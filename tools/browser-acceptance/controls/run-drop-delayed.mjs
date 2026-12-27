/**
 * Preload for the direct-run drop control (see comms-drop-control.mjs), loaded with `node --import`.
 * It holds back the runner's own DROP DATABASE of its run database, as a slow or stuck PostgreSQL would:
 * CONTROL_DROP_MODE=slow sends it CONTROL_DROP_DELAY_MS late, and CONTROL_DROP_MODE=hang never sends it. Only the
 * statement isolated-import-database sends for a database starting with CONTROL_DROP_MATCH is held; every other query,
 * the catalog check included, runs as usual. Synthetic control only.
 */
import pg from "pg";

const mode = process.env.CONTROL_DROP_MODE, match = process.env.CONTROL_DROP_MATCH;
if (mode !== "slow" && mode !== "hang") throw new Error("CONTROL_DROP_MODE is slow or hang");
if (!/^[a-z][a-z0-9_]{0,40}$/.test(match ?? "")) throw new Error("CONTROL_DROP_MATCH is a database name prefix");
const delay = Number(process.env.CONTROL_DROP_DELAY_MS ?? "3000");
if (!Number.isSafeInteger(delay) || delay <= 0) throw new Error("CONTROL_DROP_DELAY_MS is a whole number of milliseconds");
const statement = `DROP DATABASE IF EXISTS "${match}`;
const query = pg.Client.prototype.query;
pg.Client.prototype.query = function (text, ...rest) {
  if (typeof text !== "string" || !text.startsWith(statement)) return query.call(this, text, ...rest);
  if (mode === "hang") return new Promise(() => {});
  return new Promise((resolve) => setTimeout(resolve, delay)).then(() => query.call(this, text, ...rest));
};

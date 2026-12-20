/**
 * The one database guard for the browser acceptance runners: a runner creates, migrates and drops databases, so it may
 * only ever reach a disposable PostgreSQL on this machine's loopback interface. The guard runs before the first
 * connection, and checks the endpoint the pg driver would actually use, not only the URL's authority:
 *
 * - the URL's host must be `localhost`, `127.0.0.1` or `::1` (an empty host is refused, because the driver would then
 *   fall back to PGHOST);
 * - the URL may carry no query parameter except `sslmode`, because the driver lets `?host=`, `?hostaddr=`, `?port=`,
 *   `?service=` and the like override the authority (postgres://localhost/x?host=elsewhere connects to elsewhere);
 * - the environment may not redirect it: PGHOST and PGHOSTADDR must be unset or loopback, and PGSERVICE and
 *   PGSERVICEFILE must be unset.
 *
 * A refusal names the rule and the setting, never the URL (it may hold a password).
 */
const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1"]);
const ALLOWED_QUERY = new Set(["sslmode"]);

export function assertLoopbackDatabase(url: string | undefined, env: Readonly<Record<string, string | undefined>> = process.env): string {
  if (!url) throw new Error("loopback database: a database URL (a disposable loopback PostgreSQL) is required");
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw new Error("loopback database: the database URL is not a URL"); }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") throw new Error("loopback database: the database URL is not a postgres URL");
  const host = parsed.hostname.replace(/^\[(.*)\]$/, "$1");
  if (!LOOPBACK.has(host)) throw new Error("loopback database: the database URL's host must be localhost, 127.0.0.1 or ::1");
  for (const key of parsed.searchParams.keys()) {
    if (!ALLOWED_QUERY.has(key.toLowerCase())) throw new Error(`loopback database: the database URL may not set ${key}; only sslmode is allowed, so nothing overrides the loopback host`);
  }
  for (const name of ["PGHOST", "PGHOSTADDR"]) {
    const value = env[name];
    if (value !== undefined && value !== "" && !LOOPBACK.has(value)) throw new Error(`loopback database: ${name} must be unset or loopback`);
  }
  for (const name of ["PGSERVICE", "PGSERVICEFILE"]) {
    if (env[name] !== undefined && env[name] !== "") throw new Error(`loopback database: ${name} must be unset`);
  }
  return url;
}

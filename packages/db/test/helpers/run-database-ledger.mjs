import { existsSync, readFileSync } from "node:fs";

// For mutation harnesses that sweep up after a child suite run: positive ownership of each database, never a prefix.
// Before each CREATE the child appends `INTENT <name>` to its run's ledger file, and right after the CREATE commits it
// appends `CREATED <name>` (helpers/isolated-import-database's `given` and `onCreated`). A sweep drops exactly the
// recorded, well-formed names, quoted as identifiers. A name with no record (even one under the run's own prefix), a
// malformed line, a record with no intent before it, and an intent whose CREATE may have committed without its record
// are never acted on; the sweep reports each one instead. To find a name with no record, the sweep also lists the run's
// exact prefix, but only to report what it finds: nothing is ever dropped on a prefix match.

/**
 * A run's ledger, read and checked against `own`, the run's exact naming (a RegExp anchored at both ends): `created`
 * names were intended and recorded as created; `uncommitted` names were intended with no record of their CREATE
 * committing; `rejected` lines are malformed, longer than an identifier, outside `own`, or a record with no intent.
 */
/** The application_name a run's suite gives its admin (CREATE DATABASE) connection: `<prefix>admin`, at most 63 characters. */
export function adminApplicationName(prefix) {
  const tag = `${prefix}admin`;
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(tag)) throw new Error(`not a run's admin tag: ${tag}`);
  return tag;
}

export function readRunLedger(file, own) {
  if (!(own instanceof RegExp) || !own.source.startsWith("^") || !own.source.endsWith("$")) throw new Error("a run's naming must be an anchored RegExp");
  const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((line) => line !== "") : [];
  const intended = new Set(), created = new Set(), rejected = [];
  for (const line of lines) {
    const m = /^(INTENT|CREATED) ([^ ]+)$/.exec(line);
    if (!m || m[2].length > 63 || !own.test(m[2]) || (m[1] === "CREATED" && !intended.has(m[2]))) { rejected.push(line); continue; }
    (m[1] === "INTENT" ? intended : created).add(m[2]);
  }
  return { created: [...created], uncommitted: [...intended].filter((n) => !created.has(n)), rejected };
}

/**
 * Drops exactly the databases a ledger records as created, over `client` (a pg client on a maintenance database), and
 * nothing else. `prefix` is the run's exact database prefix (`<p>_<run>_`): every database under it that the ledger does
 * not account for is reported by name and left untouched, so a sweep with an otherwise valid ledger does not pass
 * silently. Call it once the run's child is gone. A SIGKILL can land while the child's CREATE DATABASE is still
 * running on the server, and that statement would commit after any check; so first every backend still running the
 * exact CREATE of an uncommitted intent is ended, until none is left. Throws, naming each ambiguous entry (a rejected
 * line, an uncommitted intent whose database exists anyway, an unrecorded database under the prefix), after the drops; otherwise returns the names it found
 * and dropped (a recorded database its run already dropped is not among them).
 */
export async function dropRecordedDatabases(client, { created, uncommitted, rejected }, prefix) {
  if (typeof prefix !== "string" || !/^[a-z][a-z0-9]*_[a-z0-9]+_$/.test(prefix)) throw new Error(`a run's database prefix is required: ${prefix}`);
  // The run's admin connections carry the tag `<prefix>admin` (adminApplicationName below) from the moment they connect,
  // before any statement shows in pg_stat_activity. Every such backend on the maintenance database is ended first, until
  // none is left, so a CREATE the server has been sent but does not show yet cannot commit after the checks below. The
  // statement-text pass after it covers a run whose suite does not tag its admin connection.
  const tag = adminApplicationName(prefix);
  let tagged = 1;
  for (let i = 0; i < 200 && tagged > 0; i++) {
    const { rowCount } = await client.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1 AND datname = 'postgres' AND pid <> pg_backend_pid()", [tag]);
    tagged = rowCount;
    if (tagged > 0) await new Promise((resolve) => setTimeout(resolve, 25));
  }
  if (tagged > 0) throw new Error(`a backend tagged ${tag} did not end`);
  for (const name of uncommitted) {
    const statement = `CREATE DATABASE ${client.escapeIdentifier(name)}`;
    let left = 1;
    for (let i = 0; i < 200 && left > 0; i++) {
      const { rowCount } = await client.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query = $1 AND pid <> pg_backend_pid()", [statement]);
      left = rowCount;
      if (left > 0) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (left > 0) throw new Error(`the CREATE DATABASE of ${name} did not end`);
  }
  const there = created.length
    ? (await client.query("SELECT datname FROM pg_database WHERE datname = ANY($1) ORDER BY 1", [created])).rows.map((r) => r.datname)
    : [];
  for (const name of there) await client.query(`DROP DATABASE IF EXISTS ${client.escapeIdentifier(name)} WITH (FORCE)`);
  const ambiguous = uncommitted.length
    ? (await client.query("SELECT datname FROM pg_database WHERE datname = ANY($1) ORDER BY 1", [uncommitted])).rows.map((r) => r.datname)
    : [];
  const known = new Set([...created, ...uncommitted]);
  const stray = (await client.query("SELECT datname FROM pg_database WHERE starts_with(datname, $1) ORDER BY 1", [prefix])).rows
    .map((r) => r.datname).filter((name) => !known.has(name));
  const problems = [...rejected.map((line) => `ledger line ${JSON.stringify(line)} rejected, nothing done for it`),
    // Handoff: nothing here can prove the run made it (its CREATE may have committed with the acknowledgement lost, or
    // another session may be making it), so it is never dropped by a sweep. The harness keeps the ledger as the record.
    ...ambiguous.map((name) => `${name} has no record that its CREATE committed, so it is left untouched (operator: keep the run's ledger, and once no run can still be creating it, drop it by this exact name)`),
    ...stray.map((name) => `${name} is under the run's prefix with no ledger record, so it is left untouched`)];
  if (problems.length) throw new Error(problems.join("; "));
  return there;
}

/** Sends `signal` to process group `pid`; a group that is already gone is not an error. */
function signalGroup(pid, signal) { try { process.kill(-pid, signal); } catch (error) { if (error.code !== "ESRCH") throw error; } }
/**
 * Brings a process group that its owner is about to SIGKILL to a point where nothing its runs made is left unrecorded,
 * and leaves it stopped (SIGSTOP) for the kill. A kill that lands after a CREATE DATABASE committed but before the run
 * appended `CREATED <name>` leaves a database the sweep must refuse (an uncommitted intent), so the owner of a deliberate
 * kill closes that window first. Each round, with the group stopped:
 * - it waits until no backend tagged with one of the runs' admin tags (`<prefix>admin`) is running a statement, the same
 *   three polls in a row. It never ends one: a statement the group already sent finishes on the server by itself, and
 *   ending a CREATE in its commit could cut off the very acknowledgement the run needs to write its record;
 * - if a database then exists for an intent its ledger does not yet record as created (its CREATE committed, its record
 *   not yet written), the group is let run for a moment (SIGCONT) to write it, and stopped again.
 * `pid` is a process group, a list of them, or a function that returns the live ones; it, `prefixes()` and `ledgers()`
 * are read afresh each round, since the group may start a run or record a database while it runs. With no live group
 * there is nothing in flight, and it returns at once. Throws if `rounds` pass, or a tagged statement is still running
 * after `busyMs`; the group is left stopped either way, and the caller kills it. `processes: true` signals each pid as one
 * process rather than as a group (for a child that shares its parent's group).
 */
export async function quiesceGroup(pid, client, { prefixes, ledgers, rounds = 200, runMs = 25, busyMs = 30_000, processes = false }) {
  const groups = typeof pid === "function" ? pid : () => [pid].flat();
  const signalAll = (signal) => { for (const group of groups()) signalGroup(processes ? -group : group, signal); };
  if (typeof pid === "function" && !groups().length) return 0;
  signalAll("SIGSTOP");
  for (let round = 0; round < rounds; round++) {
    const tags = prefixes().map(adminApplicationName);
    for (let quiet = 0, deadline = Date.now() + busyMs; quiet < 3;) {
      const { rows } = await client.query("SELECT pid FROM pg_stat_activity WHERE application_name = ANY($1::text[]) AND state <> 'idle' AND pid <> pg_backend_pid()", [tags]);
      quiet = rows.length ? 0 : quiet + 1;
      if (rows.length && Date.now() > deadline) throw new Error(`a backend tagged ${tags.join(" or ")} was still running a statement after ${busyMs} ms (${rows.map((r) => r.pid).join(", ")})`);
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    const intents = ledgers().flatMap((ledger) => ledger.uncommitted);
    const { rows } = await client.query("SELECT datname FROM pg_database WHERE datname = ANY($1::text[])", [intents]);
    if (!rows.length) return round;
    signalAll("SIGCONT");
    await new Promise((resolve) => setTimeout(resolve, runMs));
    signalAll("SIGSTOP");
  }
  throw new Error(`process group ${groups().join(", ")} still had a committed CREATE with no record after ${rounds} rounds`);
}

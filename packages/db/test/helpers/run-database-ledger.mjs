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
 *
 * `pid` is a process group, a list of them, or a function that returns the live ones; it, `prefixes()` and `ledgers()`
 * are read afresh each round, since the group may start a run or record a database while it runs. With no live group
 * there is nothing in flight, and it returns at once. `processes: true` signals each pid as one process rather than as a
 * group (for a child that shares its parent's group).
 *
 * It owns its probe client (`connect()` returns a connected pg client) and its deadline (`deadlineMs`). It settles by
 * that deadline whatever its probes do: once the deadline passes it sends no signal, ever, even when a probe it already
 * sent answers later; it ends its client (destroying the socket if the end does not settle within a second) and
 * rejects with an error whose `expired` is true. It also rejects, sending nothing more, if `rounds` pass or a tagged
 * statement still runs after `busyMs`. The group is left stopped either way, and the caller kills it.
 * `until`, a promise its caller settles once the target is gone (reaped, so its pid may be reused), ends the call at
 * once: it resolves with -1 and sends nothing more, however far its probes got.
 * `onSignal(signal, target)` is told of every signal it sends; `probeDelayMs` delays each probe (both for controls only).
 */
export async function quiesceGroup(pid, connect, { prefixes, ledgers, deadlineMs = 45_000, rounds = 200, runMs = 25, busyMs = 30_000, processes = false, onSignal, probeDelayMs = 0, until }) {
  const groups = typeof pid === "function" ? pid : () => [pid].flat();
  if (typeof pid === "function" && !groups().length) return 0;
  let expired = false, client;
  const deadlineAt = Date.now() + deadlineMs;
  const send = (signal) => {
    if (expired) return;
    for (const group of groups()) { signalGroup(processes ? -group : group, signal); onSignal?.(signal, group); }
  };
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const probe = async (text, values) => {
    if (probeDelayMs) await pause(probeDelayMs);
    if (expired) throw new Error("the quiesce has expired");
    return client.query(text, values);
  };
  const work = (async () => {
    send("SIGSTOP");
    const connected = await connect();
    // A connect that answers only after the deadline is ended here; the finally below has already run without it.
    if (expired) { await closeProbe(connected); throw new Error("the quiesce has expired"); }
    client = connected;
    for (let round = 0; round < rounds && !expired; round++) {
      const tags = prefixes().map(adminApplicationName);
      for (let quiet = 0, busyUntil = Date.now() + busyMs; quiet < 3;) {
        const { rows } = await probe("SELECT pid FROM pg_stat_activity WHERE application_name = ANY($1::text[]) AND state <> 'idle' AND pid <> pg_backend_pid()", [tags]);
        quiet = rows.length ? 0 : quiet + 1;
        if (rows.length && Date.now() > busyUntil) throw new Error(`a backend tagged ${tags.join(" or ")} was still running a statement after ${busyMs} ms (${rows.map((r) => r.pid).join(", ")})`);
        await pause(15);
      }
      const intents = ledgers().flatMap((ledger) => ledger.uncommitted);
      const { rows } = await probe("SELECT datname FROM pg_database WHERE datname = ANY($1::text[])", [intents]);
      if (!rows.length) return round;
      // The group is let run only when it can be stopped again well before the deadline: a SIGCONT whose SIGSTOP the
      // deadline would suppress would leave it running until the caller's SIGKILL. Otherwise it expires here, stopped.
      if (Date.now() + runMs + RESUME_MARGIN_MS >= deadlineAt) throw Object.assign(new Error(`it did not finish within its ${deadlineMs} ms deadline (no time left to let the group run and stop it again)`), { expired: true });
      send("SIGCONT");
      await pause(runMs);
      // A resume starts only with time to spare, so this stop comes before the deadline. Should the host stall past it
      // anyway, the stop is suppressed like any other signal, and the caller's SIGKILL, which follows the deadline at
      // once, ends the group.
      send("SIGSTOP");
    }
    throw new Error(`process group ${groups().join(", ")} still had a committed CREATE with no record after ${rounds} rounds`);
  })();
  let timer;
  const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(`it did not finish within its ${deadlineMs} ms deadline`), { expired: true })), deadlineMs); });
  const gone = until ? Promise.resolve(until).then(() => -1) : new Promise(() => undefined);
  try { return await Promise.race([work, deadline, gone]); }
  finally {
    // From here on nothing is sent, whatever the work still awaiting a probe does; its rejection is not lost, only not waited for.
    expired = true;
    clearTimeout(timer);
    work.catch(() => undefined);
    if (client) await closeProbe(client);
  }
}
/** The time a resume must leave before the deadline, beyond its own `runMs`. */
const RESUME_MARGIN_MS = 50;
/** Ends a probe client within a second, destroying its socket if the end does not settle (a probe may still be pending). */
async function closeProbe(client) {
  let bound;
  const ended = client.end().then(() => true, () => true);
  const settled = await Promise.race([ended, new Promise((resolve) => { bound = setTimeout(() => resolve(false), 1_000); })]);
  clearTimeout(bound);
  if (!settled) client.connection?.stream?.destroy();
}

/**
 * Self-check of quiesceGroup's deadline, for each harness that uses it (a control). A real process group (a sleeping
 * child of its own) is quiesced through a stand-in probe client: its activity probes answer at once (no tagged statement
 * running), and its database probe answers only after 600 ms, always showing a committed CREATE with no record, so the
 * work, once that probe answers, would let the group run (SIGCONT) and stop it again. With a 200 ms deadline the call must reject as expired at the deadline, its client must be ended, and
 * no signal may be sent after it settles, though the probe answers later. The group is killed afterwards. Returns what
 * it saw; throws with the reason if any of it does not hold.
 */
export async function checkQuiesceDeadline(spawnSleeper) {
  const sleeper = spawnSleeper();
  const signals = [];
  let ended = false;
  const stand = {
    query: async (text) => {
      if (!text.includes("pg_database")) return { rows: [] };
      await new Promise((resolve) => setTimeout(resolve, 600));
      return { rows: [{ datname: "x" }] };
    },
    end: async () => { ended = true; },
  };
  const started = Date.now();
  let error, settledAt;
  try {
    await quiesceGroup(sleeper.pid, async () => stand, { prefixes: () => ["chk_r0_"], ledgers: () => [{ uncommitted: ["x"] }], deadlineMs: 200, onSignal: (signal) => signals.push({ signal, at: Date.now() }) });
  } catch (e) { error = e; } finally { settledAt = Date.now(); }
  // The database probe answers at about 650 ms; the SIGCONT and SIGSTOP would follow it.
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  try { process.kill(-sleeper.pid, "SIGKILL"); } catch { /* already gone */ }
  const problems = [];
  if (!error?.expired) problems.push(`it did not reject as expired (${error?.message ?? "it resolved"})`);
  if (settledAt - started > 1_500) problems.push(`it settled after ${settledAt - started} ms, not at its 200 ms deadline`);
  if (!ended) problems.push("its probe client was not ended");
  const late = signals.filter((s) => s.at >= settledAt);
  if (late.length) problems.push(`it sent ${late.map((s) => s.signal).join(", ")} after it settled`);
  if (signals.map((s) => s.signal).join() !== "SIGSTOP") problems.push(`it sent ${signals.map((s) => s.signal).join(", ")}, not only the first SIGSTOP`);
  if (problems.length) throw new Error(`quiesceGroup's deadline: ${problems.join("; ")}`);
  return { settledMs: settledAt - started, signals: signals.length };
}

/** A process's state letter from /proc (`T` when stopped), or undefined when it cannot be read. */
function processState(pid) {
  try { return /^\d+ \(.*\) (\S)/.exec(readFileSync(`/proc/${pid}/stat`, "utf8"))?.[1]; } catch { return undefined; }
}
/**
 * Self-check of the resume near the deadline (a control, run by each harness with checkQuiesceDeadline). The stand-in
 * database probe answers at about 150 ms with a committed CREATE still unrecorded, so the next step would be to let the
 * group run; with a 210 ms deadline that resume could not be stopped again in time. The call must expire without
 * sending SIGCONT, leaving the group stopped (its state `T`) when it settles and after; a SIGCONT whose SIGSTOP the
 * deadline then suppressed would leave it running until the caller's kill. Throws with the reason if that does not hold.
 */
export async function checkQuiesceResumeNearDeadline(spawnSleeper) {
  const sleeper = spawnSleeper();
  const signals = [];
  const stand = {
    query: async (text) => {
      if (!text.includes("pg_database")) return { rows: [] };
      await new Promise((resolve) => setTimeout(resolve, 150));
      return { rows: [{ datname: "x" }] };
    },
    end: async () => undefined,
  };
  let error;
  const states = [];
  try {
    await quiesceGroup(sleeper.pid, async () => stand, { prefixes: () => ["chk_r0_"], ledgers: () => [{ uncommitted: ["x"] }], deadlineMs: 210, onSignal: (signal) => signals.push(signal) });
  } catch (e) { error = e; }
  states.push(processState(sleeper.pid));
  await new Promise((resolve) => setTimeout(resolve, 500));
  states.push(processState(sleeper.pid));
  try { process.kill(-sleeper.pid, "SIGKILL"); } catch { /* already gone */ }
  const problems = [];
  if (!error?.expired) problems.push(`it did not expire (${error?.message ?? "it resolved"})`);
  if (signals.includes("SIGCONT")) problems.push(`it let the group run with no time to stop it again (${signals.join(", ")})`);
  if (states.some((state) => state !== "T")) problems.push(`the group was not left stopped (states ${states.join(", ")})`);
  if (problems.length) throw new Error(`quiesceGroup's resume near the deadline: ${problems.join("; ")}`);
  return { signals: signals.length, states };
}

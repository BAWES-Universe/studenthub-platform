import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { main, postgresTarget, type CliDeps, type M4Receipt } from "../../../tools/legacy-import/src/m4-cli.js";
import { M4_SOURCES, type M4Report, type M4Table } from "../../../tools/legacy-import/src/m4-run.js";
import { fixtureIds } from "./legacy-fixture-ids.js";
import { isolatedImportDatabase, variantsOf, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// M-1 dry-run journey (release matrix gate `dryRun`): legacy candidates through the operator CLI
// (plan, keycheck, write, replay, promote, promote again) on synthetic rows shaped like the legacy
// candidate table and its lookups, against a migrated test database. Every candidate is either an
// imported profile snapshot or set aside under a named rule, by legacy id; a value the platform
// refuses is imported as not recorded with its rule; contact values are staged only for imported
// people and promoted only to linked accounts. Receipts carry counts and rule codes only.
// Synthetic data only: no legacy copy is read and nothing here is a rehearsal on staging.
// It runs in a database of its own (helpers/isolated-import-database): created, migrated and
// proven fresh before any write, used by the test and every CLI connection, and dropped
// afterwards, so the marker, snapshots, staged contacts and promotions it checks are its own,
// read whole, and nothing shared is deleted. The file is named postgres-* so test:db also runs it
// in the serial lane.

const URL = process.env.DATABASE_URL ?? "";
const ACTOR = createHash("sha256").update("legacy-import:m1-dry-run").digest("hex");
const NOW = "2026-12-09T06:00:00.000Z";
const KEYS = { digest: randomBytes(32), civilId: randomBytes(32) };
const KEY_ENV = { M4_CONTACT_DIGEST_KEY: KEYS.digest.toString("base64"), M4_CIVIL_ID_ENCRYPTION_KEY: KEYS.civilId.toString("base64") };
/** A fresh database of this test's own, with the operator organization. */
async function isolated(t: TestContext): Promise<IsolatedImportDatabase & { operator: string }> {
  const db = await isolatedImportDatabase(URL, "m1", (drop) => t.after(drop));
  const operator = `import-operator-${randomUUID()}`;
  await db.pool.query("INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, 'Operator', NULL)", [operator]);
  return Object.assign(db, { operator });
}

/** A staging-marked target with its civil ID key provisioned, the CLI's deps, and the receipts it wrote. */
async function harness(db: IsolatedImportDatabase & { operator: string }, sourcesOf: () => Record<M4Table, Row[]>) {
  const { pool, operator } = db;
  const dir = mkdtempSync(path.join(tmpdir(), "m1-dry-run-"));
  const { rows: [marker] } = await pool.query<{ target_id: string }>("INSERT INTO legacy_import_target (environment) VALUES ('staging') RETURNING target_id::text");
  writeFileSync(path.join(dir, "refresh.json"), JSON.stringify({ ok: true, startedAt: "2026-12-09T01:00:00.000Z", finishedAt: "2026-12-09T01:05:00.000Z", totalRows: 1 }));
  const revision = "b".repeat(40), artifact = "d".repeat(64);
  const env = {
    M4_OUTPUT_DIR: path.join(dir, "out"), M4_REVISION: revision, M4_ARTIFACT_DIGEST: artifact, M4_TARGET_ID: marker!.target_id, M4_OPERATOR_ORG_ID: operator,
    LEGACY_REFRESH_REPORT: path.join(dir, "refresh.json"), LEGACY_REFRESH_LOCK: path.join(dir, "lock"),
    M4_IMPORT_ACTOR: ACTOR, M4_DATABASE_URL: db.url, ...KEY_ENV,
  };
  // The legacy reader answers only the CLI's own allowlisted statements, from the synthetic rows.
  const reads: string[] = [];
  const deps = (extra: Record<string, string> = {}): CliDeps => ({
    env: { ...env, ...extra, M4_INVOCATION: randomUUID() },
    lock: async () => ({ held: true, release: () => undefined }),
    reader: () => ({ rows: async (sql) => { reads.push(sql); return sourcesOf()[/FROM `([a-z_]+)`$/.exec(sql)![1] as M4Table]; } }),
    // Every CLI connection is to this test's own database, or the run fails.
    target: (e) => postgresTarget(db.own(e.M4_DATABASE_URL), ACTOR, operator, { digest: KEYS.digest, civilId: Buffer.from(e.M4_CIVIL_ID_ENCRYPTION_KEY!, "base64") }),
    provenance: () => ({ head: revision, clean: true, artifact }),
    now: () => new Date(NOW),
    log: () => undefined,
    error: () => undefined,
  });
  const file = (d: CliDeps, kind: string, what: "receipt" | "report") => JSON.parse(readFileSync(path.join(dir, "out", `${d.env.M4_INVOCATION}.${kind}.${what}.json`), "utf8"));
  const run = async (mode: string, extra: Record<string, string> = {}) => {
    const d = deps(extra);
    const exit = await main([mode], d);
    return { exit, invocation: d.env.M4_INVOCATION!, receipt: file(d, mode, "receipt") as M4Receipt, report: () => file(d, mode, "report") as M4Report };
  };
  const files = () => readdirSync(path.join(dir, "out")).map((name) => ({ name, text: readFileSync(path.join(dir, "out", name), "utf8") }));
  // Only this run's files; the database is dropped by its owner.
  const close = async () => { rmSync(dir, { recursive: true, force: true }); };
  return { run, files, reads, close };
}

type Row = Record<string, unknown>;

/** Legacy-shaped candidates, one per M-1 rule, plus the lookups they reference. Other M-4 tables are empty. */
function legacy(c: number, r: string): Record<M4Table, Row[]> {
  const empty = Object.fromEntries(Object.keys(M4_SOURCES).map((t) => [t, []])) as unknown as Record<M4Table, Row[]>;
  const id = (n: number) => c + n;
  const person = (n: number, extra: Row = {}): Row => ({
    candidate_id: id(n), deleted: 0, candidate_name: "Test Person", candidate_language_pref: "en", candidate_birth_date: "2000-01-15",
    country_id: c, university_id: c, candidate_area_uuid: `${r}-a1`,
    candidate_phone: `+9655${String(id(n)).slice(-7)}`, profile_url: `m1-${r}-${n}`, candidate_civil_id: `2${String(id(n)).slice(-11)}`, candidate_civil_need_verification: 0,
    candidate_email: `m1-${r}-${n}@example.invalid`, candidate_email_verification: 1, ...extra,
  });
  const shared = { candidate_phone: "+96559999999", profile_url: `m1-${r}-shared`, candidate_civil_id: `3${String(c).slice(-11)}`, candidate_email: `m1-${r}-shared@example.invalid` };
  return {
    ...empty,
    country: [{ country_id: c, country_name_en: `Country ${r}`, country_nationality_name_en: `National ${r}` }],
    university: [{ university_id: c, university_name_en: `University ${r}`, deleted: 0 }, { university_id: c + 1, university_name_en: `Closed ${r}`, deleted: 1 }],
    area: [{ area_uuid: `${r}-a1`, area_name_en: `Area ${r}` }],
    candidate: [
      person(0),
      person(1), person(1, { candidate_name: "Twin Person" }),
      person(2, { deleted: 1 }),
      person(3, { candidate_name: "Single", candidate_phone: "12", profile_url: "Bad Handle!" }),
      person(4, { candidate_birth_date: "2015-01-15", candidate_civil_id: "123", candidate_email: "not an address" }),
      person(5, { country_id: c + 99, ...shared }),
      person(6, { university_id: c + 1, ...shared }),
      person(7, { candidate_birth_date: "not-a-date", candidate_email_verification: "x" }),
      person(8, { candidate_id: null }),
    ],
  };
}

/** Every row of the tables a write touches, as text, for an exact before/after comparison. */
const rowsOf = async (pool: IsolatedImportDatabase["pool"]) => (await pool.query<{ row: string }>(
  `SELECT 's' || s::text AS row FROM legacy_candidate_snapshots s UNION ALL SELECT 'm' || m::text FROM legacy_id_maps m
   UNION ALL SELECT 'c' || c::text FROM legacy_candidate_contacts c ORDER BY 1`)).rows.map((x) => x.row);
/** Every row a promote touches, as text. */
const promotionRows = async (pool: IsolatedImportDatabase["pool"]) => (await pool.query<{ row: string }>(
  `SELECT 'p' || p::text AS row FROM legacy_contact_promotions p UNION ALL SELECT 'f' || f::text FROM person_profiles f
   UNION ALL SELECT 'u' || u::text FROM principals u ORDER BY 1`)).rows.map((x) => x.row);
const byStep = (report: M4Report) => Object.fromEntries(report.steps.map((s) => [s.step, s]));

test("M-1 dry run: every candidate is a snapshot or set aside by rule; refused values are not recorded; contacts follow imported people", async (t) => {
  const db = await isolated(t), { pool } = db;
  const c = await fixtureIds(pool), r = randomUUID().slice(0, 8);
  const sources = legacy(c, r);
  const h = await harness(db, () => sources);
  const id = (n: number) => String(c + n);
  try {
    assert.throws(() => db.own(URL), /isolation/, "a connection to the shared database is refused");
    for (const other of variantsOf(db.url)) assert.throws(() => db.own(other), /isolation/, "the same name on another server, user or option is refused");
    assert.equal(db.own(db.url), db.url);
    const plan = await h.run("plan");
    assert.equal(plan.exit, 0);
    const planned = byStep(plan.report());
    // Set aside (not imported), by legacy id; the row with no usable id is counted only.
    const setAside = { "candidate.duplicateId": [id(1), id(1)], "candidate.archived": [id(2)] };
    // Imported, with the refused value not recorded.
    const notRecorded = {
      "candidate.nameRule": [id(3)], "candidate.underMinimumAge": [id(4)], "candidate.unknownReference": [id(5)],
      "candidate.inactiveReference": [id(6)], "candidate.badValue": [id(7)],
    };
    assert.deepEqual(planned.candidate!.issueIds, { ...setAside, ...notRecorded }, "candidate rules by legacy id");
    assert.deepEqual([planned.candidate!.rules["candidate.badId"], planned.candidate!.legacy, planned.candidate!.mapped], [1, 10, 6]);
    assert.equal(planned.candidate!.mapped + Object.values(setAside).flat().length + 1, planned.candidate!.legacy, "every candidate row is imported or set aside");
    assert.deepEqual(planned.candidate_contact!.issueIds, {
      "contact.phoneRule": [id(3)], "contact.handleRule": [id(3)], "contact.civilIdRule": [id(4)], "contact.emailRule": [id(4)],
      "contact.phoneDuplicate": [id(5), id(6)], "contact.handleDuplicate": [id(5), id(6)], "contact.civilIdDuplicate": [id(5), id(6)],
      "contact.emailDuplicate": [id(5), id(6)], "contact.badValue": [id(7)],
    }, "contact rules by legacy id");
    // 5 and 6 lose every value to the duplicate rule, so only 0, 3, 4 and 7 have a staged row.
    assert.equal(planned.candidate_contact!.mapped, 4, "a duplicated value is staged for no one");

    assert.equal((await h.run("keycheck")).exit, 0);
    const write = await h.run("write", { M4_EXPECTED_PLAN: plan.receipt.plan! });
    assert.deepEqual([write.exit, write.receipt.status], [0, "ok"]);
    // The database is this test's own, so every table is read whole, unfiltered.
    const { rows: snaps } = await pool.query<{ id: string; snapshot: Record<string, unknown> }>(
      "SELECT legacy_candidate_id AS id, snapshot FROM legacy_candidate_snapshots ORDER BY 1");
    assert.deepEqual(snaps.map((x) => x.id), [0, 3, 4, 5, 6, 7].map(id), "exactly the imported candidates have a snapshot");
    const { rows: maps } = await pool.query("SELECT legacy_table, legacy_id FROM legacy_id_maps ORDER BY 1, 2");
    // The whole id map: the imported candidates and the lookups they reference (the closed
    // university too: catalogues keep inactive items), nothing else.
    assert.deepEqual(maps.map((x) => [x.legacy_table, x.legacy_id]), [["area", `${r}-a1`], ...[0, 3, 4, 5, 6, 7].map((n) => ["candidate", id(n)]),
      ["country", id(0)], ["university", id(0)], ["university", id(1)]], "and exactly they are in the id map, with their lookups and nothing else");
    // A value the platform refuses is not recorded; the rest of the row is kept.
    const snap = Object.fromEntries(snaps.map((x) => [x.id, x.snapshot]));
    const pick = (n: number) => { const x = snap[id(n)]!; return [x.candidate_name, x.candidate_birth_date, x.nationality_name, x.university_name]; };
    assert.deepEqual(pick(0), ["Test Person", "2000-01-15", `National ${r}`, `University ${r}`]);
    assert.deepEqual(pick(3), [null, "2000-01-15", `National ${r}`, `University ${r}`], "a refused name is not recorded");
    assert.deepEqual(pick(4), ["Test Person", null, `National ${r}`, `University ${r}`], "an under-age birth date is not recorded");
    assert.deepEqual(pick(5), ["Test Person", "2000-01-15", null, `University ${r}`], "an unknown country is not recorded");
    assert.deepEqual(pick(6), ["Test Person", "2000-01-15", `National ${r}`, null], "a closed university is not recorded");
    assert.deepEqual(pick(7), ["Test Person", null, `National ${r}`, `University ${r}`], "an unreadable birth date is not recorded");
    const { rows: staged } = await pool.query(
      `SELECT legacy_candidate_id AS id, phone IS NOT NULL AS phone, profile_handle IS NOT NULL AS handle, civil_country IS NOT NULL AS civil, verified_email_hmac IS NOT NULL AS email
         FROM legacy_candidate_contacts ORDER BY 1`);
    assert.deepEqual(staged.map((x) => [x.id, x.phone, x.handle, x.civil, x.email]), [
      [id(0), true, true, true, true], [id(3), false, false, true, true], [id(4), true, true, false, false], [id(7), true, true, true, false],
    ], "staged values: only imported people, refused and duplicated values left out");

    // Replay: unchanged, row for row.
    const written = await rowsOf(pool);
    const replay = await h.run("write", { M4_EXPECTED_PLAN: plan.receipt.plan! });
    assert.equal(replay.exit, 0);
    assert.deepEqual(await rowsOf(pool), written, "a replay changes no snapshot, id map or staged contact row");
    for (const s of replay.report().steps.filter((x) => x.step.startsWith("candidate"))) assert.deepEqual([s.write!.inserted, s.write!.unchanged], [0, s.mapped], `replay of ${s.step}`);

    // Promote to linked accounts only: 0 and 3 have staged values; 5 is linked but has none; 4 and 7 are not linked.
    for (const n of [0, 3, 5]) {
      const who = `m1-${r}-${n}-principal`;
      await pool.query("INSERT INTO principals (id, display_name, email) VALUES ($1, 'Test Person', $2)", [who, `m1-${r}-${n}@example.invalid`]);
      await pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'staff')", [who, id(n), "a".repeat(64)]);
    }
    const accepted = { M4_ACCEPTED_WRITE: replay.invocation, M4_EXPECTED_PLAN: plan.receipt.plan! };
    const promote = await h.run("promote", accepted);
    assert.deepEqual([promote.exit, promote.receipt.status], [0, "ok"]);
    assert.deepEqual(promote.receipt.promotion, {
      promoted: 2, skipped: {}, phone: { promoted: 1, none: 1 }, handle: { promoted: 1, none: 1 }, civilId: { promoted: 2 }, email: { promoted: 2 },
    }, "promotion counts: the linked people with staged values, value by value");
    const { rows: promoted } = await pool.query("SELECT principal_id FROM legacy_contact_promotions ORDER BY 1");
    assert.deepEqual(promoted.map((x) => x.principal_id), [`m1-${r}-0-principal`, `m1-${r}-3-principal`], "only linked accounts with staged values are promoted");
    const promotedRows = await promotionRows(pool);
    const again = await h.run("promote", accepted);
    assert.deepEqual([again.exit, again.receipt.promotion!.promoted], [0, 0], "a second promote finds nothing pending");
    assert.deepEqual(await promotionRows(pool), promotedRows, "and changes no promotion, profile or principal row");

    // Nothing private leaves the run.
    // Every well-formed fixture civil ID (the short refused "123" would match unrelated text).
    const civilIds = [...new Set(sources.candidate.map((x) => String(x.candidate_civil_id)).filter((v) => v.length === 12))];
    assert.equal(civilIds.length, 7, "the scan covers each well-formed civil ID: six people's own and the shared one");
    const values = ["Test Person", "Twin Person", "Single", "@example.invalid", "+9655", "Bad Handle", `m1-${r}`, "2000-01-15", "2015-01-15", `National ${r}`, ...civilIds];
    for (const f of h.files()) {
      for (const v of values) assert.ok(!f.text.includes(v), `${f.name} carries no legacy value`);
      if (f.name.endsWith(".receipt.json")) for (let n = 0; n <= 8; n++) assert.ok(!f.text.includes(id(n)) && !f.text.includes(r), `${f.name} carries no legacy id`);
    }
  } finally {
    await h.close();
  }
});

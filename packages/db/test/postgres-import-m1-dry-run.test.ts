import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { runMigrations } from "@studenthub/db";
import { main, postgresTarget, type CliDeps, type M4Receipt } from "../../../tools/legacy-import/src/m4-cli.js";
import { M4_SOURCES, type M4Report, type M4Table } from "../../../tools/legacy-import/src/m4-run.js";
import { fixtureIds } from "./legacy-fixture-ids.js";

// M-1 dry-run journey (release matrix gate `dryRun`): legacy candidates through the operator CLI
// (plan, keycheck, write, replay, promote, promote again) on synthetic rows shaped like the legacy
// candidate table and its lookups, against a migrated test database. Every candidate is either an
// imported profile snapshot or set aside under a named rule, by legacy id; a value the platform
// refuses is imported as not recorded with its rule; contact values are staged only for imported
// people and promoted only to linked accounts. Receipts carry counts and rule codes only.
// Synthetic data only: no legacy copy is read and nothing here is a rehearsal on staging.
// The file is named postgres-* so test:db runs it in the serial lane (--test-concurrency=1): it
// owns the singleton legacy_import_target marker and clears staged contact rows outside its own
// id block before promote, so no other suite that uses either (import-m4-run, import-person-contacts,
// import-legacy-documents, all in a later lane) may run at the same time.

const URL = process.env.DATABASE_URL ?? "";
const ACTOR = createHash("sha256").update("legacy-import:m1-dry-run").digest("hex");
const NOW = "2026-12-09T06:00:00.000Z";
const KEYS = { digest: randomBytes(32), civilId: randomBytes(32) };
const KEY_ENV = { M4_CONTACT_DIGEST_KEY: KEYS.digest.toString("base64"), M4_CIVIL_ID_ENCRYPTION_KEY: KEYS.civilId.toString("base64") };
let pool: pg.Pool, operator: string;
before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  operator = `import-operator-${randomUUID()}`;
  await pool.query("INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, 'Operator', NULL)", [operator]);
});
after(async () => pool.end());

/** A staging-marked target with its civil ID key provisioned, the CLI's deps, and the receipts it wrote. */
async function harness(sourcesOf: () => Record<M4Table, Row[]>) {
  const dir = mkdtempSync(path.join(tmpdir(), "m1-dry-run-"));
  await pool.query("DELETE FROM legacy_import_target");
  const { rows: [marker] } = await pool.query<{ target_id: string }>("INSERT INTO legacy_import_target (environment) VALUES ('staging') RETURNING target_id::text");
  writeFileSync(path.join(dir, "refresh.json"), JSON.stringify({ ok: true, startedAt: "2026-12-09T01:00:00.000Z", finishedAt: "2026-12-09T01:05:00.000Z", totalRows: 1 }));
  const revision = "b".repeat(40), artifact = "d".repeat(64);
  const env = {
    M4_OUTPUT_DIR: path.join(dir, "out"), M4_REVISION: revision, M4_ARTIFACT_DIGEST: artifact, M4_TARGET_ID: marker!.target_id, M4_OPERATOR_ORG_ID: operator,
    LEGACY_REFRESH_REPORT: path.join(dir, "refresh.json"), LEGACY_REFRESH_LOCK: path.join(dir, "lock"),
    M4_IMPORT_ACTOR: ACTOR, M4_DATABASE_URL: URL, ...KEY_ENV,
  };
  // The legacy reader answers only the CLI's own allowlisted statements, from the synthetic rows.
  const reads: string[] = [];
  const deps = (extra: Record<string, string> = {}): CliDeps => ({
    env: { ...env, ...extra, M4_INVOCATION: randomUUID() },
    lock: async () => ({ held: true, release: () => undefined }),
    reader: () => ({ rows: async (sql) => { reads.push(sql); return sourcesOf()[/FROM `([a-z_]+)`$/.exec(sql)![1] as M4Table]; } }),
    target: (e) => postgresTarget(e.M4_DATABASE_URL!, ACTOR, operator, { digest: KEYS.digest, civilId: Buffer.from(e.M4_CIVIL_ID_ENCRYPTION_KEY!, "base64") }),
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
  const close = async () => {
    await pool.query("ALTER TABLE legacy_import_target DISABLE TRIGGER legacy_import_target_civil_key_check_once");
    await pool.query("DELETE FROM legacy_import_target");
    await pool.query("ALTER TABLE legacy_import_target ENABLE TRIGGER legacy_import_target_civil_key_check_once");
    rmSync(dir, { recursive: true, force: true });
  };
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

const byStep = (report: M4Report) => Object.fromEntries(report.steps.map((s) => [s.step, s]));

test("M-1 dry run: every candidate is a snapshot or set aside by rule; refused values are not recorded; contacts follow imported people", async () => {
  const c = await fixtureIds(pool), r = randomUUID().slice(0, 8);
  const sources = legacy(c, r);
  const h = await harness(() => sources);
  const id = (n: number) => String(c + n);
  try {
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
    const range = [c, c + 9];
    const { rows: snaps } = await pool.query<{ id: string; snapshot: Record<string, unknown> }>(
      "SELECT legacy_candidate_id AS id, snapshot FROM legacy_candidate_snapshots WHERE legacy_candidate_id::bigint BETWEEN $1 AND $2 ORDER BY 1", range);
    assert.deepEqual(snaps.map((x) => x.id), [0, 3, 4, 5, 6, 7].map(id), "exactly the imported candidates have a snapshot");
    const { rows: maps } = await pool.query("SELECT legacy_id FROM legacy_id_maps WHERE legacy_table = 'candidate' AND legacy_id::bigint BETWEEN $1 AND $2 ORDER BY 1", range);
    assert.deepEqual(maps.map((x) => x.legacy_id), [0, 3, 4, 5, 6, 7].map(id), "and exactly they are in the id map");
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
         FROM legacy_candidate_contacts WHERE legacy_candidate_id::bigint BETWEEN $1 AND $2 ORDER BY 1`, range);
    assert.deepEqual(staged.map((x) => [x.id, x.phone, x.handle, x.civil, x.email]), [
      [id(0), true, true, true, true], [id(3), false, false, true, true], [id(4), true, true, false, false], [id(7), true, true, true, false],
    ], "staged values: only imported people, refused and duplicated values left out");

    // Replay: unchanged.
    const replay = await h.run("write", { M4_EXPECTED_PLAN: plan.receipt.plan! });
    assert.equal(replay.exit, 0);
    for (const s of replay.report().steps.filter((x) => x.step.startsWith("candidate"))) assert.deepEqual([s.write!.inserted, s.write!.unchanged], [0, s.mapped], `replay of ${s.step}`);

    // Promote to linked accounts only: 0 and 3 have staged values; 5 is linked but has none; 4 and 7 are not linked.
    for (const n of [0, 3, 5]) {
      const who = `m1-${r}-${n}-principal`;
      await pool.query("INSERT INTO principals (id, display_name, email) VALUES ($1, 'Test Person', $2)", [who, `m1-${r}-${n}@example.invalid`]);
      await pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'staff')", [who, id(n), "a".repeat(64)]);
    }
    // Rows another suite staged are not this write's input (promote refuses them); this lane is serial.
    await pool.query("DELETE FROM legacy_candidate_contacts WHERE NOT (legacy_candidate_id::bigint BETWEEN $1 AND $2)", range);
    const accepted = { M4_ACCEPTED_WRITE: replay.invocation, M4_EXPECTED_PLAN: plan.receipt.plan! };
    const promote = await h.run("promote", accepted);
    assert.deepEqual([promote.exit, promote.receipt.status], [0, "ok"]);
    assert.deepEqual(promote.receipt.promotion, {
      promoted: 2, skipped: {}, phone: { promoted: 1, none: 1 }, handle: { promoted: 1, none: 1 }, civilId: { promoted: 2 }, email: { promoted: 2 },
    }, "promotion counts: the linked people with staged values, value by value");
    const { rows: promoted } = await pool.query("SELECT principal_id FROM legacy_contact_promotions WHERE principal_id LIKE $1 ORDER BY 1", [`m1-${r}-%`]);
    assert.deepEqual(promoted.map((x) => x.principal_id), [`m1-${r}-0-principal`, `m1-${r}-3-principal`], "only linked accounts with staged values are promoted");
    const again = await h.run("promote", accepted);
    assert.deepEqual([again.exit, again.receipt.promotion!.promoted], [0, 0], "a second promote finds nothing pending");

    // Nothing private leaves the run.
    const values = ["Test Person", "Twin Person", "Single", "@example.invalid", "+9655", "Bad Handle", `m1-${r}`, "2000-01-15", "2015-01-15", `National ${r}`];
    for (const f of h.files()) {
      for (const v of values) assert.ok(!f.text.includes(v), `${f.name} carries no legacy value`);
      if (f.name.endsWith(".receipt.json")) assert.ok(!f.text.includes(id(0)) && !f.text.includes(r), `${f.name} carries no legacy id`);
    }
  } finally {
    await h.close();
  }
});

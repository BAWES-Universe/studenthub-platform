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

// M-3 dry-run journey (release matrix gate `dryRun`): the identity link report through the operator
// CLI after a synthetic M-4 run. Candidates are imported (plan, keycheck, write), linked by staff,
// promoted, and then `linkreport` lists every rule by legacy id in the private report: unlinked,
// linked but not imported, linked to more than one principal over time, a contact value another
// person already holds, and a verified address that does not match the linked account. The receipt
// carries totals and counts only, and the report run writes nothing. Synthetic data only: no legacy
// copy is read and nothing here is a rehearsal on staging. It runs in a database of its own
// (helpers/isolated-import-database): created, migrated and proven fresh before any write, used by
// the test and every CLI connection, and dropped afterwards, so the report it checks is whole and
// unfiltered and nothing shared is deleted. The file is named postgres-* so test:db also runs it in
// the serial lane.
const URL = process.env.DATABASE_URL ?? "";
const ACTOR = createHash("sha256").update("legacy-import:m3-dry-run").digest("hex");
const NOW = "2026-12-09T06:00:00.000Z";
const KEYS = { digest: randomBytes(32), civilId: randomBytes(32) };
const KEY_ENV = { M4_CONTACT_DIGEST_KEY: KEYS.digest.toString("base64"), M4_CIVIL_ID_ENCRYPTION_KEY: KEYS.civilId.toString("base64") };
/** A fresh database of this test's own, with the operator organization. */
async function isolated(t: TestContext): Promise<IsolatedImportDatabase & { operator: string }> {
  const db = await isolatedImportDatabase(URL, "m3", (drop) => t.after(drop));
  const operator = `import-operator-${randomUUID()}`;
  await db.pool.query("INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, 'Operator', NULL)", [operator]);
  return Object.assign(db, { operator });
}

/** A staging-marked target with its civil ID key provisioned, the CLI's deps, and the receipts it wrote. */
async function harness(db: IsolatedImportDatabase & { operator: string }, sourcesOf: () => Record<M4Table, Row[]>) {
  const { pool, operator } = db;
  const dir = mkdtempSync(path.join(tmpdir(), "m3-dry-run-"));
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


const linkAs = async (pool: IsolatedImportDatabase["pool"], principal: string, id: string) => {
  await pool.query("INSERT INTO legacy_account_links (principal_id, legacy_candidate_id, linked_by_ref, method) VALUES ($1, $2, $3, 'staff')", [principal, id, "a".repeat(64)]);
  await pool.query("INSERT INTO legacy_account_link_events (principal_id, legacy_candidate_id, kind, actor_ref, method) VALUES ($1, $2, 'linked', $3, 'staff')", [principal, id, "a".repeat(64)]);
};
const unlinkAs = async (pool: IsolatedImportDatabase["pool"], principal: string, id: string) => {
  await pool.query("DELETE FROM legacy_account_links WHERE principal_id = $1", [principal]);
  await pool.query("INSERT INTO legacy_account_link_events (principal_id, legacy_candidate_id, kind, actor_ref, method) VALUES ($1, $2, 'unlinked', $3, 'staff')", [principal, id, "a".repeat(64)]);
};

test("M-3 dry run: after import, links and promotion, the link report names every rule by legacy id and the receipt counts only", async (t) => {
  const db = await isolated(t), { pool } = db;
  const c = await fixtureIds(pool), r = randomUUID().slice(0, 8);
  const all = legacy(c, r);
  // Seven clean candidates from the M-1 template, each with its own contact values; 6 is archived in legacy.
  const template = all.candidate[0]!;
  const clean = (n: number, extra: Row = {}): Row => ({ ...template, candidate_id: c + n, candidate_phone: `+9655${String(c + n).slice(-7)}`,
    profile_url: `m1-${r}-${n}`, candidate_civil_id: `2${String(c + n).slice(-11)}`, candidate_email: `m1-${r}-${n}@example.invalid`, ...extra });
  const sources = { ...all, candidate: [clean(0), clean(1), clean(2), clean(3), clean(4), clean(5), clean(6, { deleted: 1 })] };
  const h = await harness(db, () => sources);
  const id = (n: number) => String(c + n);
  const principal = (n: string) => `m3-${r}-${n}`;
  try {
    assert.throws(() => db.own(URL), /isolation/, "a connection to the shared database is refused");
    for (const other of variantsOf(db.url)) assert.throws(() => db.own(other), /isolation/, "the same name on another server, user or option is refused");
    assert.equal(db.own(db.url), db.url);
    const plan = await h.run("plan");
    assert.equal(plan.exit, 0);
    assert.equal((await h.run("keycheck")).exit, 0);
    const write = await h.run("write", { M4_EXPECTED_PLAN: plan.receipt.plan! });
    assert.deepEqual([write.exit, write.receipt.status], [0, "ok"]);
    const { rows: imported } = await pool.query("SELECT legacy_candidate_id AS id FROM legacy_candidate_snapshots ORDER BY 1");
    assert.deepEqual(imported.map((x) => x.id), [0, 1, 2, 3, 4, 5].map(id), "0 to 5 imported, 6 archived");

    const people = [
      ["clean", `m1-${r}-0@example.invalid`], ["taken", `m1-${r}-2@example.invalid`], ["mismatch", `other-${r}@example.invalid`],
      ["archived", `a-${r}@example.invalid`], ["first", `f-${r}@example.invalid`], ["second", `m1-${r}-5@example.invalid`], ["holder", `h-${r}@example.invalid`],
    ];
    for (const [n, email] of people) await pool.query("INSERT INTO principals (id, display_name, email) VALUES ($1, 'Test Person', $2)", [principal(n!), email]);
    await linkAs(pool, principal("clean"), id(0));        // linked, promoted cleanly: in no rule
    await unlinkAs(pool, principal("clean"), id(0));      // one person relinking is not linked to several
    await linkAs(pool, principal("clean"), id(0));
    // 1 stays unlinked.
    await linkAs(pool, principal("taken"), id(2));        // its staged phone is already someone else's
    await pool.query("INSERT INTO person_profiles (principal_id, phone, phone_written_at) VALUES ($1, $2, clock_timestamp())",
      [principal("holder"), sources.candidate[2]!.candidate_phone]);
    await linkAs(pool, principal("mismatch"), id(3));     // the account's address is not the candidate's verified one
    await linkAs(pool, principal("archived"), id(6));     // linked to a candidate the import does not carry
    await linkAs(pool, principal("first"), id(5));        // linked, unlinked, then linked to someone else
    await unlinkAs(pool, principal("first"), id(5));
    await linkAs(pool, principal("second"), id(5));
    // 4 is imported and never linked, like 1.

    const promote = await h.run("promote", { M4_ACCEPTED_WRITE: write.invocation, M4_EXPECTED_PLAN: plan.receipt.plan! });
    assert.deepEqual([promote.exit, promote.receipt.status], [0, "ok"]);

    // Every table in this test's own database, each row's whole content (the import tables, the
    // target marker, principals and profiles included): an insert, delete or update in place
    // anywhere changes a digest.
    const { rows: all } = await pool.query<{ t: string }>("SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
    const named = all.map((x) => x.t);
    for (const t of ["public.legacy_import_target", "public.principals", "public.person_profiles", "public.legacy_id_maps", "public.legacy_account_links",
      "public.legacy_account_link_events", "public.legacy_contact_promotions", "public.legacy_candidate_snapshots", "public.legacy_candidate_contacts"]) assert.ok(named.includes(t), t);
    const digests = async () => Object.fromEntries(await Promise.all(named.map(async (t) => [t,
      (await pool.query(`SELECT count(*)::int AS n, md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS digest FROM ${t} x`)).rows[0]] as const)));
    const before = await digests();
    const report = await h.run("linkreport");
    assert.deepEqual([report.exit, report.receipt.status], [0, "ok"]);
    assert.deepEqual(await digests(), before, "the link report changes no row in any table");

    // The report is database-wide, and the database is this test's own: the lists are exact, unfiltered.
    const ids = (report.report() as unknown as { ids: Record<string, string[]> }).ids;
    assert.deepEqual(ids, {
      "link.unlinked": [id(1), id(4)],
      "link.notImported": [id(6)],
      "link.multiplePrincipals": [id(5)],
      "link.contactTaken": [id(2)],
      "link.emailMismatch": [id(3)],
    }, "every rule by legacy id; the clean link is in none");
    // The receipt counts what the private report lists, and nothing more.
    const links = report.receipt.links!;
    // The whole receipt block, exactly: 0 to 5 imported; 0, 2, 3 and 5 linked among them (6 is linked but not imported).
    assert.deepEqual(links, { imported: 6, linked: 4,
      rules: { "link.unlinked": 2, "link.notImported": 1, "link.multiplePrincipals": 1, "link.contactTaken": 1, "link.emailMismatch": 1 } }, "the receipt totals and counts each rule");

    // Nothing private leaves the run: receipts carry no legacy id, principal or value; reports no principal or value.
    const civilIds = [0, 1, 2, 3, 4, 5, 6].map((n) => `2${String(c + n).slice(-11)}`);
    const values = ["Test Person", "@example.invalid", "+9655", `m1-${r}`, `m3-${r}`, "2000-01-15", ...civilIds];
    for (const f of h.files()) {
      for (const v of values) assert.ok(!f.text.includes(v), `${f.name} carries no legacy value or principal`);
      if (f.name.endsWith(".receipt.json")) assert.ok([0, 1, 2, 3, 4, 5, 6].every((n) => !f.text.includes(id(n))) && !f.text.includes(r), `${f.name} carries no legacy id`);
    }
  } finally {
    await h.close();
  }
});

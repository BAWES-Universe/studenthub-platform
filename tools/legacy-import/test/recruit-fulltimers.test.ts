import assert from "node:assert/strict";
import test from "node:test";

import {
  RECRUIT_FULLTIMER_REVISION, RECRUIT_FULLTIMER_SOURCES, RecruitInputError, catalogueKey, fulltimerCounts, fulltimerLookupIds, planFulltimers,
  readRecruitFulltimerSources, recruitFulltimerSourceSql, type RecruitFulltimerSources,
} from "../src/recruit-fulltimers.js";
import type { LegacyReader } from "../src/twin/journey.js";

// Synthetic rows only: names, phones and emails below are invented.
const U1 = "11111111-1111-4111-8111-111111111111", U2 = "22222222-2222-4222-8222-222222222222";
const ft = (uuid: string, extra: Record<string, unknown> = {}) => ({
  fulltimer_uuid: uuid, fulltimer_name: "Test Person", fulltimer_phone: "+96550000001", fulltimer_email: "t@example.invalid",
  nationality_id: 5, country_id: 5, university_id: 0, fulltimer_area_uuid: "area-1", fulltimer_latitude: "29.3", fulltimer_longitude: "47.9",
  fulltimer_gender: 2, fulltimer_birth_date: "2000-01-31", fulltimer_employed: 0, fulltimer_driving_license: 1,
  fulltimer_current_salary: "300", fulltimer_expected_salary: "400", currency_code: "KWD", fulltimer_pdf_cv: "cv/x.pdf",
  fulltimer_created_datetime: "2025-01-01 12:00:00", fulltimer_updated_datetime: "2025-01-02 12:00:00", ...extra,
});
const sources = (over: Partial<Record<keyof RecruitFulltimerSources, Record<string, unknown>[]>> = {}): RecruitFulltimerSources => ({
  fulltimer: [ft(U1)],
  fulltimer_tags: [{ fulltimer_tags_id: 2, fulltimer_uuid: U1, tag: "retail" }, { fulltimer_tags_id: 1, fulltimer_uuid: U1, tag: "sales" }],
  fulltimer_skill: [{ fulltimer_skill_id: "1", fulltimer_uuid: U1, skill: "Excel", deleted: 0 }, { fulltimer_skill_id: "2", fulltimer_uuid: U1, skill: "Gone", deleted: 1 }],
  fulltimer_experience: [{ fulltimer_experience_id: "1", fulltimer_uuid: U1, experience: "Two years in retail", deleted: 0 }],
  ...over,
});
const C5 = "c0000000-0000-4000-8000-000000000005", A1 = "a0000000-0000-4000-8000-000000000001", N9 = "b0000000-0000-4000-8000-000000000009";
const CAT = new Map([[catalogueKey("country", "5"), C5], [catalogueKey("area", "area-1"), A1], [catalogueKey("university", "9"), N9]]);
const TODAY = "2026-12-03";
const plan = (s: RecruitFulltimerSources) => planFulltimers(s, CAT, TODAY);
const codes = (s: RecruitFulltimerSources) => plan(s).issues.map((i) => `${i.legacyRef}:${i.code}`);

test("each table is read with a fixed column list", () => {
  assert.equal(recruitFulltimerSourceSql("fulltimer_tags"), "SELECT JSON_OBJECT('fulltimer_tags_id', `fulltimer_tags_id`, 'fulltimer_uuid', `fulltimer_uuid`, 'tag', `tag`) FROM `fulltimer_tags`");
  assert.ok(Object.values(RECRUIT_FULLTIMER_SOURCES).flat().every((c) => /^[a-z_]+$/.test(c)));
});

test("the read refuses when a table changes during the read or a reader fails, with a fixed code", async () => {
  const s = sources();
  const reader = (grow: boolean, fail?: string): LegacyReader => {
    const seen = new Map<string, number>();
    return {
      async rows(sql: string) {
        const table = /FROM `([a-z_]+)`/.exec(sql)![1]! as keyof RecruitFulltimerSources;
        if (sql.includes("COUNT(*)")) { const k = (seen.get(table) ?? 0) + 1; seen.set(table, k); return [{ n: s[table].length + (grow && table === "fulltimer" && k === 2 ? 1 : 0) }]; }
        if (fail === table) throw new Error("Test Person +96550000001");
        return s[table];
      },
    } as unknown as LegacyReader;
  };
  assert.deepEqual(await readRecruitFulltimerSources(reader(false)), s);
  await assert.rejects(readRecruitFulltimerSources(reader(true)), (e: unknown) => e instanceof RecruitInputError && e.code === "recruit.inputIncomplete");
  await assert.rejects(readRecruitFulltimerSources(reader(false, "fulltimer_skill")), (e: unknown) => e instanceof RecruitInputError && e.message === "recruit.read.fulltimer_skill");
});

test("lookup ids are the catalogue ids full-timers name, without legacy's zero for none", () => {
  assert.deepEqual(fulltimerLookupIds(sources({ fulltimer: [ft(U1), ft(U2, { university_id: 9, country_id: 6 })] })),
    [{ table: "area", legacyId: "area-1" }, { table: "country", legacyId: "5" }, { table: "country", legacyId: "6" }, { table: "university", legacyId: "9" }]);
});

test("a full-timer is planned through the recruit lane's form rules, with lists, catalogue items and Kuwait times", () => {
  const p = plan(sources());
  assert.equal(p.revision, RECRUIT_FULLTIMER_REVISION);
  assert.deepEqual(p.issues, []);
  const r = p.fulltimers[0]!;
  assert.deepEqual({ ...r, digest: undefined }, {
    legacyRef: `ft:${U1}`, legacyUuid: U1, nameKey: "test person", createdAt: "2025-01-01T09:00:00.000Z", updatedAt: "2025-01-02T09:00:00.000Z", digest: undefined,
    fields: {
      name: "Test Person", phone: "+96550000001", email: "t@example.invalid", nationalityId: C5, countryId: C5, universityId: null, areaId: A1,
      latitude: 29.3, longitude: 47.9, gender: "female", birthDate: "2000-01-31", employed: false, drivingLicence: true, currentSalary: "300", expectedSalary: "400",
      currencyCode: "KWD", tags: ["sales", "retail"], skills: ["Excel"], experience: ["Two years in retail"], cvReference: "cv/x.pdf",
    },
  });
  assert.match(r.digest, /^[0-9a-f]{64}$/);
  assert.deepEqual([p.listRowsDeleted, p.unaccounted], [1, { fulltimers: 0, listRows: 0 }]);
  assert.deepEqual(plan(sources()), p);
});

test("a catalogue id the map does not hold is reported, never dropped to empty", () => {
  assert.deepEqual(codes(sources({ fulltimer: [ft(U1, { university_id: 77 })] })), [`ft:${U1}:no_catalogue_item`]);
  assert.deepEqual(codes(sources({ fulltimer: [ft(U1, { fulltimer_area_uuid: "area-x" })] })), [`ft:${U1}:no_catalogue_item`]);
  assert.equal(plan(sources({ fulltimer: [ft(U1, { fulltimer_area_uuid: "", nationality_id: null })] })).fulltimers[0]!.fields.areaId, null);
});

test("each form rule a record fails is reported by its own code", () => {
  const one = (extra: Record<string, unknown>) => codes(sources({ fulltimer: [ft(U1, extra)] }));
  assert.deepEqual(one({ fulltimer_name: "  " }), [`ft:${U1}:no_name`]);
  assert.deepEqual(one({ fulltimer_phone: "12" }), [`ft:${U1}:bad_phone`]);
  assert.deepEqual(one({ fulltimer_email: "not-an-email" }), [`ft:${U1}:bad_email`]);
  assert.deepEqual(one({ fulltimer_birth_date: "2001-02-29" }), [`ft:${U1}:bad_birth_date`]);
  assert.deepEqual(one({ fulltimer_birth_date: "2030-01-01" }), [`ft:${U1}:bad_birth_date`]);
  assert.deepEqual(one({ fulltimer_birth_date: "31/01/2000" }), [`ft:${U1}:bad_birth_date`]);
  assert.deepEqual(one({ fulltimer_latitude: "29.3", fulltimer_longitude: null }), [`ft:${U1}:bad_location`]);
  assert.deepEqual(one({ fulltimer_gender: 7 }), [`ft:${U1}:unmapped_gender`]);
  // Employed is a Yii boolean (0/1); the driving licence an enum (1 yes, 2 no). Each has its own map, and null stays unknown.
  const fields = (extra: Record<string, unknown>) => { const p = plan(sources({ fulltimer: [ft(U1, extra)] })); assert.deepEqual(p.issues, []); return [p.fulltimers[0]!.fields.employed, p.fulltimers[0]!.fields.drivingLicence]; };
  assert.deepEqual(fields({ fulltimer_employed: 0, fulltimer_driving_license: 2 }), [false, false]);
  assert.deepEqual(fields({ fulltimer_employed: "0", fulltimer_driving_license: "2" }), [false, false]);
  assert.deepEqual(fields({ fulltimer_employed: 1, fulltimer_driving_license: 1 }), [true, true]);
  assert.deepEqual(fields({ fulltimer_employed: "1", fulltimer_driving_license: "1" }), [true, true]);
  assert.deepEqual(fields({ fulltimer_employed: null, fulltimer_driving_license: null }), [null, null]);
  for (const v of [2, "2", 3, -1, "yes"]) assert.deepEqual(one({ fulltimer_employed: v }), [`ft:${U1}:unmapped_employed`], String(v));
  for (const v of [0, "0", 3, "yes"]) assert.deepEqual(one({ fulltimer_driving_license: v }), [`ft:${U1}:unmapped_driving_licence`], String(v));
  assert.deepEqual(one({ currency_code: "KW" }), [`ft:${U1}:bad_currency`]);
  // A present but zero, ambiguous or malformed legacy time holds the record; none stays unknown.
  for (const v of ["0000-00-00 00:00:00", "2025-02-30 10:00:00", "2025-01-01 24:00:00", "2025-01-01T10:00:00Z", "yesterday", 0, new Date(NaN)]) {
    assert.deepEqual(one({ fulltimer_created_datetime: v }), [`ft:${U1}:bad_timestamp`], `created ${String(v)}`);
    assert.deepEqual(one({ fulltimer_updated_datetime: v }), [`ft:${U1}:bad_timestamp`], `updated ${String(v)}`);
  }
  const untimed = plan(sources({ fulltimer: [ft(U1, { fulltimer_created_datetime: null, fulltimer_updated_datetime: "" })] }));
  assert.deepEqual([untimed.issues, untimed.fulltimers[0]!.createdAt, untimed.fulltimers[0]!.updatedAt], [[], null, null]);
  // An item the form refuses is a bad item, not an over-long list.
  assert.deepEqual(codes(sources({ fulltimer_tags: [{ fulltimer_tags_id: 1, fulltimer_uuid: U1, tag: "x".repeat(101) }] })), [`ft:${U1}:bad_list_item`]);
  assert.deepEqual(codes(sources({ fulltimer_experience: [{ fulltimer_experience_id: "1", fulltimer_uuid: U1, experience: "a\u0007b", deleted: 0 }] })), [`ft:${U1}:bad_list_item`]);
  // A null, non-text or blank item holds the record: it is never coerced to text or silently dropped.
  for (const tag of [null, undefined, 42, { x: 1 }, "", "   "]) {
    assert.deepEqual(codes(sources({ fulltimer_tags: [{ fulltimer_tags_id: 1, fulltimer_uuid: U1, tag }] })), [`ft:${U1}:bad_list_item`], String(tag));
  }
  assert.deepEqual(codes(sources({ fulltimer_skill: [{ fulltimer_skill_id: "1", fulltimer_uuid: U1, skill: null, deleted: 0 }] })), [`ft:${U1}:bad_list_item`]);
  // A deleted row's value is not read.
  assert.deepEqual(codes(sources({ fulltimer_skill: [{ fulltimer_skill_id: "1", fulltimer_uuid: U1, skill: null, deleted: 1 }] })), []);
  const many = Array.from({ length: 31 }, (_, i) => ({ fulltimer_tags_id: i, fulltimer_uuid: U1, tag: `t${i}` }));
  assert.deepEqual(codes(sources({ fulltimer_tags: many })), [`ft:${U1}:too_many_list_items`]);
  // Legacy's zero date and empty values stay unknown rather than failing.
  const zero = plan(sources({ fulltimer: [ft(U1, { fulltimer_birth_date: "0000-00-00", fulltimer_gender: null, fulltimer_employed: null, currency_code: null })] }));
  assert.deepEqual([zero.issues, zero.fulltimers[0]!.fields.birthDate, zero.fulltimers[0]!.fields.gender, zero.fulltimers[0]!.fields.currencyCode], [[], null, null, "KWD"]);
});

test("records sharing a uuid, a name or a phone are all reported, and staff decide which one stands", () => {
  assert.deepEqual(codes(sources({ fulltimer: [ft(U1), ft(U1)] })), [`ft:${U1}:duplicate_ref`, `ft:${U1}:duplicate_ref`]);
  const name = plan(sources({ fulltimer: [ft(U1), ft(U2, { fulltimer_name: " test  PERSON ", fulltimer_phone: "+96550000002" })] }));
  assert.deepEqual([name.fulltimers, name.issues.map((i) => `${i.legacyRef}:${i.code}`)], [[], [`ft:${U1}:duplicate_name`, `ft:${U2}:duplicate_name`]]);
  const phone = plan(sources({ fulltimer: [ft(U1), ft(U2, { fulltimer_name: "Other Person", fulltimer_phone: "0096550000001" })] }));
  assert.deepEqual(phone.issues.map((i) => `${i.legacyRef}:${i.code}`), [`ft:${U1}:duplicate_phone`, `ft:${U2}:duplicate_phone`]);
  // A sharer that also fails another rule is still reported as a sharer, and neither record is planned.
  const both = plan(sources({ fulltimer: [ft(U1), ft(U2, { fulltimer_phone: "12", fulltimer_name: "TEST person" })] }));
  assert.deepEqual([both.fulltimers, both.issues.map((i) => `${i.legacyRef}:${i.code}`)], [[], [`ft:${U1}:duplicate_name`, `ft:${U2}:bad_phone`, `ft:${U2}:duplicate_name`]]);
  const badPhoneShared = plan(sources({ fulltimer: [ft(U1), ft(U2, { fulltimer_name: "Other Person", fulltimer_birth_date: "2030-01-01", fulltimer_phone: "00 965 5000 0001" })] }));
  assert.deepEqual(badPhoneShared.issues.map((i) => `${i.legacyRef}:${i.code}`), [`ft:${U1}:duplicate_phone`, `ft:${U2}:bad_birth_date`, `ft:${U2}:duplicate_phone`]);
  // A row with an unusable or shared uuid still makes a valid row with its name or phone a sharer.
  const unusable = plan(sources({ fulltimer: [ft(U1), ft("  ")] }));
  assert.deepEqual([unusable.fulltimers, unusable.unaccounted.fulltimers, unusable.issues.map((i) => `${i.legacyRef}:${i.code}`)], [[], 1, [`ft:${U1}:duplicate_name`, `ft:${U1}:duplicate_phone`]]);
  const apart = plan(sources({ fulltimer: [ft(U1), ft("  ", { fulltimer_name: "Other", fulltimer_phone: "+96550000009" })] }));
  assert.deepEqual([apart.fulltimers.length, apart.unaccounted.fulltimers, apart.issues], [1, 1, []]);
  const sharedRef = plan(sources({ fulltimer: [ft(U1), ft(U2, { fulltimer_phone: "+96550000002" }), ft(U2, { fulltimer_name: "Other", fulltimer_phone: "+96550000003" })] }));
  assert.deepEqual([sharedRef.fulltimers, sharedRef.issues.map((i) => `${i.legacyRef}:${i.code}`)], [[], [`ft:${U1}:duplicate_name`, `ft:${U2}:duplicate_ref`, `ft:${U2}:duplicate_ref`]]);
});

test("list rows naming no known full-timer are counted; digests move with any field", () => {
  const p = plan(sources({ fulltimer_tags: [{ fulltimer_tags_id: 1, fulltimer_uuid: "33333333-3333-4333-8333-333333333333", tag: "x" }] }));
  assert.equal(p.unaccounted.listRows, 1);
  const a = plan(sources()).fulltimers[0]!.digest;
  const b = plan(sources({ fulltimer: [ft(U1, { fulltimer_expected_salary: "450" })] })).fulltimers[0]!.digest;
  assert.notEqual(a, b);
});

test("a skill or experience row whose deleted flag is unknown holds its owner and is not counted as deleted", () => {
  for (const deleted of [null, undefined, 2, "yes", "", -1]) {
    const p = plan(sources({ fulltimer_skill: [{ fulltimer_skill_id: "1", fulltimer_uuid: U1, skill: "Excel", deleted }] }));
    assert.deepEqual([p.fulltimers, p.issues.map((i) => `${i.legacyRef}:${i.code}`), p.listRowsDeleted], [[], [`ft:${U1}:bad_list_deleted`], 0], String(deleted));
  }
  const ok = plan(sources({ fulltimer_skill: [{ fulltimer_skill_id: "1", fulltimer_uuid: U1, skill: "A", deleted: "0" }, { fulltimer_skill_id: "2", fulltimer_uuid: U1, skill: "B", deleted: true }, { fulltimer_skill_id: "3", fulltimer_uuid: U1, skill: "C", deleted: "1" }] }));
  assert.deepEqual([ok.issues, ok.fulltimers[0]!.fields.skills, ok.listRowsDeleted], [[], ["A"], 2]);
  const exp = plan(sources({ fulltimer_experience: [{ fulltimer_experience_id: "1", fulltimer_uuid: U1, experience: "x", deleted: "maybe" }] }));
  assert.deepEqual(exp.issues.map((i) => i.code), ["bad_list_deleted"]);
});

test("issues and receipt counts carry refs, codes and numbers only", () => {
  const p = plan(sources({ fulltimer: [ft(U1), ft(U2, { fulltimer_name: "Other Person", fulltimer_phone: "12" })] }));
  for (const i of p.issues) assert.deepEqual(Object.keys(i).sort(), ["code", "legacyRef"]);
  const counts = fulltimerCounts(p);
  assert.deepEqual(counts, { planned: 1, issues: { bad_phone: 1 }, unaccounted: { fulltimers: 0, listRows: 0 }, listRowsDeleted: 1 });
  assert.ok(!JSON.stringify(counts).includes("Test Person"));
});

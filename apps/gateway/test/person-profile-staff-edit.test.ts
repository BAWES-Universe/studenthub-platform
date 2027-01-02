import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { PeopleDirectoryRow, PeopleDirectoryStore } from "@studenthub/profile";
import type { PersonProfileField, PersonProfileStaffView } from "@studenthub/db/profile";
import { createPrincipal, InMemoryAuthzStore } from "@studenthub/contracts";
import { OwnProfileRepository } from "@studenthub/profile";
import { createPeopleDirectory } from "../src/people-directory.js";
import { profileDocument, type BrowserLoginApplication } from "../src/web-ui.js";
import type { PersonProfileStaffEditHttp } from "../src/person-profile-staff-edit.js";
import { hasOperatorStaffGrant } from "../src/wiring/profile.js";
import { REAL_PROFILE_ORIGIN, REAL_PROFILE_OTHER_PERSON, REAL_PROFILE_OTHER_SESSION, REAL_PROFILE_PERSON, startRealProfileServer } from "./helpers/real-profile-server.js";

// PD-31: staff edit a person's profile fields from the person page (legacy CandidateController actionUpdate, staffUpdate).
const person: PeopleDirectoryRow = { principalId: REAL_PROFILE_OTHER_PERSON, name: "Other <Person>", universeName: null, arabicName: null, workStatus: null,
  nationality: null, detailsMissing: 0, civilState: "recorded", imported: false, employeeId: null, phoneLast4: null };
const base = `/workspace/people/${REAL_PROFILE_OTHER_PERSON}`, page = `${base}/profile`;
const COUNTRY = "45555555-5555-4555-8555-555555555555";
const FIELDS: readonly PersonProfileField[] = ["displayName", "arabicName", "objective", "intro", "preferredTime", "gender", "birthDate", "drivingLicence", "jobSearchStatus", "phone", "handle", "nationality", "university", "kuwaitiMother"];

type Call = readonly [string, ...unknown[]];

type CivilState = { expiry: string | null; revision: number; edits: { before: string | null; after: string | null; editedByName: string | null; editedAt: string }[] } | "none";
async function setup(t: TestContext, options: { staff?: boolean; civil?: CivilState } = {}) {
  const calls: Call[] = [];
  const values = Object.fromEntries(FIELDS.map((f) => [f, null])) as Record<PersonProfileField, string | null>;
  values.displayName = "Other <Person>"; values.nationality = COUNTRY;
  const edits: PersonProfileStaffView["edits"][number][] = [{ field: "displayName", before: null, beforeSource: "platform", after: "Other <Person>", editedByName: "Staff \"One\"", editedAt: "2026-12-20T06:30:00.000Z" }];
  // held: fields StudentHub holds (a held null is a clear); objective has only an imported value.
  const held = new Set<PersonProfileField>(["displayName", "nationality"]);
  let imported: string | null = "Retail <work>";
  const extra = new Map<PersonProfileField, string>();
  const importOf = (f: PersonProfileField) => f === "objective" ? imported : extra.get(f) ?? null;
  const baselineOf = (f: PersonProfileField) => held.has(f) ? `b:${values[f] ?? "cleared"}` : importOf(f) !== null ? `i:${importOf(f)}` : "u";
  let labels: Record<string, string> = {};
  const view = (): PersonProfileStaffView => ({ values: { ...values }, edits: [...edits], labels,
    fields: Object.fromEntries(FIELDS.map((f) => [f, { held: held.has(f), value: held.has(f) ? values[f] : null,
      imported: !held.has(f) && importOf(f) !== null ? { value: importOf(f)!, sourceField: f === "objective" ? "candidate_objective" : `legacy_${f}` } : null, baseline: baselineOf(f) }])) as PersonProfileStaffView["fields"] });
  let authzRef: { listGrantsForPrincipal(id: string): Promise<readonly { role: string; scope: string; orgId: string }[]> } | undefined;
  const allowed = async (actor: string, principal: string) => principal === REAL_PROFILE_OTHER_PERSON && hasOperatorStaffGrant(await authzRef!.listGrantsForPrincipal(actor));
  const store: PersonProfileStaffEditHttp["store"] = {
    async staffRead(actor, principal) { calls.push(["read", actor, principal]); return await allowed(actor, principal) ? view() : null; },
    async staffEdit(actor, principal, input) {
      calls.push(["edit", actor, principal, input]);
      if (!await allowed(actor, principal)) return { kind: "not_found" };
      if (baselineOf(input.field) !== input.baseline) return { kind: "stale" };
      const after = input.value === "" ? null : input.value;
      const fromImport = !held.has(input.field) && importOf(input.field) !== null;
      const before = held.has(input.field) ? values[input.field] : fromImport ? importOf(input.field) : null;
      if (after === before) return { kind: "unchanged" };
      if (input.field === "phone" && input.value === "+96599999999") return { kind: "taken" };
      if (input.field === "jobSearchStatus" && input.value === "not_looking") return { kind: "assigned" };
      edits.unshift({ field: input.field, before, beforeSource: fromImport ? "imported" : "platform", after, editedByName: "Me", editedAt: "2026-12-31T09:00:00.000Z" });
      values[input.field] = after; held.add(input.field);
      return { kind: "saved" };
    },
    async readOriginChoices() { return Object.freeze({ countries: Object.freeze([{ id: COUNTRY, name: "Bahrain", code: "BH" }]), universities: Object.freeze([]) }); },
  };
  const civil = options.civil;
  const civilExpiry: NonNullable<PersonProfileStaffEditHttp["civilExpiry"]> = {
    async read(actor, principal) { calls.push(["civil-read", actor, principal]); if (!await allowed(actor, principal)) return null; return civil === "none" ? { kind: "none", edits: [] } : { kind: "recorded", expiry: civil!.expiry, version: `${civil!.revision}.7`, edits: [...civil!.edits] }; },
    async set(actor, principal, input) {
      calls.push(["civil-set", actor, principal, input]);
      if (!await allowed(actor, principal)) return { kind: "not_found" };
      if (civil === "none") return { kind: "no_civil_id" };
      if (`${civil!.revision}.7` !== input.expectedVersion) return { kind: "stale" };
      if (input.expiry !== null && input.expiry <= "2026-12-31") return { kind: "not_future" };
      civil!.edits.unshift({ before: civil!.expiry, after: input.expiry, editedByName: "Me", editedAt: "2026-12-31T09:00:00.000Z" });
      civil!.expiry = input.expiry; civil!.revision += 1;
      return { kind: "saved", version: `${civil!.revision}.7` };
    },
  };
  const people: PeopleDirectoryStore = { async page() { return { rows: [person], total: 1 }; }, async person(id: string) { return id === person.principalId ? person : null; } };
  const server = await startRealProfileServer(t, {
    extend: (services) => { authzRef = services.authz; return { people: createPeopleDirectory({ sessions: services.sessions, authz: services.authz, store: people, choices: async () => ({ countries: [] }), now: services.now }), staffProfileEdit: { sessions: services.sessions, store, today: () => "2026-12-31", ...(civil ? { civilExpiry } : {}) } } as never; },
  });
  if (options.staff !== false) await server.authz.grantMany(REAL_PROFILE_PERSON, [{ orgId: "root", role: "staff", scope: "subtree" }]);
  return { server, calls, values, edits, held, setImported: (v: string | null) => { imported = v; }, setImportedField: (f: PersonProfileField, v: string) => { extra.set(f, v); }, setLabels: (l: Record<string, string>) => { labels = l; } };
}
type Rig = Awaited<ReturnType<typeof setup>>;
const unknownPath = async (x: Rig) => (await x.server.get("/no-such-page")).text();
const post = (x: Rig, path: string, body: Record<string, string> | string, headers: Record<string, string> = {}, session?: string) => fetch(`${x.server.url}${path}`, { method: "POST", redirect: "manual",
  body: typeof body === "string" ? body : new URLSearchParams(body).toString(),
  headers: { accept: "text/html", cookie: x.server.cookie(session), origin: REAL_PROFILE_ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded", ...headers } });
const writes = (x: Rig) => x.calls.filter((c) => c[0] !== "read" && c[0] !== "civil-read");

test("PD31_PAGE staff see every field, its held value and a form carrying the value read, and the staff changes", async (t) => {
  const x = await setup(t);
  const response = await x.server.get(page);
  const html = await response.text();
  assert.equal(response.status, 200, "PD31_PAGE staff page is 200");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.match(html, /<h1>Edit profile for Other &lt;Person&gt;<\/h1>/, "PD31_PAGE heading names the person, escaped");
  for (const f of FIELDS) assert.ok(html.includes(`<form method="post" action="${base}/profile/${f}">`), `PD31_PAGE a form for ${f}`);
  assert.ok(html.includes(`<input type="hidden" name="baseline" value="b:Other &lt;Person&gt;">`), "PD31_PAGE the form carries the baseline read");
  assert.ok(html.includes(`<form method="post" action="${base}/profile/phone"><input type="hidden" name="baseline" value="u">`), "PD31_PAGE no held value");
  assert.ok(html.includes('<p class="field-value" data-source="imported">Retail &lt;work&gt;</p><p class="field-meta">Imported from the old StudentHub. Saving here replaces it; clearing hides it.</p>'), "PD31_PAGE an imported-only value is shown as imported");
  assert.ok(html.includes(`<input type="hidden" name="baseline" value="i:Retail &lt;work&gt;"><label>Objective<input name="value" maxlength=`) || html.includes(`<input type="hidden" name="baseline" value="i:Retail &lt;work&gt;">`), "PD31_PAGE its form carries the imported baseline");
  assert.ok(html.includes('<p class="field-value" data-source="platform">Bahrain</p>'), "PD31_PAGE a catalogue choice shows its name");
  assert.ok(html.includes(`<option value="${COUNTRY}" selected>Bahrain</option>`), "PD31_PAGE the held choice is selected");
  assert.ok(html.includes('<p class="field-value" data-source="none">Not recorded</p>'), "PD31_PAGE an empty field says so");
  assert.ok(html.includes("<td>Name</td><td>None</td><td>Other &lt;Person&gt;</td><td>Staff &quot;One&quot;</td><td>20 Dec 2026, 09:30 Kuwait time</td>"), "PD31_PAGE a staff change with who and when, escaped");
  assert.match(html, /Email is the person's sign-in and isn't changed here\./, "PD31_PAGE says email is not edited here");
  assert.deepEqual(x.calls, [["read", REAL_PROFILE_PERSON, REAL_PROFILE_OTHER_PERSON]], "PD31_PAGE one store read as the session's person");
  const json = await (await fetch(x.server.url + page, { headers: { accept: "application/json", cookie: x.server.cookie() } })).json() as { person: unknown; values: Record<string, unknown>; edits: unknown[] };
  assert.deepEqual(json.person, { principalId: REAL_PROFILE_OTHER_PERSON, name: "Other <Person>" }, "PD31_PAGE JSON person");
  assert.equal(json.values.nationality, COUNTRY); assert.equal(json.edits.length, 1);
  const detail = await (await x.server.get(base)).text();
  assert.ok(detail.includes(`<a class="text-link" href="${page}">Edit profile</a>`), "PD31_PAGE the person page links here");
});

test("PD31_DENY non-staff, the person, no session, a bad id, an unknown field or a stray query get nothing and change nothing", async (t) => {
  const x = await setup(t, { staff: false });
  const unknown = await unknownPath(x);
  for (const path of [page, "/workspace/people/nobody/profile", "/workspace/people/%E0/profile"]) {
    const response = await x.server.get(path);
    assert.equal(response.status, 404, `PD31_DENY ${path} is 404`);
    assert.equal(await response.text(), unknown, `PD31_DENY ${path} is the unknown-path page`);
  }
  const response = await post(x, `${base}/profile/displayName`, { value: "Noor Al-Sabah", baseline: "u" });
  assert.equal(response.status, 404, "PD31_DENY non-staff POST is 404");
  assert.deepEqual(x.calls, [], "PD31_DENY no store call for a non-staff caller");

  const staff = await setup(t);
  assert.equal((await staff.server.get(page, REAL_PROFILE_OTHER_SESSION)).status, 404, "PD31_DENY the person themselves get the 404");
  assert.equal((await fetch(staff.server.url + page, { headers: { accept: "text/html" }, redirect: "manual" })).status, 401, "PD31_DENY no session is 401");
  for (const query of ["?x=1", "?done=saved", "?done=nope&field=phone", "?done=saved&field=email", "?done=saved&field=phone&x=1"]) assert.equal((await staff.server.get(page + query)).status, 404, `PD31_DENY query ${query} is 404`);
  assert.equal((await staff.server.get(`${page}?done=saved&field=phone`)).status, 200, "PD31_DENY a known notice is allowed");
  for (const field of ["email", "civilId", "iban", "constructor"]) assert.equal((await post(staff, `${base}/profile/${field}`, { value: "x", baseline: "u" })).status, 404, `PD31_DENY ${field} is not editable here`);
  assert.equal((await post(staff, `${base}/profile/phone?x=1`, { value: "", baseline: "u" })).status, 404, "PD31_DENY POST query is 404");
  assert.equal((await post(staff, `${base}/profile/phone`, { value: "+96550000000", baseline: "u" }, {}, REAL_PROFILE_OTHER_SESSION)).status, 404, "PD31_DENY the person cannot use the staff form");
  assert.deepEqual(writes(staff), [], "PD31_DENY no write reached the store");
});

test("PD31_ORIGIN a form from another site is refused before the session or body is read", async (t) => {
  const x = await setup(t);
  for (const headers of [{ origin: "https://evil.invalid" }, { "sec-fetch-site": "cross-site" }, { origin: "" }] as Record<string, string>[]) {
    const response = await post(x, `${base}/profile/phone`, { value: "+96550000000", baseline: "u" }, headers);
    assert.equal(response.status, 403, `PD31_ORIGIN ${JSON.stringify(headers)} is 403`);
    assert.match(await response.text(), /must be sent from StudentHub itself/);
  }
  assert.deepEqual(x.calls, [], "PD31_ORIGIN nothing reached the store");
});

test("PD31_SAVE a valid value is normalized with the person's own rules and saved as the session's person", async (t) => {
  const x = await setup(t);
  const response = await post(x, `${base}/profile/phone`, { value: "5000 0000", baseline: "u" });
  assert.equal(response.status, 303, "PD31_SAVE 303");
  assert.equal(response.headers.get("location"), `${page}?done=saved&field=phone`);
  assert.deepEqual(writes(x), [["edit", REAL_PROFILE_PERSON, REAL_PROFILE_OTHER_PERSON, { field: "phone", value: "+96550000000", baseline: "u" }]], "PD31_SAVE the phone in its stored form");
  const after = await (await x.server.get(`${page}?done=saved&field=phone`)).text();
  assert.match(after, /Phone: Saved\. The change is listed under Staff changes below\./, "PD31_SAVE the notice names the field");
  assert.ok(after.includes("<td>Phone</td><td>None</td><td>+96550000000</td><td>Me</td>"), "PD31_SAVE the change is listed");
  const same = await post(x, `${base}/profile/phone`, { value: "+96550000000", baseline: "b:+96550000000" });
  assert.equal(same.headers.get("location"), `${page}?done=unchanged&field=phone`, "PD31_SAVE the same value is unchanged");
  const cleared = await post(x, `${base}/profile/phone`, { value: "", baseline: "b:+96550000000" });
  assert.equal(cleared.status, 303, "PD31_SAVE a clear where the field allows it");
  assert.equal(x.values.phone, null);
  assert.ok((await (await x.server.get(page)).text()).includes('<p class="field-value" data-source="cleared">Cleared on StudentHub</p>'), "PD31_SAVE a clear shows as cleared, not as nothing held");
});

test("PD31_IMPORTED an imported-only value is cleared by staff, listed as imported -> cleared; again is unchanged; a changed import is stale", async (t) => {
  const x = await setup(t);
  const cleared = await post(x, `${base}/profile/objective`, { value: "", baseline: "i:Retail <work>" });
  assert.equal(cleared.headers.get("location"), `${page}?done=saved&field=objective`, "PD31_IMPORTED the clear is saved");
  const html = await (await x.server.get(page)).text();
  assert.ok(html.includes('<li class="profile-card" id="field-objective"><h3>Objective</h3><p class="field-value" data-source="cleared">Cleared on StudentHub</p>'), "PD31_IMPORTED shown cleared");
  assert.ok(html.includes("<td>Objective</td><td>Retail &lt;work&gt; (imported)</td><td>Cleared</td><td>Me</td>"), "PD31_IMPORTED the edit names the imported value");
  const again = await post(x, `${base}/profile/objective`, { value: "", baseline: "b:cleared" });
  assert.equal(again.headers.get("location"), `${page}?done=unchanged&field=objective`, "PD31_IMPORTED clearing again is unchanged");
  const y = await setup(t);
  y.setImported("Something newer");
  const stale = await post(y, `${base}/profile/objective`, { value: "", baseline: "i:Retail <work>" });
  assert.equal(stale.status, 409, "PD31_IMPORTED an import that changed since the form was read is stale");
});

test("PD31_REFUSE invalid values, a stale form, a taken phone and a malformed form change nothing and say why", async (t) => {
  const x = await setup(t);
  const cases: [PersonProfileField, string, number, RegExp][] = [
    ["displayName", "Noor", 400, /Name: Enter a first and last name, letters only\./],
    ["displayName", "", 400, /Name: This field can&#39;t be left empty\./],
    ["birthDate", "2030-01-01", 400, /Birth date: A birth date can&#39;t be in the future\./],
    ["birthDate", "2015-01-01", 400, /Birth date: The person must be at least 16\./],
    ["gender", "Male", 400, /Gender: Pick one of the choices\./],
    ["arabicName", "Noor Al-Sabah", 400, /Arabic name: Enter the name in Arabic letters\./],
  ];
  for (const [field, value, code, message] of cases) {
    const response = await post(x, `${base}/profile/${field}`, { value, baseline: "u" });
    assert.equal(response.status, code, `PD31_REFUSE ${field}=${value} is ${code}`);
    assert.match(await response.text(), message, `PD31_REFUSE ${field}=${value} says why`);
  }
  assert.deepEqual(writes(x), [], "PD31_REFUSE nothing invalid reached the store");
  const kept = await (await post(x, `${base}/profile/intro`, { value: "Two  spaces <here>", baseline: "u" })).text();
  const introCard = /<li class="profile-card" id="field-intro">[\s\S]*?<\/li>/.exec(kept)?.[0] ?? "";
  assert.match(introCard, /<details open>/, "PD31_REFUSE the refused field's form stays open");
  assert.match(introCard, /<textarea name="value" maxlength="\d+">Two  spaces &lt;here&gt;<\/textarea>/, "PD31_REFUSE the typed draft is kept");
  assert.match(introCard, /data-source="none">Not recorded<\/p>/, "PD31_REFUSE the current value shows separately");
  assert.doesNotMatch(kept.replace(introCard, ""), /<details open>/, "PD31_REFUSE other forms stay closed");
  const stale = await post(x, `${base}/profile/displayName`, { value: "Noor Al-Sabah", baseline: "b:Someone Else" });
  assert.equal(stale.status, 409, "PD31_REFUSE a stale form is 409");
  assert.match(await stale.text(), /Someone changed this field meanwhile\./);
  const taken = await post(x, `${base}/profile/phone`, { value: "+96599999999", baseline: "u" });
  assert.equal(taken.status, 409, "PD31_REFUSE a taken phone is 409");
  assert.match(await taken.text(), /Another person already uses that\./);
  for (const body of ["value=x", "value=x&baseline=", "value=x&baseline=u&extra=1", "value=a&value=b&baseline=u", "value=x&before=&held=no"]) {
    assert.equal((await post(x, `${base}/profile/objective`, body)).status, 400, `PD31_REFUSE malformed form ${body} is 400`);
  }
  assert.equal(x.values.displayName, "Other <Person>", "PD31_REFUSE the name is unchanged");
  assert.equal(x.values.phone, null, "PD31_REFUSE the phone is unchanged");
});

test("PD31_SHOWN the person's own profile says a staff-edited field was updated by StudentHub staff, and their own writes by them", async () => {
  const P = "pd31-person";
  const preferences = { async readOwnPreferences() { return Object.freeze({
    preferredTime: Object.freeze({ value: "Evenings", updatedAt: "2026-12-30T08:00:00.000Z", editedBy: "staff" as const }),
    objective: Object.freeze({ value: "Retail work", updatedAt: "2026-12-30T08:00:00.000Z" }),
    phone: Object.freeze({ value: null, updatedAt: "2026-12-30T08:00:00.000Z", editedBy: "staff" as const }),
  }); } };
  const profiles = new OwnProfileRepository({ principals: new InMemoryAuthzStore({ principals: [createPrincipal({ id: P, pbuuids: [] })] }), source: { resolveLink: async () => ({ kind: "unconfigured" as const }), readCandidate: async () => undefined }, preferences: preferences as never, today: () => "2026-12-31" });
  const found = await profiles.readOwn({ requesterPrincipalId: P, targetPersonId: P });
  assert.equal(found.kind, "found");
  if (found.kind !== "found") return;
  assert.equal((found.profile.fields.preferredTime.freshness as { editedBy?: string }).editedBy, "staff");
  assert.equal((found.profile.fields.objective.freshness as { editedBy?: string }).editedBy, undefined);
  const phone = (found.profile.fields as Record<string, { state: string; freshness: { editedBy?: string } } | undefined>).phone;
  assert.deepEqual([phone?.state, phone?.freshness.editedBy], ["unavailable", "staff"], "PD31_SHOWN a staff clear of the phone is kept as cleared by staff");
  const html = (await profileDocument({ status: 200, body: found.profile }, {} as BrowserLoginApplication)).html;
  const sources = /<details class="p-provenance">[\s\S]*?<\/details>/.exec(html)?.[0] ?? "";
  assert.match(sources, /<dt>[^<]*<\/dt><dd>Updated by StudentHub staff on [^<]+<\/dd>/, "PD31_SHOWN the staff-edited field");
  assert.match(sources, /<dd>Updated by you on [^<]+<\/dd>/, "PD31_SHOWN the person's own write");
});

test("PD33_EXPIRY the page shows the civil ID expiry with its revision; a future date saves, today and bad dates are refused", async (t) => {
  const x = await setup(t, { civil: { expiry: "2026-06-01", revision: 4, edits: [] } });
  const html = await (await x.server.get(page)).text();
  assert.ok(html.includes('<h2 id="civil-expiry">Civil ID expiry</h2><p class="field-value">2026-06-01</p>'), "PD33_EXPIRY the current expiry");
  assert.ok(html.includes(`<form method="post" action="${base}/profile/civilExpiry"><input type="hidden" name="version" value="4.7"><label>Civil ID expiry<input type="date" name="value" value="2026-06-01">`), "PD33_EXPIRY the form carries the revision");
  const saved = await post(x, `${base}/profile/civilExpiry`, { value: "2027-09-30", version: "4.7" });
  assert.equal(saved.status, 303);
  assert.equal(saved.headers.get("location"), `${page}?done=saved&field=civilExpiry`);
  const after = await (await x.server.get(`${page}?done=saved&field=civilExpiry`)).text();
  assert.match(after, /Civil ID expiry: Saved\./, "PD33_EXPIRY the notice names it");
  assert.ok(after.includes("<li>2026-06-01 to 2027-09-30, by Me, 31 Dec 2026, 12:00 Kuwait time</li>"), "PD33_EXPIRY the change is listed");
  assert.equal((await post(x, `${base}/profile/civilExpiry`, { value: "", version: "5.7" })).status, 303, "PD33_EXPIRY a clear");
  for (const [body, code, message] of [
    [{ value: "2026-12-31", version: "6.7" }, 400, /The expiry must be after today\./],
    [{ value: "2027-02-30", version: "6.7" }, 400, /Enter a real date\./],
    [{ value: "2027-09-30", version: "1.7" }, 409, /The civil ID changed meanwhile\./],
    [{ value: "2027-09-30" }, 400, /Open the page again and retry\./],
    [{ value: "2027-09-30", version: "x" }, 400, /Open the page again and retry\./],
    [{ value: "2027-09-30", version: "6" }, 400, /Open the page again and retry\./],
    [{ value: "2027-09-30", revision: "6" }, 400, /Open the page again and retry\./],
  ] as const) {
    const response = await post(x, `${base}/profile/civilExpiry`, body);
    assert.equal(response.status, code, `PD33_EXPIRY ${JSON.stringify(body)}`);
    assert.match(await response.text(), message);
  }
  assert.deepEqual(writes(x).map((c) => [c[0], (c[3] as { expiry: unknown }).expiry]), [["civil-set", "2027-09-30"], ["civil-set", null], ["civil-set", "2026-12-31"], ["civil-set", "2027-09-30"]], "PD33_EXPIRY invalid forms never reach the store");
});

test("PD33_EXPIRY_NONE no civil ID says so with no form; without the port the expiry form is a 404", async (t) => {
  const x = await setup(t, { civil: "none" });
  const html = await (await x.server.get(page)).text();
  assert.match(html, /No civil ID is recorded for this person, so there is no expiry to set\./);
  assert.doesNotMatch(html, /profile\/civilExpiry/);
  const response = await post(x, `${base}/profile/civilExpiry`, { value: "2027-09-30", version: "0.7" });
  assert.equal(response.status, 409);
  const off = await setup(t);
  assert.doesNotMatch(await (await off.server.get(page)).text(), /Civil ID expiry/, "PD33_EXPIRY_NONE no port, no section");
  assert.equal((await post(off, `${base}/profile/civilExpiry`, { value: "2027-09-30", version: "0.7" })).status, 404);
  assert.equal((await off.server.get(`${page}?done=saved&field=civilExpiry`)).status, 404);
  const deny = await setup(t, { staff: false, civil: { expiry: null, revision: 1, edits: [] } });
  assert.equal((await post(deny, `${base}/profile/civilExpiry`, { value: "2027-09-30", version: "1.7" })).status, 404, "PD33_EXPIRY_NONE non-staff");
  assert.deepEqual(writes(deny), []);
});

test("PD33_JOB_STATUS not looking is refused while assigned, and the page says why; email is not a field", async (t) => {
  const x = await setup(t);
  const response = await post(x, `${base}/profile/jobSearchStatus`, { value: "not_looking", baseline: "u" });
  assert.equal(response.status, 409);
  assert.match(await response.text(), /Job search status: This person has a current or future work assignment, so they can&#39;t be set to not looking\./);
  assert.equal((await post(x, `${base}/profile/email`, { value: "a@example.invalid", baseline: "u" })).status, 404, "PD33_JOB_STATUS email is ADAPT");
});

test("PD31_IMPORTED_CHOICE an imported university that matches no choice is a disabled placeholder; an untouched save changes nothing", async (t) => {
  const x = await setup(t);
  x.setImportedField("university", "Old Gulf College");
  const html = await (await x.server.get(page)).text();
  const card = /<li class="profile-card" id="field-university">[\s\S]*?<\/li>/.exec(html)?.[0] ?? "";
  assert.match(card, /<select name="value" required><option value="" disabled selected>Old Gulf College \(imported\): choose<\/option><option value="">None<\/option><\/select>/, "PD31_IMPORTED_CHOICE placeholder, then None");
  // A browser sends nothing for a disabled selected option, so an untouched save is a malformed form.
  assert.equal((await post(x, `${base}/profile/university`, { baseline: "i:Old Gulf College" })).status, 400, "PD31_IMPORTED_CHOICE untouched save is refused");
  assert.deepEqual(writes(x), [], "PD31_IMPORTED_CHOICE nothing written");
  const cleared = await post(x, `${base}/profile/university`, { value: "", baseline: "i:Old Gulf College" });
  assert.equal(cleared.status, 303, "PD31_IMPORTED_CHOICE an explicit None clears it");
  assert.deepEqual(x.edits[0], { field: "university", before: "Old Gulf College", beforeSource: "imported", after: null, editedByName: "Me", editedAt: "2026-12-31T09:00:00.000Z" });
});

test("PD31_RETIRED a saved choice retired from the catalogue shows its name, in the value, the form and the history", async (t) => {
  const x = await setup(t);
  const RETIRED = "46666666-6666-4666-8666-666666666666";
  x.values.university = RETIRED; x.held.add("university");
  x.edits.unshift({ field: "university", before: null, beforeSource: "platform", after: RETIRED, editedByName: "Me", editedAt: "2026-12-31T09:00:00.000Z" });
  x.setLabels({ [RETIRED]: "Old <Gulf> College" });
  const html = await (await x.server.get(page)).text();
  const card = /<li class="profile-card" id="field-university">[\s\S]*?<\/li>/.exec(html)?.[0] ?? "";
  assert.match(card, /data-source="platform">Old &lt;Gulf&gt; College<\/p>/, "PD31_RETIRED the value shows by name");
  assert.match(card, /<option value="" disabled selected>Old &lt;Gulf&gt; College \(no longer offered\): choose<\/option>/, "PD31_RETIRED the form says it is no longer offered");
  assert.doesNotMatch(html, new RegExp(RETIRED.replace(/-/g, "\\-") + "(?!\"|&quot;)"), "PD31_RETIRED the id is never shown as text");
  assert.ok(html.includes("<td>University</td><td>None</td><td>Old &lt;Gulf&gt; College</td>"), "PD31_RETIRED the history shows the name");
});

test("PD31_RETIRED_OWN_KEYS a held value named like an inherited object key shows as itself", async (t) => {
  const x = await setup(t);
  x.values.university = "constructor"; x.held.add("university");
  x.values.nationality = "__proto__"; x.held.add("nationality");
  x.setLabels({});
  const res = await x.server.get(page);
  assert.equal(res.status, 200, "PD31_RETIRED_OWN_KEYS the page renders");
  const html = await res.text();
  assert.match(html, /id="field-university">[\s\S]*?data-source="platform">constructor<\/p>/, "PD31_RETIRED_OWN_KEYS the university shows as stored");
  assert.match(html, /id="field-nationality">[\s\S]*?data-source="platform">__proto__<\/p>/, "PD31_RETIRED_OWN_KEYS the nationality shows as stored");
});

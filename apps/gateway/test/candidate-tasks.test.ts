import assert from "node:assert/strict";
import test from "node:test";
import { candidateTasks } from "../src/shell/candidate-tasks.js";

const NOW = new Date("2026-12-31T09:00:00Z"); // 12:00 in Kuwait
type Input = Parameters<typeof candidateTasks>[0];
const invitation = (positionTitle: string, canAnswer = true) => ({ positionTitle, company: "Sample Cafe", canAnswer });
const interview = (interviewId: string, scheduledAt: string, status = "scheduled") => ({ interviewId, scheduledAt, status, durationMinutes: 45, positionTitle: "Barista", company: "Sample Cafe" });
const PENDING = { state: "unavailable", freshness: { kind: "not_imported" } };

/** Everything in order and nothing waiting, except what `over` says. */
function person(over: { invitations?: unknown[]; interviews?: unknown[]; civil?: unknown; files?: string[] | Error; placed?: number; bank?: unknown; imported?: string[]; importedExpired?: boolean } = {}, input: Partial<Input> = {}): Input {
  const pendingFields = over.imported ? { state: "available", value: over.imported, freshness: { kind: "imported_snapshot" } } : PENDING;
  return { session: "s", personId: "p", candidate: true, now: NOW,
    documents: { list: async () => { const files = over.files ?? ["civil-id-front", "civil-id-back"]; if (files instanceof Error) throw files; return files.map(type => ({ type })); } },
    login: {
      recruitInvitations: { mine: async () => ({ status: 200, body: { invitations: over.invitations ?? [] } }) },
      recruitInterviews: { mine: async () => ({ status: 200, body: { interviews: over.interviews ?? [] } }) },
      civilId: { readOwn: async () => over.civil === undefined ? { maskedNumber: "2900•••••000", expiry: "2027-12-31" } : over.civil },
      web: { profiles: { readOwn: async () => ({ kind: "found", profile: { asOfDate: null, fields: { pendingFields, nationality: PENDING,
        civilExpired: over.importedExpired === undefined ? PENDING : { state: "available", value: over.importedExpired, freshness: { kind: "imported_snapshot" } } } } }) } },
      work: { placements: { mine: async () => Array(over.placed ?? 1).fill({}) } },
      bankDetails: { current: async () => ({ status: 200, body: { details: over.bank === undefined ? { bankId: "b" } : over.bank } }) },
    }, ...input } as unknown as Input;
}
const titles = async (input: Input) => (await candidateTasks(input)).map(task => task.title);

test("CANDIDATE_TASKS nothing waiting shows nothing, and closed invitations and past or cancelled interviews are not waiting", async () => {
  assert.deepEqual(await candidateTasks(person()), []);
  assert.deepEqual(await candidateTasks(person({ invitations: [invitation("Barista", false)],
    interviews: [interview("over", "2026-12-31T08:15:00Z"), interview("off", "2027-01-02T08:00:00Z", "cancelled")] })), []);
});

test("CANDIDATE_TASKS the next interview is the earliest not yet over, in Kuwait time, and one under way still shows", async () => {
  const [task] = await candidateTasks(person({ interviews: [interview("later", "2027-01-09T07:30:00Z"), interview("next", "2027-01-01T21:30:00Z")] }));
  assert.deepEqual(task, { title: "Your next interview", text: "Saturday 2 January 2027 at 00:30, Kuwait time. Barista at Sample Cafe. You have 1 more after it.", href: "/recruit/interviews/next", action: "See the details" });
  assert.equal((await candidateTasks(person({ interviews: [interview("now", "2026-12-31T08:16:00Z")] })))[0]!.href, "/recruit/interviews/now");
});

test("CANDIDATE_TASKS invitations are counted, open ones only", async () => {
  const [one] = await candidateTasks(person({ invitations: [invitation("Closed", false), invitation("Cashier")] }));
  assert.deepEqual([one!.title, one!.text], ["You have an invitation to answer", "Cashier at Sample Cafe."]);
  assert.equal((await candidateTasks(person({ invitations: [invitation("A"), invitation("B")] })))[0]!.title, "You have 2 invitations to answer");
});

test("CANDIDATE_TASKS the Civil ID item says exactly what is missing, or that it expired, and links to where it is fixed", async () => {
  const of = async (over: Parameters<typeof person>[0], input?: Partial<Input>) => { const tasks = await candidateTasks(person(over, input)); assert.ok(tasks.length < 2); return tasks[0] && [tasks[0].title, tasks[0].text.split(". ")[0], tasks[0].href]; };
  assert.deepEqual(await of({ civil: null, files: [] }), ["Finish your Civil ID", "Still missing: the number, the expiry date, a photo of the front, a photo of the back", "/profile/civil-id"]);
  assert.deepEqual(await of({ files: ["civil-id-front"] }), ["Finish your Civil ID", "Still missing: a photo of the back", "/profile/documents"]);
  assert.deepEqual(await of({ civil: { maskedNumber: "2", expiry: "2026-12-30" } }), ["Your Civil ID has expired", "It expired on 30 December 2026", "/profile/civil-id"]);
  assert.equal(await of({ civil: { maskedNumber: "2", expiry: "2026-12-31" } }), undefined, "it is still valid on its last day");
  assert.equal(await of({ civil: null, imported: [] }), undefined, "the previous system already held the number and expiry");
  assert.deepEqual(await of({ civil: null, imported: [], importedExpired: true }), ["Your Civil ID has expired", "You can’t be paid until we have your valid Civil ID.", "/profile/civil-id"], "expired in the previous system");
  assert.equal(await of({ civil: null, imported: [], importedExpired: false }), undefined, "valid in the previous system");
  assert.equal(await of({ importedExpired: true }), undefined, "a date saved here replaces the previous system's");
  assert.equal(await of({ files: Error("storage down") }), undefined, "photos that could not be read are not called missing");
  assert.equal(await of({ files: [] }, { documents: undefined }), undefined, "nor are photos this deployment cannot take");
});

test("CANDIDATE_TASKS bank details are asked of a placed candidate only, and neither they nor the Civil ID of anyone else", async () => {
  assert.deepEqual(await titles(person({ bank: null })), ["Add your bank details"]);
  assert.deepEqual(await titles(person({ bank: null, placed: 0 })), []);
  assert.deepEqual(await titles(person({ bank: null, civil: null, files: [] }, { candidate: false })), []);
});

test("CANDIDATE_TASKS a part that fails or is not served leaves out its own item only", async () => {
  const all = { invitations: [invitation("Cashier")], interviews: [interview("next", "2027-01-02T07:30:00Z")], civil: null, bank: null };
  const every = await titles(person(all));
  assert.deepEqual(every, ["Your next interview", "You have an invitation to answer", "Finish your Civil ID", "Add your bank details"]);
  for (const [part, title] of [["recruitInterviews", every[0]], ["recruitInvitations", every[1]], ["civilId", every[2]], ["bankDetails", every[3]]] as const) {
    const left = every.filter(t => t !== title), gone = person(all), broken = person(all);
    delete (gone.login as unknown as Record<string, unknown>)[part];
    (broken.login as unknown as Record<string, unknown>)[part] = new Proxy({}, { get: () => async () => { throw Error(`${part} down`); } });
    assert.deepEqual([await titles(gone), await titles(broken)], [left, left], part);
  }
});

test("CANDIDATE_TASKS a part that never answers is left out after the wait, and the rest still shows", async () => {
  const input = person({ invitations: [invitation("Cashier")], bank: null });
  (input.login as unknown as Record<string, unknown>).recruitInterviews = { mine: () => new Promise(() => undefined) };
  assert.deepEqual((await candidateTasks(input, 20)).map(task => task.title), ["You have an invitation to answer", "Add your bank details"]);
});

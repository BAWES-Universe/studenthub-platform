import { deriveProfileCompleteness, kuwaitDate } from "@studenthub/profile";
import type { CandidateDocuments } from "../../../../packages/private-documents/src/candidate-lifecycle.js";
import type { GatewayRouteLogin } from "../routes/context.js";
import type { BrowserLoginApplication } from "../web-ui.js";

/**
 * U-01: what is waiting for a person on their own home page, as the previous system's home did: invitations to answer,
 * the next interview, and the Civil ID and bank details pay depends on. Each is read from the part that owns it, for the
 * signed-in person only. A part that is not served, cannot be read or is slow leaves its own item out and never the page.
 */
export interface CandidateTask { readonly title: string; readonly text: string; readonly href: string; readonly action: string }
type Input = {
  readonly login: GatewayRouteLogin & Pick<BrowserLoginApplication, "web">; readonly session: string; readonly personId: string;
  /** Whether the person holds the candidate role: Civil ID and bank details are asked of candidates only. */
  readonly candidate: boolean; readonly documents?: Pick<CandidateDocuments, "list">; readonly now: Date;
};

const WEEKDAY = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kuwait", weekday: "long" });
const DATE = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kuwait", day: "numeric", month: "long", year: "numeric" });
const TIME = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kuwait", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const DAY = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric", month: "long", year: "numeric" });

async function invitations({ login, session }: Input): Promise<CandidateTask | undefined> {
  const mine = await login.recruitInvitations?.mine(session);
  if (mine?.status !== 200 || !("invitations" in mine.body)) return undefined;
  const open = mine.body.invitations.filter(invitation => invitation.canAnswer);
  if (!open.length) return undefined;
  return { title: open.length === 1 ? "You have an invitation to answer" : `You have ${open.length} invitations to answer`,
    text: open.length === 1 ? `${open[0]!.positionTitle} at ${open[0]!.company}.` : `The latest is ${open[0]!.positionTitle} at ${open[0]!.company}.`,
    href: "/recruit/invitations", action: open.length === 1 ? "See the invitation" : "See your invitations" };
}

async function interview({ login, session, now }: Input): Promise<CandidateTask | undefined> {
  const mine = await login.recruitInterviews?.mine(session);
  if (mine?.status !== 200 || !("interviews" in mine.body)) return undefined;
  // Until it is over, not until it starts: someone running late still needs the place.
  const ahead = mine.body.interviews.filter(item => item.status === "scheduled" && Date.parse(item.scheduledAt) + item.durationMinutes * 60_000 > now.getTime())
    .sort((a, b) => Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt));
  const next = ahead[0];
  if (!next) return undefined;
  const at = new Date(next.scheduledAt), others = ahead.length - 1;
  return { title: "Your next interview", text: `${WEEKDAY.format(at)} ${DATE.format(at)} at ${TIME.format(at)}, Kuwait time. ${next.positionTitle} at ${next.company}.${others ? ` You have ${others} more after it.` : ""}`,
    href: `/recruit/interviews/${encodeURIComponent(next.interviewId)}`, action: "See the details" };
}

async function civilId({ login, session, personId, candidate, documents, now }: Input): Promise<CandidateTask | undefined> {
  if (!candidate || !login.civilId || !login.web) return undefined;
  const [saved, profile, files] = await Promise.all([login.civilId.readOwn(personId),
    login.web.profiles.readOwn({ requesterPrincipalId: personId, targetPersonId: personId }),
    // Photos that could not be read are not reported as missing.
    documents?.list(session).then(list => list.map(file => file.type)).catch(() => undefined)]);
  if (profile.kind !== "found") return undefined;
  // The profile's own rule decides what is missing, including what the previous system already held; only its Civil ID answers are used.
  const known = <T>(value: T) => ({ state: "available" as const, value });
  const result = deriveProfileCompleteness({ profile: known(profile.profile), principalEmailPresent: known(true), activeBackground: known({ educationCount: 1, skillCount: 1 }),
    documentTypesOnFile: known((files ?? ["civil-id-front", "civil-id-back"]).filter((type): type is "civil-id-front" | "civil-id-back" => type === "civil-id-front" || type === "civil-id-back")),
    civilIdRecorded: known({ number: Boolean(saved?.maskedNumber?.trim()), expiry: Boolean(saved?.expiry) }), writtenNationalityCode: known("KW") });
  if (result.kind !== "available") return undefined;
  const words = { civil_id: "the number", civil_expiry: "the expiry date", civil_front: "a photo of the front", civil_back: "a photo of the back" } as const;
  const missing = (Object.keys(words) as (keyof typeof words)[]).filter(key => result.pendingFields.includes(key));
  const why = "You can’t be paid until we have your valid Civil ID.";
  const update = { href: "/profile/civil-id", action: "Update your Civil ID" };
  if (saved?.expiry && saved.expiry < kuwaitDate(now))
    return { title: "Your Civil ID has expired", text: `It expired on ${DAY.format(new Date(`${saved.expiry}T00:00:00Z`))}. ${why}`, ...update };
  // Nothing saved here yet: the previous system's date is not shown, only whether it has passed.
  const imported = profile.profile.fields.civilExpired;
  if (!saved && imported?.state === "available" && imported.value) return { title: "Your Civil ID has expired", text: why, ...update };
  if (!missing.length) return undefined;
  const details = missing.some(key => key === "civil_id" || key === "civil_expiry");
  return { title: "Finish your Civil ID", text: `Still missing: ${missing.map(key => words[key]).join(", ")}. ${why}`,
    href: details ? "/profile/civil-id" : "/profile/documents", action: details ? "Add your Civil ID" : "Add the photos" };
}

async function bank({ login, session, personId, candidate }: Input): Promise<CandidateTask | undefined> {
  // Asked, as before, only of someone with work to be paid for: anyone who has been placed.
  if (!candidate || !login.bankDetails || !login.work || !(await login.work.placements.mine(personId)).length) return undefined;
  const own = await login.bankDetails.current(session);
  if (own.status !== 200 || (own.body as { details?: unknown } | undefined)?.details !== null) return undefined;
  return { title: "Add your bank details", text: "You can’t be paid until we have your bank details.", href: "/profile/bank", action: "Add your bank details" };
}

/** How long the page waits for any one item. */
export const TASK_WAIT_MS = 2000;
/** What `read` finds, or nothing when it fails or is not back in time. Only the wait ends: a slow query still runs to its own end. */
function within(read: Promise<CandidateTask | undefined>, waitMs: number): Promise<CandidateTask | undefined> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(undefined), waitMs);
    read.catch(() => undefined).then(task => { clearTimeout(timer); resolve(task); });
  });
}

/** In the order they should be dealt with; empty when nothing is waiting. */
export async function candidateTasks(input: Input, waitMs = TASK_WAIT_MS): Promise<readonly CandidateTask[]> {
  const found = await Promise.all([interview, invitations, civilId, bank].map(read => within(read(input), waitMs)));
  return found.filter((task): task is CandidateTask => task !== undefined);
}

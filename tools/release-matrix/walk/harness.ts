/**
 * The staging walk: release-matrix `verified` evidence for any lane's screens, walked in a real browser on
 * staging with synthetic people only (design: tools/release-matrix/walk/README.md).
 *
 * - One run makes its own made-up people: run-tagged principals (`sw<run>-<persona>`, email `@walk.invalid`)
 *   that nobody can sign in as through Universe, a tagged company under the operator root and a tagged store.
 *   `candidate` gets a candidate grant (self) on the root, as the candidate pages require; `newcomer` gets nothing.
 *   `staff` gets a subtree staff grant on the root, `owner` an org-owner grant on the company, `manager` store
 *   manager access to the store. There is no `admin`: migration 0002 allows one admin grant on the root
 *   (one_root_admin_grant), and staging's belongs to a real person.
 * - A person is signed in by one short-lived session row per page context, deleted when the journey ends,
 *   as the legacy-twin walker does (tools/legacy-import/src/twin/staging.ts).
 * - Every request and redirect hop stays on the walk origin (`stagingOnly`), so nothing leaves staging.
 * - At the end every grant and store access the run made is revoked, before the result is written. The
 *   tagged people, company and store stay, marked, with nothing granted.
 * - The result holds the screen, case, `pass` or a fixed failure code, the duration and the ids of rows the
 *   run created. It holds no page text, HTML, screenshot, cookie or token.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { stagingOnly, type RouteLike } from "../../legacy-import/src/twin/staging.js";

export const PERSONAS = ["candidate", "newcomer", "owner", "manager", "staff"] as const;
export type Persona = (typeof PERSONAS)[number];

export interface PersonaRef { readonly id: string; readonly name: string; readonly email: string }

/** The run candidate's placement at the run's store, seeded by the harness. */
export interface Placement { readonly personId: string; readonly assignmentId: string }

export interface WalkContext {
  /** The run candidate placed at the run's store, when the seed made one. */
  readonly placement?: Placement;
  /** The operator root the run was seeded under (staff hold their grant there), when the seed names it. */
  readonly operator?: { readonly orgId: string };
  /** The walk origin (staging, or a loopback gateway for a local proof). */
  readonly base: string;
  /** `sw<run>`: put it in every name a journey creates, and look only for rows that carry it. */
  readonly tag: string;
  readonly personas: Readonly<Record<Persona, PersonaRef>>;
  readonly company: { readonly orgId: string; readonly name: string };
  readonly store: { readonly storeId: string; readonly name: string };
  /** Records the id of a row the journey created (ids only). */
  record(kind: string, id: string): void;
  /** Another signed-in page (a Playwright Page), for another persona or another viewport width. */
  pageAs(persona: Persona, width?: number): Promise<any>;
}

/**
 * One case. `run` gets a Playwright Page signed in as `persona` (1280 wide) and the context. A failed check
 * throws an Error whose message is a fixed code, `walk.<lane>.<code>`. Any other throw is reported as
 * `walk.harness.error`, so no text from a page can reach the result.
 */
export interface Journey {
  readonly screen: string;
  readonly case: string;
  readonly persona: Persona;
  readonly run: (page: any, ctx: WalkContext) => Promise<void>;
  /**
   * What a passing case proves. `functional` (the default): the screen does its job for the persona. `refusal`: only
   * that the screen is kept from people who must not reach it. Refusal evidence never verifies a screen on its own.
   */
  readonly evidence?: Evidence;
}

export type Evidence = "functional" | "refusal";

export interface CaseResult {
  readonly screen: string;
  readonly case: string;
  /** `pass`, or the fixed failure code. */
  readonly status: string;
  readonly evidence: Evidence;
  readonly ms: number;
  readonly created: readonly { readonly kind: string; readonly id: string }[];
}

export interface WalkResult {
  readonly schemaVersion: 1;
  readonly run: string;
  readonly revision: string;
  readonly origin: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly syntheticOnly: true;
  readonly seeded: { readonly personas: readonly string[]; readonly orgId: string; readonly storeId: string } | null;
  readonly cleanup: { readonly sessionsLeft: number; readonly grantsLeft: number; readonly storeAccessLeft: number };
  readonly cases: readonly CaseResult[];
}

export const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const KIND = /^[a-z][a-z0-9_.-]{0,39}$/;
export const CODE = /^walk\.[a-z]+\.[A-Za-z0-9_.-]{1,80}$/;
export const RUN = /^[0-9]{1,20}$/;
export const SCREEN = /^[A-Z]{1,2}-[0-9]{2}$/;
const CASE = /^[ -~]{1,120}$/;
const WIDTHS = [320, 390, 768, 1024, 1280, 1440] as const;

/** What the walk needs from the platform database, so tests need none. */
export interface SeedPort {
  /** Makes the run's people, company, store and grants, all named with the tag. */
  /** Seeds the run; may return the candidate's placement at the run's store (for O-07, M-02, M-05), ended again by unseed. */
  seed(tag: string, personas: Readonly<Record<Persona, PersonaRef>>, company: WalkContext["company"], store: WalkContext["store"]): Promise<void | { readonly placement?: Placement; readonly operatorOrgId?: string }>;
  /** Revokes every grant and store access these people hold. Safe after a partial seed. */
  unseed(personaIds: readonly string[], company: WalkContext["company"]): Promise<void>;
  putSession(token: string, principalId: string): Promise<void>;
  deleteSession(token: string): Promise<void>;
  leftovers(personaIds: readonly string[]): Promise<{ sessions: number; grants: number; storeAccess: number }>;
}

/** The part of Playwright the walk opens contexts with. */
export interface BrowserPort {
  newContext(options: { serviceWorkers: "block"; viewport: { width: number; height: number }; locale: string }): Promise<{
    addCookies(cookies: { name: string; value: string; domain: string; path: string; secure: boolean; httpOnly: boolean; sameSite: "Lax" }[]): Promise<void>;
    route(url: string, handler: (route: RouteLike) => Promise<void>): Promise<void>;
    newPage(): Promise<unknown>;
    close(): Promise<void>;
  }>;
}

const SESSION_COOKIE = "__Host-studenthub_session";

export interface WalkOptions {
  readonly run: string;
  readonly revision: string;
  readonly origin: string;
  readonly db: SeedPort;
  readonly browser: BrowserPort;
  readonly now?: () => Date;
  /** Per-case bound; a journey still running after it is `walk.harness.timeout`. */
  readonly caseTimeoutMs?: number;
  /** After a case ends, how long its sign-ins still in flight may take to settle; past it, the session count is unknown (-1). */
  readonly settleMs?: number;
}

/** The names a run uses, all derived from its number. */
export function walkPlan(run: string, storeId: string = randomUUID()) {
  const tag = `sw${run}`;
  const personas = Object.fromEntries(PERSONAS.map((p) => [p, { id: `${tag}-${p}`, name: `Walk ${p} ${tag}`, email: `${tag}-${p}@walk.invalid` }])) as Record<Persona, PersonaRef>;
  return { tag, personas, company: { orgId: `${tag}-company`, name: `Walk Company ${tag}` }, store: { storeId, name: `Walk Store ${tag}` } };
}

export async function walk(journeys: readonly Journey[], options: WalkOptions): Promise<WalkResult> {
  const { run, revision, origin, db, browser } = options;
  const now = options.now ?? (() => new Date());
  if (!RUN.test(run)) throw new Error("walk.config.run");
  if (!/^[0-9a-f]{40}$/.test(revision)) throw new Error("walk.config.revision");
  const at = new URL(origin);
  if (at.protocol !== "https:" || at.origin !== origin) throw new Error("walk.config.origin");
  for (const j of journeys) if (!SCREEN.test(j.screen) || !CASE.test(j.case) || !(PERSONAS as readonly string[]).includes(j.persona)) throw new Error("walk.config.journey");
  if (new Set(journeys.map((j) => `${j.screen}/${j.case}`)).size !== journeys.length) throw new Error("walk.config.duplicateCase");

  const plan = walkPlan(run);
  const ids = PERSONAS.map((p) => plan.personas[p].id);
  const startedAt = now().toISOString();
  const cases: CaseResult[] = [];
  let seeded = false;
  let unsettled = 0;
  try {
    let placement: Placement | undefined, operatorOrgId: string | undefined;
    try {
      const made = await db.seed(plan.tag, plan.personas, plan.company, plan.store);
      placement = made?.placement; operatorOrgId = made?.operatorOrgId; seeded = true;
    } catch { /* every case then fails walk.harness.seed */ }
    for (const journey of journeys) {
      const started = Date.now();
      const created: { kind: string; id: string }[] = [];
      const closers: (() => Promise<void>)[] = [];
      // A case ends at its deadline, but its journey (and any sign-in in flight) may still run: once ended, no new
      // sign-in starts, and one that completes late closes its own context and deletes its own session row.
      let ended = false;
      const inflight = new Set<Promise<unknown>>();
      const open = (persona: Persona, width = 1280): Promise<unknown> => {
        if (ended) return Promise.reject(new Error("walk.harness.ended"));
        if (!(PERSONAS as readonly string[]).includes(persona) || !(WIDTHS as readonly number[]).includes(width)) return Promise.reject(new Error("walk.harness.persona"));
        const token = randomBytes(32).toString("base64url");
        const dropSession = async () => { await db.deleteSession(token).catch(() => undefined); };
        closers.push(dropSession);
        const opening = (async () => {
          let context: Awaited<ReturnType<BrowserPort["newContext"]>> | undefined;
          try {
            await db.putSession(token, plan.personas[persona].id);
            context = await browser.newContext({ serviceWorkers: "block", viewport: { width, height: 900 }, locale: "en-GB" });
            const made = context;
            closers.push(async () => { await made.close().catch(() => undefined); });
            // Nothing leaves the walk origin: a request or any redirect hop elsewhere is aborted unsent.
            await context.route("**/*", stagingOnly(origin, new Map(), new Set()));
            await context.addCookies([{ name: SESSION_COOKIE, value: token, domain: at.hostname, path: "/", secure: true, httpOnly: true, sameSite: "Lax" }]);
            const page = await context.newPage();
            if (ended) throw new Error("walk.harness.ended");
            return page;
          } catch {
            if (ended) { await context?.close().catch(() => undefined); await dropSession(); }
            throw new Error("walk.harness.signIn");
          }
        })();
        inflight.add(opening);
        void opening.then(() => inflight.delete(opening), () => inflight.delete(opening));
        return opening;
      };
      let status = "pass";
      const evidence: Evidence = journey.evidence === "refusal" ? "refusal" : "functional";
      try {
        if (journey.evidence !== undefined && journey.evidence !== "functional" && journey.evidence !== "refusal") throw new Error("walk.harness.evidence");
        if (!seeded) throw new Error("walk.harness.seed");
        // The deadline covers the first sign-in too.
        await bounded((async () => {
          const page = await open(journey.persona);
          const ctx: WalkContext = {
            base: origin, tag: plan.tag, personas: plan.personas, company: plan.company, store: plan.store, ...(placement ? { placement } : {}), ...(operatorOrgId ? { operator: { orgId: operatorOrgId } } : {}),
            record(kind, id) { if (!KIND.test(kind) || !ID.test(id)) throw new Error("walk.harness.badRecord"); created.push({ kind, id }); },
            pageAs: (persona, width) => open(persona, width),
          };
          await journey.run(page, ctx);
        })(), options.caseTimeoutMs ?? 120_000);
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        status = CODE.test(message) ? message : "walk.harness.error";
      } finally {
        ended = true;
        // Sign-ins still in flight settle (each cleans up after itself once ended), within a bound; one that does not
        // leaves the cleanup unknown rather than counted clean.
        if (inflight.size && !await settles([...inflight], options.settleMs ?? 10_000)) unsettled++;
        // Newest first: each context closes, then its session row is deleted.
        for (const close of closers.reverse()) await close();
      }
      cases.push({ screen: journey.screen, case: journey.case, status, evidence, ms: Date.now() - started, created });
    }
  } finally {
    await db.unseed(ids, plan.company).catch(() => undefined);
  }
  const counted = await db.leftovers(ids).catch(() => ({ sessions: -1, grants: -1, storeAccess: -1 }));
  const left = unsettled ? { ...counted, sessions: -1 } : counted;
  return { schemaVersion: 1, run, revision, origin, startedAt, finishedAt: now().toISOString(), syntheticOnly: true,
    seeded: seeded ? { personas: ids, orgId: plan.company.orgId, storeId: plan.store.storeId } : null,
    cleanup: { sessionsLeft: left.sessions, grantsLeft: left.grants, storeAccessLeft: left.storeAccess }, cases };
}

/** True when every promise settles within ms. */
async function settles(work: readonly Promise<unknown>[], ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), ms); });
  try { return await Promise.race([Promise.allSettled(work).then(() => true as const), timeout]); } finally { clearTimeout(timer); }
}

function bounded<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("walk.harness.timeout")), ms); });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

const clean = (r: WalkResult) => r.cleanup.sessionsLeft === 0 && r.cleanup.grantsLeft === 0 && r.cleanup.storeAccessLeft === 0;

/** One line per case and a total: ids and codes only. */
export function walkReceipt(result: WalkResult): string[] {
  const lines = result.cases.map((c) => `walk ${c.screen} ${c.status} evidence=${c.evidence} ms=${c.ms} created=${c.created.length}`);
  const passed = result.cases.filter((c) => c.status === "pass").length;
  const { sessionsLeft, grantsLeft, storeAccessLeft } = result.cleanup;
  lines.push(`walk run=${result.run} revision=${result.revision} seeded=${result.seeded ? "yes" : "no"} cases=${result.cases.length} pass=${passed} sessionsLeft=${sessionsLeft} grantsLeft=${grantsLeft} storeAccessLeft=${storeAccessLeft}`);
  return lines;
}

/**
 * A screen is verified by a run only when every case for it passed, at least one of them is functional evidence, and
 * the cleanup left nothing granted or signed in. Refusal cases still count against a screen when they fail.
 */
export function verifiedScreens(result: WalkResult): string[] {
  return passedScreens(result).filter(([, functional]) => functional).map(([s]) => s);
}

/** Screens whose cases all passed but hold refusal evidence only: reported, never verified. */
export function refusalOnlyScreens(result: WalkResult): string[] {
  return passedScreens(result).filter(([, functional]) => !functional).map(([s]) => s);
}

/** Screens whose every case passed (after a clean, seeded run), each with whether any case was functional evidence. */
function passedScreens(result: WalkResult): [string, boolean][] {
  if (!clean(result) || result.seeded === null) return [];
  const by = new Map<string, { ok: boolean; functional: boolean }>();
  for (const c of result.cases) {
    const was = by.get(c.screen) ?? { ok: true, functional: false };
    by.set(c.screen, { ok: was.ok && c.status === "pass", functional: was.functional || c.evidence !== "refusal" });
  }
  return [...by].filter(([, v]) => v.ok).map(([s, v]) => [s, v.functional] as [string, boolean]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

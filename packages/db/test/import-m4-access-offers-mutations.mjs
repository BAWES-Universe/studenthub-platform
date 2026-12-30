import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { checkQuiesceDeadline, checkQuiesceResumeNearDeadline, dropRecordedDatabases, quiesceGroup, readRunLedger } from "./helpers/run-database-ledger.mjs";

// Each mutated build must fail one named journey at its pinned assertion.
// The lifecycle, ownership ledger, owner tokens and interruption controls
// follow the contact delta harness. Only this run's recorded DBs are swept.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the legacy offer mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
// @studenthub/db/import resolves to the db package's own build.
const storeImport = new URL("../dist/import/legacy-access.js", import.meta.url);
const mapper = built("tools/legacy-import/src/m4-access-offers.js");
const offers = new URL("../dist/access/legacy-access-offers.js", import.meta.url);
const grant = new URL("../dist/access/legacy-grant.js", import.meta.url);
const decisions = new URL("../dist/access/legacy-decisions.js", import.meta.url);
const review = new URL("../dist/access/legacy-access-review.js", import.meta.url);
// The migrations run from source, so 0416's triggers are mutated in place (and restored like the built modules).
const recorder = new URL("../migrations/0416_legacy_access_decision_recorder.sql", import.meta.url);
const successor = new URL("../migrations/0418_legacy_access_desk_successor.sql", import.meta.url);
// The decision trigger as it stands: 0420 replaces 0419's function in place (which replaced 0416's), so its checks are mutated there.
const signoffLock = new URL("../migrations/0420_legacy_access_operator_member.sql", import.meta.url);
const suiteUrl = built("packages/db/test/postgres-import-m4-access-offers.test.js");
const suite = fileURLToPath(suiteUrl);
const JOURNEYS = ["OFFERS_BASELINE", "OFFERS_IDENTITY", "OFFERS_SIGNOFF", "OFFERS_ASSIGN", "OFFERS_AUTHORITY", "OFFERS_ROUNDTRIP", "OFFERS_GROUPS", "OFFERS_RESTORE", "OFFERS_HELD", "OFFERS_SERIAL", "OFFERS_LOCKS", "OFFERS_RESTART", "OFFERS_EXPIRY", "OFFERS_LAPSE_SOURCE", "OFFERS_LAPSE_RESTORE", "OFFERS_LAPSE_GATES", "OFFERS_LAPSE_DISMISSED", "OFFERS_RECORDER", "OFFERS_DESK_SUCCESSOR", "OFFERS_SIGNOFF_RACE"];
const BASELINE_STEP = "baseline rules";
const mutations = [
  ["deleted person included", "baseline rules", "OFFERS_BASELINE", mapper,
    "!off(person.deleted)", "false"],
  ["manager requires contact", "baseline rules", "OFFERS_BASELINE", mapper,
    "const manager = legacyTable === \"store_manager\"", "const manager = false"],
  ["staff name missing", "staff names only", "OFFERS_BASELINE", mapper,
    "const contactDisplay = [name, raw]", "const contactDisplay = [raw]"],
  ["independent pointer suppressed", "baseline rules", "OFFERS_BASELINE", mapper,
    "legacyTable === \"store\" && pairs.has(pair)", "legacyTable === \"store\""],
  ["pointer alone offered", "baseline rules", "OFFERS_BASELINE", mapper,
    ": legacyTable === \"store\" ? \"access.pointerOnly\" : null,", ": null,"],
  ["pointer reason lost to the duplicate and policy rules", "baseline rules", "OFFERS_BASELINE", storeImport,
    "!row.emailHmac || row.reason === \"access.pointerOnly\" ? row.reason", "!row.emailHmac ? row.reason"],
  ["collapse disabled", "store pair collapses", "OFFERS_GROUPS", mapper,
    "legacyTable === \"store\" && pairs.has(pair)", "false"],
  ["unnormalisable reviewed", "unnormalisable reviewed", "OFFERS_RESTORE", mapper,
    "!normalised ? \"access.unnormalisable\"", "!normalised ? \"access.unverified\""],
  ["unverified to staff", "unverified to staff", "OFFERS_ASSIGN", mapper,
    "const normalised = on(verification) ?", "const normalised = true ?"],
  ["expired offer listed", "an expired offer is not listed", "OFFERS_EXPIRY", offers,
    "WHERE r.state='open' AND r.expires_at > clock_timestamp() AND r.email_hmac=$1", "WHERE r.state='open' AND r.email_hmac=$1"],
  ["expired offer accepted", "nor accepted", "OFFERS_EXPIRY", offers,
    "if (record.state !== \"open\" || record.lapsed)", "if (record.state !== \"open\")"],
  ["lapsed offer left unrecorded (the database refuses the write)", "write exit 0 m4.failed", "OFFERS_EXPIRY", storeImport,
    "if (current?.kind === \"offer\" && current.expired) {", "if (false) {"],
  ["expired staff item reopened as an offer (the database refuses the write)", "write exit 0 m4.failed", "OFFERS_EXPIRY", storeImport,
    "FROM legacy_access_expiries ORDER BY offer_id FOR SHARE\")).rows", "FROM legacy_access_expiries WHERE false\")).rows"],
  ["expiry kept only when the offer reason holds (the database refuses the write)", "write exit 0 m4.failed", "OFFERS_LAPSE_SOURCE", storeImport,
    "if (current?.kind === \"offer\" && current.expired) {", "if (current?.kind === \"offer\" && current.expired && derived === null) {"],
  ["lapse recorded only for an unchanged source (the database refuses the write)", "write exit 0 m4.failed", "OFFERS_LAPSE_RESTORE", storeImport,
    "if (current?.kind === \"offer\" && current.expired) {", "if (current?.kind === \"offer\" && current.expired && row?.digest === current.digest) {"],
  ["lapse recorded under the current source", "a fresh offer for the changed source, and the claim untouched", "OFFERS_LAPSE_RESTORE", storeImport,
    "expiries.add(expiredSource({ legacyTable: current.legacy_table, legacyId: current.legacy_id, digest: current.digest,", "expiries.add(expiredSource({ legacyTable: current.legacy_table, legacyId: current.legacy_id, digest: row?.digest ?? current.digest,"],
  ["expiry read from the current item only (the database refuses the write)", "write exit 0 m4.failed", "OFFERS_LAPSE_SOURCE", storeImport,
    "derived === null && row && expiries.has(expiredSource(row))", "derived === null && row && current?.kind === \"offer\" && current.expired"],
  ["staff item keeps a stale reason", "a policy change back to offers does not renew the expired source", "OFFERS_LAPSE_SOURCE", storeImport,
    "return current.kind === \"review\" && current.reason !== reason ? \"policy\" : null;", "return null;"],
  ["expiry ignores a changed source", "a fresh offer for the changed source", "OFFERS_LAPSE_SOURCE", storeImport,
    "JSON.stringify([r.legacyTable, r.legacyId, r.digest, r.orgId, r.storeId])", "JSON.stringify([r.legacyTable, r.legacyId])"],
  ["expiry withdrawn as a policy change", "the lapsed offer is withdrawn as expired", "OFFERS_EXPIRY", storeImport,
    "if (current.kind === \"offer\" && current.expired)\n        return \"expired\";", ""],
  ["expiry withdrawn under the staff item's reason", "the lapsed offer is withdrawn as expired, though its staff item carries the policy reason", "OFFERS_LAPSE_SOURCE", storeImport,
    "if (current.kind === \"offer\" && current.expired)\n        return \"expired\";", "if (current.kind === \"offer\" && current.expired && reason === \"access.offerExpired\")\n        return \"expired\";"],
  ["dismissal lost on a reason-only change", "a reason-only change keeps the dismissed item", "OFFERS_LAPSE_DISMISSED", storeImport,
    "if (current?.state === \"dismissed\" && row && (cause === \"policy\" || cause === \"group\")) {", "if (false) {"],
  ["legacy verification hidden", "legacy verification hidden", "OFFERS_IDENTITY", offers,
    "v.source='oidc'", "true"],
  ["negative oidc hidden", "negative oidc hidden", "OFFERS_IDENTITY", offers,
    "AND v.verified AND", "AND true AND"],
  ["wrong address hidden", "wrong address hidden", "OFFERS_IDENTITY", offers,
    "r.email_hmac=$1\n", "r.email_hmac<>$1\n"],
  ["wrong key hidden", "wrong key hidden", "OFFERS_IDENTITY", offers,
    "rows[0].fingerprint === accessFingerprint(this.#key)", "true"],
  ["pending run blocks claim", "pending run blocks claim", "OFFERS_IDENTITY", offers,
    "if (!await accepted(client))", "if (false)"],
  ["pending run blocks staff", "pending run blocks staff", "OFFERS_IDENTITY", review,
    "if (!await accepted(client))", "if (false)"],
  ["staff preview of an expired offer", "no assignment preview for an expired offer", "OFFERS_EXPIRY", review,
    "if (record.lapsed)", "if (false)"],
  ["staff records CTE not inlined", "the exact-id staff query inlines its records CTE", "OFFERS_EXPIRY", review,
    "claimed_by,expires_at FROM legacy_access_offers", "claimed_by,CASE WHEN clock_timestamp() IS NOT NULL THEN expires_at END FROM legacy_access_offers"],
  ["staff lapse ignores the deadline", "the staff queue marks the lapsed offer expired", "OFFERS_EXPIRY", review,
    "r.expires_at <= clock_timestamp() AS lapsed", "false AS lapsed"],
  ["staff queue hides expiry", "the staff queue marks the lapsed offer expired", "OFFERS_EXPIRY", review,
    "...(r.lapsed ? { expired: true } : {})", "...({})"],
  ["duplicate claim", "duplicate claim", "OFFERS_IDENTITY", offers,
    "return \"alreadyAccepted\";", "return \"notFound\";"],
  ["audit correlation", "audit correlation", "OFFERS_IDENTITY", grant,
    "requestId: id", "requestId: \"missing\""],
  ["event correlation", "event correlation", "OFFERS_IDENTITY", grant,
    "legacy access, imported (", "incorrect reason ("],
  ["staff only queue", "staff only queue", "OFFERS_ASSIGN", review,
    "if (!await this.#staff(client, caller))", "if (false)"],
  ["no self assignment", "no self assignment", "OFFERS_ASSIGN", review,
    "if (target === caller)", "if (false)"],
  ["single use", "single use", "OFFERS_ASSIGN", review,
    "if (confirm && (await client.query", "if (false && (await client.query"],
  ["plain staff cannot assign subtree", "plain staff cannot assign subtree", "OFFERS_AUTHORITY", review,
    "if (!this.options.mayAssign(", "if (false && !this.options.mayAssign("],
  ["dismissal retained", "dismissal retained", "OFFERS_AUTHORITY", review,
    "dismissal_reason=$3 WHERE id=$1", "dismissal_reason=$3 WHERE id=$1 AND false"],
  ["absent D2", "absent D2", "OFFERS_SIGNOFF", decisions,
    "?.policy ?? \"staffOnly\"", "?.policy ?? \"offer\""],
  ["changing back still requires new signoff", "changing back still requires new signoff", "OFFERS_SIGNOFF", decisions,
    "signoff.member_revision !== member.revision ||", ""],
  ["old terms invalid", "old terms invalid", "OFFERS_SIGNOFF", offers,
    "if (version !== this.#version(", "if (false && version !== this.#version("],
  ["disabled policy", "disabled policy", "OFFERS_SIGNOFF", offers,
    "if (!terms || terms.policy !== \"offer\")", "if (!terms)"],
  ["policy history", "policy history", "OFFERS_SIGNOFF", storeImport,
    "if (current.kind !== (reason ? \"review\" : \"offer\"))\n        return \"policy\";", "if (current.kind !== (reason ? \"review\" : \"offer\"))\n        return \"changed\";"],
  ["join group changes peers", "group cause", "OFFERS_GROUPS", storeImport,
    "if (group !== current.group_digest)", "if (false)"],
  ["two retained duplicates", "two retained duplicates", "OFFERS_GROUPS", storeImport,
    "?.length ?? 0) > 1;", "?.length ?? 0) > 2;"],
  ["membership changes even with identical reason", "membership changes even with identical reason", "OFFERS_GROUPS", storeImport,
    "members.sort()", "members.sort().slice(0, 1).concat(members.length > 1 ? [\"many\"] : [])"],
  ["pointer collapses again", "pointer collapses again", "OFFERS_GROUPS", storeImport,
    "collapsed.has(current.legacy_id)", "false"],
  ["restore fills missing link", "restore fills missing link", "OFFERS_RESTORE", storeImport,
    "else if (old && replacement)", "else if (false)"],
  ["no replacement while revoked", "no replacement while revoked", "OFFERS_RESTORE", storeImport,
    "return \"revoked\";", "return \"changed\";"],
  ["round trip history", "first replacement link", "OFFERS_ROUNDTRIP", storeImport,
    "[current.id, cause, replacement]", "[current.id, cause, null]"],
  ["new address replaces staff item", "new address replaces staff item", "OFFERS_ROUNDTRIP", storeImport,
    "current.digest !== row.digest", "current.digest !== row.digest && current.group_digest !== group"],
  ["decline hidden", "decline hidden", "OFFERS_ROUNDTRIP", offers,
    "WHERE r.state='open' AND r.expires_at", "WHERE r.state IN ('open','declined') AND r.expires_at"],
  ["no held claim reported", "write exit 3", "OFFERS_HELD", storeImport,
    "stale.push(current.legacy_id);", "unchanged++;"],
  ["no held assignment reported", "write exit 3", "OFFERS_ASSIGN", storeImport,
    "if (cause && cause !== \"policy\")", "if (cause && cause !== \"policy\" && current.state !== \"assigned\")"],
  ["group change not held", "write exit 3", "OFFERS_HELD", storeImport,
    "if (cause && cause !== \"policy\")", "if (cause && cause !== \"policy\" && cause !== \"group\")"],
  ["paused recipient refused", "paused recipient refused", "OFFERS_LOCKS", offers,
    "if (!hmac || await paused(client, principal))", "if (!hmac)"],
  ["removed store refused", "removed store refused", "OFFERS_LOCKS", grant,
    "AND status='active' FOR SHARE", "FOR SHARE"],
  ["deleted organization refused", "deleted organization refused", "OFFERS_LOCKS", grant,
    "if (!await organizationLive(", "if (false && !await organizationLive("],
  ["target deletion drops store", "target deletion drops store", "OFFERS_LOCKS", storeImport,
    "AND s.status='active'", ""],
  ["target deletion drops company", "target deletion drops company", "OFFERS_LOCKS", storeImport,
    "companies.delete(legacy_id)", "void legacy_id"],
  ["duplicate accept is idempotent", "duplicate accept is idempotent", "OFFERS_SERIAL", offers,
    "return \"alreadyAccepted\";", "return \"notFound\";"],
  ["inherited grant shadowed by self", "inherited grant leaves direct scope alone", "OFFERS_SERIAL", grant,
    "if (inherited)", "if (inherited && !direct)"],
  ["recovered clean baseline", "recovered clean baseline", "OFFERS_RESTART", storeImport,
    "inserted++;", "inserted+=2;"],
  ["claim skips transition", "claim cannot skip final transition", "OFFERS_IDENTITY", offers,
    "await markClaimed(client, record, terms, principal, ref);", "void ref;"],
  ["staff skips target version", "changed target needs another preview", "OFFERS_ASSIGN", review,
    "if (confirm.version !== version)", "if (false)"],
  ["staff omits evidence", "assigned with evidence", "OFFERS_ASSIGN", review,
    "caller, target, evidence, reason, ref, role, scope", "caller, target, reason, reason, ref, role, scope"],
  ["claim compares raw current email", "current email uses the canonical key", "OFFERS_IDENTITY", offers,
    "AND v.email=principal_email_key(p.email)", "AND v.email=p.email"],
  ["verified bypasses staff policy", "staffOnly never offers", "OFFERS_ROUNDTRIP", storeImport,
    "policy === \"offer\" ? null", "true ? null"],
  // 0419 (in 0420's copy) and the issuer: a sign-off waits for an uncommitted D1; a sign-in that ages out while waiting is refused cleanly.
  ["sign-off trigger reads without the lock", "the sign-off waits for the uncommitted member decision", "OFFERS_SIGNOFF_RACE", signoffLock,
    "    LOCK TABLE legacy_access_decisions IN SHARE ROW EXCLUSIVE MODE;\n", ""],
  ["issue inserts an aged sign-in", "a sign-in that aged out while waiting is asked to sign in again", "OFFERS_SIGNOFF_RACE", decisions,
    "WHERE to_timestamp($5) <= t.now AND t.now - to_timestamp($5) <= make_interval(secs => $13)", "WHERE make_interval(secs => $13) IS NOT NULL"],
  // 0418: the successor desk, issue #1293, beside #393 and nothing else, in the issuer and both tables' CHECKs.
  ["issuer takes any issue", "the issuer refuses https://github.com/BAWES-Universe/studenthub-platform/issues/1294#issuecomment-1", "OFFERS_DESK_SUCCESSOR", decisions,
    "(pull\\/393|issues\\/1293)#issuecomment-", "(pull\\/393|issues\\/[0-9]+)#issuecomment-"],
  ["issuer keeps only the old desk", "an issue #1293 comment is accepted by the issuer", "OFFERS_DESK_SUCCESSOR", decisions,
    "(pull\\/393|issues\\/1293)#issuecomment-", "(pull\\/393)#issuecomment-"],
  ["authorization check takes any issue", "an authorization for another link", "OFFERS_DESK_SUCCESSOR", successor,
    "legacy_access_decision_authorizations_desk_url_check\n  CHECK (desk_url ~ '^https://github[.]com/BAWES-Universe/studenthub-platform/(pull/393|issues/1293)",
    "legacy_access_decision_authorizations_desk_url_check\n  CHECK (desk_url ~ '^https://github[.]com/BAWES-Universe/studenthub-platform/(pull/393|issues/[0-9]+)"],
  ["decision check takes any issue", "a decision row with another link, even with its triggers off", "OFFERS_DESK_SUCCESSOR", successor,
    "legacy_access_decisions_desk_url_check\n  CHECK (desk_url ~ '^https://github[.]com/BAWES-Universe/studenthub-platform/(pull/393|issues/1293)",
    "legacy_access_decisions_desk_url_check\n  CHECK (desk_url ~ '^https://github[.]com/BAWES-Universe/studenthub-platform/(pull/393|issues/[0-9]+)"],
  ["decision check keeps only the old desk", "recorded from the #1293 authorization", "OFFERS_DESK_SUCCESSOR", successor,
    "legacy_access_decisions_desk_url_check\n  CHECK (desk_url ~ '^https://github[.]com/BAWES-Universe/studenthub-platform/(pull/393|issues/1293)",
    "legacy_access_decisions_desk_url_check\n  CHECK (desk_url ~ '^https://github[.]com/BAWES-Universe/studenthub-platform/(pull/393)"],
  // 0417: the access pages trust only the latest ok write that reconciled access and was activated after its receipt.
  ["access live without activation", "a write that skipped access hides offers", "OFFERS_IDENTITY", grant,
    "AND h.activated_invocation = w.invocation", ""],
  ["incomplete write activated", "an incomplete write cannot be activated", "OFFERS_IDENTITY", storeImport,
    "AND w.status = 'ok'", ""],
  // 0416: decisions only from a one-time authorization. Each database check is the only guard for a row written past
  // the CLI (the journey's direct inserts); each CLI and page check is the only guard of its own (the request match,
  // the operator organization, the issue page's operator, member and signer checks, and the reader's separation).
  ["used authorization recorded", "the database refuses a used authorization", "OFFERS_RECORDER", signoffLock,
    "IF NOT FOUND OR a.used_at IS NOT NULL OR", "IF NOT FOUND OR"],
  ["expired authorization recorded", "the database refuses an expired authorization", "OFFERS_RECORDER", signoffLock,
    " OR a.expires_at <= clock_timestamp()", ""],
  ["other target recorded", "the database refuses an authorization for another target", "OFFERS_RECORDER", signoffLock,
    "OR a.target_id IS DISTINCT FROM (SELECT target_id FROM legacy_import_target) THEN", "THEN"],
  ["recorder not the authorization's", "the database refuses a recorder the authorization does not name", "OFFERS_RECORDER", signoffLock,
    "IF NEW.recorded_by IS DISTINCT FROM a.principal_id OR", "IF"],
  ["value not the authorization's", "the database refuses a value the authorization does not name", "OFFERS_RECORDER", signoffLock,
    "OR NEW.value IS DISTINCT FROM a.value ", ""],
  ["member revision not the authorization's", "the database refuses a member revision the authorization does not name", "OFFERS_RECORDER", signoffLock,
    " OR NEW.member_revision IS DISTINCT FROM a.member_revision\n", "\n"],
  ["operator not rechecked at insert", "operator staff at self scope is refused in the database", "OFFERS_RECORDER", signoffLock,
    "  IF NOT EXISTS (SELECT 1 FROM principals p", "  IF false AND NOT EXISTS (SELECT 1 FROM principals p"],
  ["sign-off of a replaced member decision", "the database refuses a sign-off of a replaced D1", "OFFERS_RECORDER", signoffLock,
    "IF latest IS DISTINCT FROM NEW.member_revision OR member_value IS DISTINCT FROM NEW.value THEN", "IF false THEN"],
  ["recorder signs own member decision", "the database refuses the admin's own sign-off past the page", "OFFERS_RECORDER", signoffLock,
    "IF member_by = NEW.recorded_by THEN", "IF false THEN"],
  ["authorization not marked used", "the authorization is used", "OFFERS_RECORDER", signoffLock,
    "  UPDATE legacy_access_decision_authorizations SET used_at = clock_timestamp() WHERE id = a.id;", ""],
  ["authorization rewritten as it is used", "an unused authorization is never rewritten as it is used", "OFFERS_RECORDER", recorder,
    "\n     OR (to_jsonb(NEW) - 'used_at') <> (to_jsonb(OLD) - 'used_at')", ""],
  ["request value not matched", "refused decisionAuthorization", "OFFERS_RECORDER", decisions,
    "|| a.value !== request.value", ""],
  ["request desk link not matched", "refused decisionAuthorization", "OFFERS_RECORDER", decisions,
    "|| a.desk_url !== request.deskUrl", ""],
  ["operator organization not matched", "refused decisionAuthorization", "OFFERS_RECORDER", decisions,
    "a.operator_org_id !== operatorOrgId || ", ""],
  ["issue skips the operator check", "a staff member of another organization", "OFFERS_RECORDER", decisions,
    "return refuse(\"notOperator\");", "void 0;"],
  ["issue signs an older member decision", "a sign-off of an older D1", "OFFERS_RECORDER", decisions,
    "return refuse(\"memberChanged\");", "void 0;"],
  ["issue lets the recorder sign off", "the page refuses the admin's sign-off of their own D1", "OFFERS_RECORDER", decisions,
    "return refuse(\"signerIsRecorder\");", "void 0;"],
  ["reader accepts a same-person sign-off", "a same-person sign-off reads as no terms", "OFFERS_RECORDER", decisions,
    "|| signoff.recorded_by === member.recorded_by)", ")"],
  // 0420 (B-1, option C1): operator staff proposes D1 and D2, only the operator admin signs off, on root only, and the
  // sign-off names the latest claim policy. Database checks, then the issuer's and the reader's.
  ["root organization not required", "the database refuses an authorization on another organization, even its admin's", "OFFERS_RECORDER", signoffLock,
    "IF a.operator_org_id IS DISTINCT FROM 'root' THEN", "IF false THEN"],
  ["operator staff signs off at insert", "the database refuses operator staff's sign-off", "OFFERS_RECORDER", signoffLock,
    "(NEW.decision <> 'D3' AND g.role = 'staff'", "(g.role = 'staff'"],
  ["staff at self scope recorded", "operator staff at self scope is refused in the database", "OFFERS_RECORDER", signoffLock,
    "AND g.role = 'staff' AND g.scope = 'subtree')))) THEN", "AND g.role = 'staff')))) THEN"],
  ["sign-off of a replaced claim policy", "the database refuses a sign-off of a replaced claim policy", "OFFERS_RECORDER", signoffLock,
    "IF latest_claim IS NULL OR latest_claim IS DISTINCT FROM NEW.claim_revision THEN", "IF false THEN"],
  ["claim revision not the authorization's", "the database refuses a claim revision the authorization does not name", "OFFERS_RECORDER", signoffLock,
    "\n     OR NEW.claim_revision IS DISTINCT FROM a.claim_revision THEN", " THEN"],
  ["issue lets operator staff sign off", "the page refuses a sign-off by operator staff", "OFFERS_RECORDER", decisions,
    "if (request.decision === \"D3\" && !rule.admin)", "if (false)"],
  ["issue takes operator staff at self scope", "operator staff at self scope is no operator member", "OFFERS_RECORDER", decisions,
    "OR (g.role = 'staff' AND g.scope = 'subtree')), false) AS member", "OR g.role = 'staff'), false) AS member"],
  ["issue takes another organization", "a verified admin of an organization other than root", "OFFERS_RECORDER", decisions,
    "WHERE p.id = $1 AND $2 = 'root'", "WHERE p.id = $1"],
  ["issue signs an older claim policy", "a sign-off of an older claim policy", "OFFERS_RECORDER", decisions,
    "return refuse(\"claimChanged\");", "void 0;"],
  ["reader ignores the claim policy", "a D2 recorded after the sign-off voids it", "OFFERS_RECORDER", decisions,
    " || signoff.claim_revision !== claim.revision", ""],
];
/**
 * An interrupted run (SIGINT or SIGTERM) must not leave a built module mutated or a database behind (the pattern GPT asked
 * of comms-webhooks-acceptance-mutations.mjs and promote-restart-mutations.mjs).
 * - The handler runs only between turns of the event loop. A mutant is armed and written in one turn: its restore is
 *   registered before the bytes change and the write is synchronous, so the handler sees either the original module or
 *   the mutant with its restore armed, never a write still in flight.
 * - The handler first sets `stopping` and puts the mutated module back (synchronously). Every step checks `stopping`
 *   before it starts anything new (a mutant, a suite child, a CREATE DATABASE, a control's child), including right after
 *   each await that precedes one, so nothing starts after the signal.
 * - It then waits for the work already under way (every run, mutant and control is tracked): each stops at its next check
 *   and sweeps in its finally. A cleanup that fails is recorded, never swallowed.
 * - Acknowledging the signal is not a clean stop. Before it reports clean, the handler verifies the cleanup: no cleanup
 *   failed, the armed module holds its original bytes again, and the server has no database left under any of this
 *   process's run tokens and no control template it made. Then it exits 130 (SIGINT) or 143 (SIGTERM); otherwise it
 *   prints what failed and exits 1.
 * - A suite child still running is ended the way its timeout ends it: brought to a point where every database its run
 *   made is recorded (quiesceGroup), then killed. An owned copy is ended the same way by its owner's stop hook.
 * A copy of this harness that the outer controls start is owned whole (see `ownedHarness`): its process group, the built
 * modules' original bytes and its run scope.
 * LOFF_MUT_SCOPE (set only by `ownedHarness`) is `s` and eight hex digits: every run token of that copy is the scope and
 * three more hex digits. A process with no scope uses `r` and ten hex digits, so no scope is ever a prefix of one of its
 * tokens. A control template is named after the run that made it (`loff_inflight_template_<token>`), so an owner
 * sweeps only the templates under its own run or scope, never one another worker made.
 * LOFF_MUT_INTERRUPT (set only by the controls below, for a copy) makes the copy send itself SIGTERM at one point:
 * `write` (just before the first mutant is written), `create` (just before the in-flight control's CREATE DATABASE) or
 * `child` (just before a suite child starts), `expected` (right after a control's expected, asserted rejection); `none` runs the first mutant with no signal (the timeout control).
 * LOFF_MUT_FAIL_WATCH (the watch-failure control only) makes the record-window watch fail at once, so the control can show
 * that its failure fails the run on a normal completion too.
 * LOFF_MUT_FAIL_SWEEP (the cleanup-failure control only) makes a run's sweep fail, so the control can show that such a
 * stop is reported as failed.
 */
const INTERRUPT = process.env.LOFF_MUT_INTERRUPT;
const SCOPE = process.env.LOFF_MUT_SCOPE;
if (SCOPE !== undefined && !/^s[0-9a-f]{8}$/.test(SCOPE)) throw new Error("LOFF_MUT_SCOPE is not a harness scope");
// The harness drops databases, so it runs only against a disposable test target: the loopback binding attested in
// TEST_DISPOSABLE_DATABASE_URL, or the hosted Platform CI scratch service (the fixture reset's own rule).
{
  const { assertDisposableFixturePool } = await import(built("packages/db/test/helpers/pay-aware-fixture-reset.js"));
  try { assertDisposableFixturePool({ options: { connectionString: process.env.DATABASE_URL } }); } catch (error) {
    throw new Error(`these mutations drop databases, so they need a disposable test target: ${error.message}`);
  }
}
/**
 * Positive ownership (helpers/run-database-ledger): a sweep drops only the databases a run's own ledger records. Before
 * each CREATE the run appends `INTENT <name>` to its ledger file, and right after the CREATE commits `CREATED <name>`
 * (the suite through LEGACY_OFFERS_LEDGER, set only by this harness; the in-flight control's child and its template likewise). A
 * sweep drops exactly the recorded, well-formed names of its run, quoted as identifiers. A name with no record (even one
 * under the run's own prefix), a malformed line, and an intent whose CREATE may have committed without its record are
 * left untouched and reported. The ledger directory is made by the outermost harness and handed to every copy
 * (LOFF_MUT_LEDGER_DIR), so an owner reads the ledgers of a killed copy's runs too: a scope's runs are the ledgers of
 * its tokens there.
 */
if (process.env.LOFF_MUT_LEDGER_DIR !== undefined && (!process.env.LOFF_MUT_LEDGER_DIR.startsWith("/") || !existsSync(process.env.LOFF_MUT_LEDGER_DIR))) throw new Error("LOFF_MUT_LEDGER_DIR is not a ledger directory");
const LEDGER_DIR = process.env.LOFF_MUT_LEDGER_DIR ?? mkdtempSync(`${tmpdir()}/loff-ledger-`);
if (process.env.LOFF_MUT_LEDGER_DIR === undefined) {
  process.env.LOFF_MUT_LEDGER_DIR = LEDGER_DIR;
  // Removed only after a clean end (0, or 130/143 from a clean stop). On any other exit a cleanup may have failed, so the
  // ledgers stay as the record of what the runs made, and their directory is named for whoever follows up.
  process.on("exit", (code) => {
    if ([0, 130, 143].includes(code)) rmSync(LEDGER_DIR, { recursive: true, force: true });
    else process.stderr.write(`LEDGERS KEPT ${LEDGER_DIR}\n`);
  });
}
const ledgerOf = (token) => `${LEDGER_DIR}/${token}.ledger`;
/**
 * A run's ledger, checked against the run's exact naming: a suite database (`loff_<token>_[<label>_]<pid>_<12 hex>`),
 * the in-flight control child's (`loff_<token>_<pid>_inflight`) and the control template (`loff_inflight_template_<token>`).
 */
const readLedger = (token) => readRunLedger(ledgerOf(token), new RegExp(`^(?:loff_${token}_(?:[a-z0-9]{1,12}_)?[0-9]{1,10}_(?:[0-9a-f]{12}|inflight)|loff_inflight_template_${token})$`));
/** The run tokens under a scope (`s` and eight hex digits) that have a ledger in this harness's ledger directory. */
const ledgerTokens = (scope) => readdirSync(LEDGER_DIR).map((file) => new RegExp(`^(${scope}[0-9a-f]{3})\\.ledger$`).exec(file)?.[1]).filter(Boolean).sort();
/** The names among `names` that a ledger of a run under `scope` records as created: positive evidence, never a prefix. */
const recordedUnder = (scope, names) => ledgerTokens(scope).flatMap((token) => readLedger(token).created).filter((name) => names.includes(name));
/**
 * Every database connection of the harness itself (checks, sweeps, controls) is bounded: pg has no connection or query
 * timeout by default, so a stalled server makes a check or a cleanup report failure instead of waiting for ever.
 */
const boundedClient = (connectionString = process.env.DATABASE_URL, extra = {}) => {
  // pg lets timeout parameters in the URL override the options below, so the URL loses any it carries.
  const url = new URL(connectionString);
  for (const key of ["query_timeout", "connect_timeout", "connectionTimeoutMillis"]) url.searchParams.delete(key);
  const client = new pg.Client({ connectionString: url.toString(), connectionTimeoutMillis: 10_000, query_timeout: 30_000, ...extra });
  client.on("error", () => undefined);
  return client;
};
/**
 * Closes a harness connection within 5 s. The connect and query deadlines do not cover `end()`, so a server that stalls
 * at teardown would hang a sweep, a check or the stop handler. If the close does not finish in time, the socket is
 * destroyed and a named teardown error is thrown.
 */
async function closeClient(client, label = "a harness connection") {
  let timer;
  const closed = await Promise.race([
    client.end().then(() => true, () => true),
    new Promise((resolve) => { timer = setTimeout(() => resolve(false), 5_000); }),
  ]);
  clearTimeout(timer);
  if (!closed) {
    try { client.connection?.stream?.destroy(); } catch { /* already gone */ }
    throw new Error(`teardown: ${label} did not close within 5 s; its socket was destroyed`);
  }
}
const pending = { stopping: false, restore: undefined, armed: undefined, active: new Set(), failures: [], runNames: new Set(), templates: new Set(), groups: new Map(), releases: new Set(), children: new Map(), sleepers: new Set(), quiesceControl: undefined };
/** The bound of one quiesce before a deliberate kill. */
const QUIESCE_MS = 45_000;
/**
 * quiesceGroup for the processes `pids()` returns (each signalled as one process: a suite child shares this harness's
 * group, and a copy's lineage spans several groups) and the runs `tokens()` names. It owns its probe client and settles
 * by its deadline, sending nothing after it. The late-probe control sets `pending.quiesceControl` (a short deadline, a
 * slow probe, and a record of every signal sent).
 */
function quiesceRuns(pids, tokens) {
  const control = pending.quiesceControl;
  return quiesceGroup(pids, async () => { const client = boundedClient(process.env.DATABASE_URL, { application_name: "loff_quiesce" }); await client.connect(); return client; }, {
    processes: true,
    deadlineMs: control?.deadlineMs ?? QUIESCE_MS,
    probeDelayMs: control?.probeDelayMs,
    onSignal: control ? (signal) => control.signals.push({ signal, at: Date.now() }) : undefined,
    prefixes: () => tokens().map((t) => `loff_${t}_`),
    ledgers: () => tokens().map((t) => readLedger(t)),
  });
}
class Stopped extends Error {}
/** One or more cleanup steps that failed, each named. */
class CleanupError extends Error { constructor(failures) { super(`cleanup failed: ${failures.join("; ")}`); this.failures = failures; } }
const checkpoint = () => { if (pending.stopping) throw new Stopped("the harness is stopping (interrupted)"); };
const interruptAt = (point) => { if (INTERRUPT === point) process.kill(process.pid, "SIGTERM"); };
/** Failures of tracked work, by error, for the handler's verdict; a control's own expected rejection is taken out. */
const trackedFailures = new Map();
/** Tracks work so the handler can wait for it; any failure but the stop itself is recorded for the handler's verdict. */
const track = (promise) => {
  pending.active.add(promise);
  promise.then(() => pending.active.delete(promise), (error) => {
    // An error passes up through every tracked caller (a run inside a mutant); it is recorded once.
    if (!(error instanceof Stopped) && !trackedFailures.has(error)) trackedFailures.set(error, error instanceof CleanupError ? error.failures : [`${error?.message ?? error}`]);
    pending.active.delete(promise);
  });
  return promise;
};
/**
 * A control's rejection that it expected and asserted: taken out of the handler's verdict, so a later signal still
 * exits 130/143 when the cleanup is clean. Returns the error, for the control's own checks.
 */
const expectedRejection = (error) => { trackedFailures.delete(error); return error; };
const allFailures = () => [...pending.failures, ...[...trackedFailures.values()].flat()];
async function stop(signal) {
  if (pending.stopping) return;
  pending.stopping = true;
  process.stdout.write(`SIGNAL ${signal} acknowledged: stopping\n`);
  const armed = pending.armed;
  try { pending.restore?.(); } catch (error) { pending.failures.push(`restore of ${armed?.file.pathname}: ${error.message}`); }
  // An owned copy is ended by its owner's stop hook (a release): the owner first brings everything under the copy's
  // scope to a point where every database its runs made is recorded (quiesceGroup), then kills it, and its cleanup
  // (tracked work) restores and sweeps. Nothing is killed here directly, so no kill skips that step.
  for (const release of pending.releases) release();
  // This harness's own suite children are ended the same way, quiesced first.
  for (const kill of pending.children.values()) void kill();
  // The quiesce self-checks' sleepers, if one is running.
  for (const sleeper of pending.sleepers) { try { process.kill(-sleeper, "SIGKILL"); } catch { /* already gone */ } }
  while (pending.active.size) await Promise.allSettled([...pending.active]);
  // Verify, not assume: the module holds its original bytes, and nothing of this process's runs is left on the server.
  try {
    if (armed && readFileSync(armed.file, "utf8") !== armed.original) pending.failures.push(`${armed.file.pathname} is still mutated`);
    const names = await harnessDatabases();
    const left = names.filter((name) => [...pending.runNames].some((run) => name.startsWith(`loff_${run}`)) || pending.templates.has(name));
    if (left.length) pending.failures.push(`databases left: ${left.join(", ")}`);
  } catch (error) { pending.failures.push(`cleanup check: ${error.message}`); }
  const failures = allFailures();
  if (failures.length) {
    process.stdout.write(`CLEANUP FAILED after ${signal}: ${failures.join("; ")}\n`);
    process.exit(1);
  }
  process.stdout.write(`CLEANUP verified after ${signal}: built modules restored, run databases dropped\n`);
  process.exit(signal === "SIGINT" ? 130 : 143);
}
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { void stop(signal); });

/**
 * One child run of the suite. The suite file runs as the child itself, not under `--test`: a `--test` runner runs it in a
 * grandchild, which outlives a runner killed by the timeout and could still make a database after the drop below. Its
 * tests run one at a time, in order. Each child gets a run token of its own (`LEGACY_OFFERS_RUN`, `r` and 10 random hex digits):
 * the suite names its database `loff_<token>_<pid>_<random>`, and every connection the child opens carries
 * the application name `loff_<token>` (PGAPPNAME). The suite drops its database in its after hook, which a child killed
 * by the timeout never runs; so whatever is left under this child's token afterwards is its own and is dropped here.
 * Nothing under any other token or name is touched, even from a run on another host whose child had the same pid.
 */
const newRun = () => SCOPE ? `${SCOPE}${randomBytes(2).toString("hex").slice(0, 3)}` : `r${randomBytes(5).toString("hex")}`;
/**
 * The child's environment for a run. The application name goes into the child's DATABASE_URL itself (an
 * application_name already in the URL would win over PGAPPNAME), with every other parameter kept; PGAPPNAME is set too.
 */
function runEnv(token, env = {}) {
  const url = new URL(process.env.DATABASE_URL);
  url.searchParams.set("application_name", `loff_${token}`);
  return { ...process.env, ...env, DATABASE_URL: url.toString(), LEGACY_OFFERS_RUN: token, LEGACY_OFFERS_LEDGER: ledgerOf(token), PGAPPNAME: `loff_${token}` };
}
function run(pattern, options) { return track(runOnce(pattern, options)); }
/**
 * One suite child, in this process's own group (so an owner that kills this harness's group kills it too), with the
 * result shape of spawnSync plus `held` (the record-window control) and `quiesceError`. Its one deliberate kill (the
 * timeout, the record-window control, or a stop of this harness) first brings it to a point where every database its
 * run made is recorded (quiesceGroup, signalling the child alone), then SIGKILLs it.
 * The child is retired at `exit`, not at `close`: Node reaps it there, and `close` can come much later while a process
 * that inherited its stdio holds the pipes open. From `exit` on its pid may be reused, so the timer is cleared, a stop no
 * longer reaches it, an in-flight quiesce reads no pid to signal, and no final SIGKILL is sent. `close` only collects
 * the output; a close that does not come within CLOSE_AFTER_EXIT_MS of the exit is named (`unclosed`) and fails the run.
 * `onExit` is for the exit-before-close control only.
 */
const CLOSE_AFTER_EXIT_MS = 30_000;
function suiteChild(token, args, env, timeoutMs, killInWindow, onExit) {
  return new Promise((resolve) => {
    const held = [];
    const child = spawn(pending.spawnPath ?? process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", spawnError, timedOut = false, exited = false, terminal = false, exitStatus, exitSignal, settled = false, killing, quiesceError, closeBound;
    // Only a child that has not exited is ever signalled (an unreaped pid cannot be reused).
    const live = () => !exited && child.pid !== undefined;
    const kill = () => killing ??= (async () => {
      try { await quiesceRuns(() => (live() ? [child.pid] : []), () => [token]); }
      catch (error) { quiesceError = error; }
      finally {
        if (pending.quiesceControl) pending.quiesceControl.killedAt ??= Date.now();
        if (live()) { pending.quiesceControl?.kills?.push({ pid: child.pid, at: Date.now() }); try { process.kill(child.pid, "SIGKILL"); } catch { /* already gone */ } }
      }
    })();
    if (child.pid !== undefined) pending.children.set(child.pid, kill);
    child.stdout.setEncoding("utf8").on("data", (d) => { stdout += d; });
    child.stderr.setEncoding("utf8").on("data", (d) => { stderr += d; });
    const timer = setTimeout(() => { timedOut = true; void kill(); }, timeoutMs);
    // The record-window control: kill once a database exists for an intent with no CREATED record yet. The watch is
    // awaited before the run settles, and a failure of it (its query, or its client's bounded close) is part of the
    // result, so runOnce fails the run with it whether or not anything stops the harness.
    let watchFailure;
    const watching = !killInWindow ? undefined : (async () => {
      const client = boundedClient();
      await client.connect();
      try {
        while (!killing && !exited && !terminal) {
          if (process.env.LOFF_MUT_FAIL_WATCH) throw new Error("control: the record-window watch fails");
          const intents = readLedger(token).uncommitted;
          if (intents.length) held.push(...(await client.query("SELECT datname FROM pg_database WHERE datname = ANY($1::text[])", [intents])).rows.map((r) => r.datname));
          // The query took a turn of its own: the child may have exited, been found terminal, or a kill started meanwhile.
          if (killing || exited || terminal) break;
          if (held.length) { timedOut = true; void kill(); break; }
          await sleep(10);
        }
      } finally { await closeClient(client, "the record-window watch"); }
    })().catch((error) => { watchFailure = `the record-window watch of run ${token}: ${error.message}`; });
    // A child that never started (no pid) is terminal at once: the timer is cleared, and the watch stops at its next turn,
    // so the run settles with the spawn error instead of waiting on a watch that has no exit to see.
    child.on("error", (error) => { spawnError = error; if (child.pid === undefined) { terminal = true; clearTimeout(timer); } });
    // A kill under way is waited for, so its quiesce error (if any) is part of the result.
    const finish = (unclosed) => {
      if (settled) return;
      settled = true;
      clearTimeout(closeBound);
      void Promise.all([killing, watching]).then(() => resolve({ status: exitStatus ?? null, signal: exitSignal ?? null, stdout, stderr, held, quiesceError, unclosed, watchFailure,
        error: spawnError ?? (timedOut ? Object.assign(new Error(`spawn ${process.execPath} ETIMEDOUT`), { code: "ETIMEDOUT" }) : undefined) }));
    };
    child.on("exit", (status, signal) => {
      exited = true;
      exitStatus = status; exitSignal = signal;
      clearTimeout(timer);
      pending.children.delete(child.pid);
      onExit?.(Date.now());
      closeBound = setTimeout(() => finish(true), CLOSE_AFTER_EXIT_MS);
    });
    // A failed spawn has no exit; its close still settles the run, and makes the child terminal for the watch.
    child.on("close", (status, signal) => { if (!exited) { terminal = true; exitStatus = status; exitSignal = signal; clearTimeout(timer); } finish(false); });
  });
}
async function runOnce(pattern, { killInWindow = false } = {}) {
  checkpoint();
  const token = newRun();
  pending.runNames.add(token);
  let result;
  try {
    interruptAt("child");
    if (INTERRUPT) process.stdout.write(`CHILD ${token} starts\n`);
    result = await suiteChild(token, ["--test-reporter=tap", ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite], runEnv(token), 180_000, killInWindow);
    checkpoint();
    return result;
  } finally {
    // The sweep always runs; its failure is named and raised (and recorded by track), never swallowed. A quiesce that
    // failed before the child's kill fails the run too, after the sweep.
    const failures = [];
    try {
      await dropRunDatabases(token);
      // The control's failure comes after the sweep's own awaits, as a real failure would, so a pending signal has had its turn.
      if (process.env.LOFF_MUT_FAIL_SWEEP) throw new Error("control: the sweep fails");
    } catch (error) { failures.push(`sweep of run ${token}: ${error.message}`); }
    if (result?.quiesceError) failures.push(`quiesce of the suite child of run ${token} before its kill: ${result.quiesceError.message}`);
    if (result?.watchFailure) failures.push(result.watchFailure);
    if (result?.unclosed) failures.push(`the suite child of run ${token} exited, but its output did not close within ${CLOSE_AFTER_EXIT_MS / 1000} s (a process holds its pipes)`);
    // The child's own result goes with the error, so a control can tell a cleanup failure from a failed child.
    if (failures.length) throw Object.assign(new CleanupError(failures), { result });
  }
}
/**
 * Ends the backends of a run token (`r` and ten hex digits, or a scoped `s` and eleven), or of every run of a harness scope
 * (`s` and eight) that has a ledger, and drops exactly the suite databases and control templates their ledgers record as
 * created, and nothing else.
 */
async function dropRunDatabases(token) {
  const isScope = /^s[0-9a-f]{8}$/.test(token);
  if (!isScope && !/^(?:r[0-9a-f]{10}|s[0-9a-f]{11})$/.test(token)) throw new Error(`not a harness run token or scope: ${token}`);
  // The suite's M-4 output directory is named after its run token (`loff-<token>-`): a child killed by SIGKILL
  // never reaches its own after hook, so its directory is removed here with its databases, and nothing else is.
  // A run token's own directories only (`loff-<token>-…`, so r0123456789 never matches r0123456789x's); a scope's sweep
  // takes every run under it (`loff-<scope>…`).
  const dirPrefix = isScope ? `loff-${token}` : `loff-${token}-`;
  for (const name of readdirSync(tmpdir())) if (name.startsWith(dirPrefix)) rmSync(`${tmpdir()}/${name}`, { recursive: true, force: true });
  // Positive ownership: a run's sweep acts only on its own ledger (see readLedger); a scope's are the ledgers of its
  // tokens. Nothing found by a name pattern is ever dropped.
  const tokens = isScope ? ledgerTokens(token) : [token];
  const client = boundedClient(process.env.DATABASE_URL, { application_name: "loff_sweep" });
  await client.connect();
  const problems = [];
  try {
    for (const run of tokens) {
      // The child is dead, so no new connection of its can start, but its backends may live on: one may be running a
      // CREATE DATABASE, or hold one the client sent just before it was killed, and either would commit after the drops
      // below. So first end every backend that carries exactly this run's application name, idle or not, and wait until
      // none is left. If one will not end, fail. (An intent's CREATE on any other connection is ended by its exact
      // statement in dropRecordedDatabases.)
      let left = 1;
      for (let i = 0; i < 200 && left > 0; i++) {
        ({ rowCount: left } = await client.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1 AND pid <> pg_backend_pid()", [`loff_${run}`]));
        if (left > 0) await new Promise((resolve) => setTimeout(resolve, 25));
      }
      if (left > 0) throw new Error(`a backend of run ${run} did not end`);
      const ledger = readLedger(run);
      try { await dropRecordedDatabases(client, ledger, `loff_${run}_`); } catch (error) { problems.push(`run ${run}: ${error.message}`); }
      // The drops are checked, not assumed: no database the ledger records as created is left.
      const { rows: remaining } = await client.query("SELECT datname FROM pg_database WHERE datname = ANY($1) ORDER BY 1", [ledger.created]);
      if (remaining.length) problems.push(`recorded databases left under run ${run}: ${remaining.map((r) => r.datname).join(", ")}`);
    }
  } finally { await closeClient(client, "the sweep connection"); }
  if (problems.length) throw new Error(problems.join("; "));
}

/**
 * The #934 classifier, with the expected message pinned. A mutant counts as killed only when the child ran and exited
 * normally with status 1, exactly one test failed, that failure is the named test's own assertion (its TAP record says
 * `failureType: 'testCodeFailure'`, `code: 'ERR_ASSERTION'`, `name: 'AssertionError'`), and its error line is the
 * assertion this mutant targets. A setup or hook failure, a timeout, a signal, a spawn error, another test's failure or
 * another assertion is not a kill.
 */
function verdict(result, pattern, expected) {
  if (result.error) return `spawn error: ${result.error.message}`;
  if (result.signal !== null) return `killed by signal ${result.signal}`;
  if (result.status !== 1) return `exit status ${result.status}, not 1`;
  const lines = result.stdout.split("\n");
  const failed = lines.filter((line) => /^not ok \d+ - /.test(line));
  if (failed.length !== 1) return `${failed.length} failed tests, not exactly one`;
  if (!new RegExp(`^not ok \\d+ - ${pattern} `).test(failed[0])) return `the failure is not ${pattern}: ${failed[0]}`;
  if (!/^# fail 1$/m.test(result.stdout)) return "the run does not report exactly one failure";
  const start = lines.indexOf(failed[0]);
  const end = lines.indexOf("  ...", start);
  if (end < 0) return "no diagnostic block for the failure";
  const block = lines.slice(start + 1, end).join("\n");
  if (!/^  failureType: 'testCodeFailure'$/m.test(block)) return `failure type is not testCodeFailure:\n${block}`;
  if (!/^  code: 'ERR_ASSERTION'$/m.test(block) || !/^  name: 'AssertionError'$/m.test(block)) return `the failure is not an assertion:\n${block}`;
  // The error value is one quoted line, or a YAML block scalar (`error: |-`) whose lines are indented further.
  const at = lines.findIndex((line, index) => index > start && index < end && line.startsWith("  error: "));
  if (at < 0) return "no error line for the failure";
  const head = lines[at].slice("  error: ".length);
  let error = head;
  if (/^[|>]-?$/.test(head)) {
    const body = [];
    for (let index = at + 1; index < end && lines[index].startsWith("    "); index++) body.push(lines[index].trim());
    error = body.join(" ");
  }
  if (!error.includes(expected)) return `the failing assertion is not "${expected}": ${error}`;
  return "killed";
}
function mutate(file, from, to, work) { return track(mutateOnce(file, from, to, work)); }
async function mutateOnce(file, from, to, work) {
  checkpoint();
  const original = readFileSync(file, "utf8");
  assert.equal(original.split(from).length - 1, 1, `mutation binds exactly once: ${from}`);
  const changed = original.replace(from, () => to);
  // Armed and written in one turn (see the handler): the restore first, then the synchronous write.
  pending.armed = { file, original };
  pending.restore = () => writeFileSync(file, original);
  try {
    interruptAt("write");
    writeFileSync(file, changed);
    // Give a signal that came during the write its turn before any work starts; the check then refuses to start it.
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    checkpoint();
    return await work();
  } finally { writeFileSync(file, original); pending.restore = undefined; pending.armed = undefined; }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/**
 * Kills the child if it still runs and waits at most 5 s for its exit. Returns only once the exit is confirmed; otherwise
 * it throws, and nothing that relies on the child being gone may run after it.
 */
async function reap(child, exited) {
  if (child.pid === undefined) return; // the spawn failed, so no process ever ran
  // A refused kill (for example EPERM) emits 'error', not 'exit'; only an 'exit' confirms the child is gone.
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  const gone = await Promise.race([exited.then(() => true), sleep(5_000).then(() => false)]);
  if (!gone) throw new Error(`control: child ${child.pid} did not exit within 5 s`);
}
/**
 * Ends every backend that carries exactly this run's application name (`loff_<token>`) and confirms that none is left,
 * within 5 s; otherwise it throws, naming the run. The in-flight control calls it while its template hold is still open:
 * the child's CREATE ... TEMPLATE is held back by that session, so it is ended before it could commit. (The ledger
 * helper's exact-statement pass does not match a CREATE with a TEMPLATE clause.)
 */
async function endRunBackends(client, token) {
  for (let i = 0; i < 200; i++) {
    await client.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1 AND pid <> pg_backend_pid()", [`loff_${token}`]);
    const { rowCount } = await client.query("SELECT 1 FROM pg_stat_activity WHERE application_name = $1 AND pid <> pg_backend_pid()", [`loff_${token}`]);
    if (rowCount === 0) return;
    await sleep(25);
  }
  throw new Error(`control: the backends of run ${token} did not end within 5 s, so the template hold is not released by the control`);
}
/**
 * Harness check of the sweep on a disposable fixture: a child is killed while its CREATE DATABASE is still in flight on
 * the server, and the sweep must leave nothing of the child's run. The CREATE is held in flight by a session on its
 * template (PostgreSQL waits up to 5 s for a template's other sessions to leave). Once the child's exit is confirmed, the
 * hold is released, so the CREATE would commit unless the sweep ends it. The template is named after the run
 * (`loff_inflight_template_<token>`); the run's sweep drops it after it has ended the run's backends.
 *
 * Every exit path, including a failed setup or observation, reaps the child first (bounded, confirmed). Only after a
 * confirmed exit is the hold released and the run swept; the template is then dropped. If the exit is not confirmed,
 * the control fails with that error and does not release, sweep or claim a clean teardown. `seen` gets the run's token,
 * the child's pid, the template's name, and `observed` once the real CREATE was seen in flight. With
 * `failAfterObserve`, the control fails on purpose right after that observation: that is the failure-path check below.
 */
function inFlightControl(options = {}, seen = {}) { return track(inFlightControlOnce(options, seen)); }
async function inFlightControlOnce({ failAfterObserve = false } = {}, seen = {}) {
  checkpoint();
  const url = process.env.DATABASE_URL;
  const token = seen.token = newRun();
  // Named after this run, so only this run's owner (or the run itself) ever sweeps it.
  const template = seen.template = `loff_inflight_template_${token}`;
  pending.runNames.add(token);
  const admin = boundedClient(url);
  await admin.connect();
  let holder, child, exited;
  try {
    try {
      checkpoint();
      interruptAt("create");
      pending.templates.add(template);
      // The template is recorded in the run's ledger like any database of the run: its intent before the CREATE and its
      // commit right after, so the run's sweep drops it by its exact name.
      appendFileSync(ledgerOf(token), `INTENT ${template}\n`);
      await admin.query(`CREATE DATABASE "${template}"`);
      appendFileSync(ledgerOf(token), `CREATED ${template}\n`);
      checkpoint();
      const target = new URL(url);
      target.pathname = `/${template}`;
      holder = boundedClient(target.toString());
      await holder.connect();
      checkpoint();
      // The child opens one connection that stays idle and one whose CREATE DATABASE the template hold keeps waiting.
      // It gives up on its own after 60 s, so even a child nothing kills does not run on.
      const script = 'const pg = require("pg"); const idle = new pg.Client({ connectionString: process.env.DATABASE_URL }); idle.on("error", () => {}); idle.connect().catch(() => {}); '
        + 'const c = new pg.Client({ connectionString: process.env.DATABASE_URL }); c.on("error", () => {}); '
        + 'require("fs").appendFileSync(process.env.LEGACY_OFFERS_LEDGER, `INTENT loff_${process.env.LEGACY_OFFERS_RUN}_${process.pid}_inflight\\n`); '
        + 'c.connect().then(() => c.query(`CREATE DATABASE "loff_${process.env.LEGACY_OFFERS_RUN}_${process.pid}_inflight" TEMPLATE "${process.env.TEMPLATE}"`)).catch(() => {}); setTimeout(() => process.exit(0), 60_000);';
      child = spawn(process.execPath, ["-e", script], { env: runEnv(token, { TEMPLATE: template }), stdio: "ignore" });
      // Only 'exit' confirms the child is gone; an 'error' (a failed spawn or a refused kill) is recorded, never taken as an exit.
      exited = new Promise((resolve) => { child.once("exit", resolve); });
      child.on("error", (error) => { seen.childError = error; });
      seen.pid = child.pid;
      const name = `loff_${token}_${child.pid}_inflight`;
      let waiting = 0;
      for (let i = 0; i < 200 && waiting === 0; i++) {
        await sleep(10);
        ({ rowCount: waiting } = await admin.query("SELECT 1 FROM pg_stat_activity WHERE state = 'active' AND query LIKE $1", [`CREATE DATABASE "${name}"%`]));
      }
      assert.equal(waiting, 1, "control: the child's CREATE DATABASE is in flight");
      let open = 0;
      for (let i = 0; i < 200 && open < 2; i++) {
        ({ rowCount: open } = await admin.query("SELECT 1 FROM pg_stat_activity WHERE application_name = $1", [`loff_${token}`]));
        if (open < 2) await sleep(10);
      }
      assert.equal(open, 2, "control: the child's idle connection and its CREATE are both open");
      seen.observed = true;
      // The in-flight interruption control: a stop while the child's CREATE is held. The handler's turn comes in the pause,
      // and the check then takes the cleanup path below with the hold still open.
      if (INTERRUPT === "inflight") { process.stdout.write("INFLIGHT held\n"); interruptAt("inflight"); await sleep(200); checkpoint(); }
      if (failAfterObserve) throw new Error("control: injected failure after the CREATE was seen in flight");
      await reap(child, exited);
      // The run's backends are ended, and confirmed gone, while the hold still keeps the CREATE back; only then is it released.
      await endRunBackends(admin, token);
      await closeClient(holder, "the template hold"); holder = undefined; // nothing holds the CREATE back any more
      await dropRunDatabases(token);
      await sleep(500);
      const { rowCount: left } = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
      assert.equal(left, 0, "control: no database is left under the killed child's run");
      const { rowCount: running } = await admin.query("SELECT 1 FROM pg_stat_activity WHERE query LIKE $1 AND pid <> pg_backend_pid()", [`CREATE DATABASE "${name}"%`]);
      assert.equal(running, 0, "control: no CREATE DATABASE for the killed child is still running");
    } finally {
      // Cleanup on every path. reap throws if the child's exit is not confirmed; then nothing below runs except
      // closing the admin connection, and the control fails with that error.
      if (child) await reap(child, exited);
      // As on the normal path: the run's backends are ended and confirmed gone while the hold is still open. If that does
      // not finish within its bound, the hold is still closed and the run swept, and the control then fails with that error.
      let endError;
      try { await endRunBackends(admin, token); } catch (error) { endError = error; }
      try { if (holder) await closeClient(holder, "the template hold"); } finally {
        try { await dropRunDatabases(token); } finally {
          await admin.query(`DROP DATABASE IF EXISTS "${template}" WITH (FORCE)`);
          if (endError) throw endError;
        }
      }
    }
  } finally { await closeClient(admin, "the control's admin connection"); }
}
/** Nothing of a control run is left: its child is gone, and no database, template, connection or CREATE under its token remains. */
async function assertNothingLeft(seen, label) {
  assert.ok(Number.isInteger(seen.pid) && seen.pid > 0, `${label}: the child started`);
  assert.throws(() => process.kill(seen.pid, 0), { code: "ESRCH" }, `${label}: the child is gone`);
  const client = boundedClient();
  await client.connect();
  try {
    const { rows } = await client.query("SELECT datname FROM pg_database WHERE datname LIKE $1 OR datname = $2",
      [`loff\\_${seen.token}\\_%`, seen.template]);
    assert.deepEqual(rows, [], `${label}: no database or template is left`);
    const { rowCount } = await client.query("SELECT 1 FROM pg_stat_activity WHERE (application_name = $1 OR query LIKE $2) AND pid <> pg_backend_pid()",
      [`loff_${seen.token}`, `CREATE DATABASE "loff\\_${seen.token}\\_%`]);
    assert.equal(rowCount, 0, `${label}: no connection or CREATE DATABASE of the run is left`);
  } finally { await closeClient(client); }
}
const sha = (url) => createHash("sha256").update(readFileSync(url)).digest("hex");
/** Databases on the server that any copy of this harness could have made: suite databases and control templates. */
async function harnessDatabases() {
  const client = boundedClient();
  await client.connect();
  try {
    return (await client.query("SELECT datname FROM pg_database WHERE datname LIKE 'loff\\_%' OR datname LIKE 'loff\\_inflight\\_template\\_%' ORDER BY 1")).rows.map((r) => r.datname);
  } finally { await closeClient(client); }
}
const harnessFiles = [storeImport, mapper, offers, grant, decisions, review, recorder, successor, signoffLock, suiteUrl];
/**
 * Processes (not zombies, not this one) whose LOFF_MUT_LINEAGE names `scope`, each with its own scope if it is a
 * copy, and `unknown`: whatever could not be checked. Discovery fails closed. A missing or unreadable /proc, or a process
 * of this user whose stat, status or environ cannot be read for any reason but its having ended (ENOENT, ESRCH), is
 * unknown, and an owner never reports a clean shutdown while anything is unknown. Two kinds of process cannot be a
 * descendant and are skipped: one that started before this process (its start time in stat is earlier: init, say),
 * and one of another user (a copy, and everything it starts, runs as this user). `root` is for the discovery controls.
 */
function lineageProcesses(scope, root = "/proc") {
  const found = [];
  const unknown = [];
  const ended = (error) => error?.code === "ENOENT" || error?.code === "ESRCH";
  let pids;
  try { pids = readdirSync(root).filter((name) => /^\d+$/.test(name) && Number(name) !== process.pid); } catch (error) {
    return { found, unknown: [`${root} cannot be listed (${error?.code ?? error?.message}): descendants cannot be found`] };
  }
  const uid = process.getuid?.();
  // Fields after the command name: state is field 3 and the start time (in clock ticks since boot) field 22.
  const fields = (stat) => stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  let since;
  try { since = BigInt(fields(readFileSync(`${root}/self/stat`, "utf8"))[19]); } catch (error) {
    return { found, unknown: [`${root}/self/stat cannot be read (${error?.code ?? error?.message}): descendants cannot be told apart`] };
  }
  for (const pid of pids) {
    try {
      const stat = fields(readFileSync(`${root}/${pid}/stat`, "utf8"));
      if (stat[0] === "Z" || BigInt(stat[19]) < since) continue;
      const status = readFileSync(`${root}/${pid}/status`, "utf8");
      const owner = Number(/^Uid:\s+(\d+)/m.exec(status)?.[1]);
      if (uid !== undefined && Number.isInteger(owner) && owner !== uid) continue;
      const env = readFileSync(`${root}/${pid}/environ`, "utf8").split("\0");
      const line = env.find((e) => e.startsWith("LOFF_MUT_LINEAGE="));
      if (!line || !line.slice("LOFF_MUT_LINEAGE=".length).split(" ").includes(scope)) continue;
      const own = env.find((e) => e.startsWith("LOFF_MUT_SCOPE="))?.slice("LOFF_MUT_SCOPE=".length);
      found.push({ pid: Number(pid), own, start: stat[19] });
    } catch (error) {
      if (!ended(error)) unknown.push(`process ${pid} cannot be checked (${error?.code ?? error?.message})`);
    }
  }
  return { found, unknown };
}
/**
 * SIGKILLs every process under `scope` by lineage until none is left and nothing is unknown (bounded). Returns the
 * scopes they carried; `gone` is false while anything is left or unknown.
 */
async function endLineage(scope, root = "/proc", signal = (pid) => process.kill(pid, "SIGKILL")) {
  const scopes = new Set();
  // Every descendant ever found stays here, with its identity (its start time in stat), until it is confirmed gone: no
  // longer found by lineage, and its stat is gone, a zombie's, or a different process's (the pid was reused). Before
  // each signal its identity is read again: a reused pid is never signalled, and an identity that cannot be read is
  // unknown, which blocks cleanup. One that drops out of a scan while it lives (its environ unreadable for a moment, say)
  // is still signalled every round and returned in `left`. The final state is taken after the last wait, by one more
  // scan, so `left` holds only processes still there at the end. `signal` is for the known-survivor control only.
  const tracked = new Map();
  let unknown = [];
  for (let round = 0; ; round++) {
    let found;
    ({ found, unknown } = lineageProcesses(scope, root));
    unknown = [...unknown];
    const seenNow = new Map(found.map((p) => [p.pid, p.start]));
    for (const { pid, own, start } of found) {
      tracked.set(pid, start);
      if (own && /^s[0-9a-f]{8}$/.test(own)) scopes.add(own);
    }
    const toSignal = [];
    for (const [pid, start] of [...tracked]) {
      const now = processIdentity(pid, root);
      if (now.gone || now.zombie || (now.start !== undefined && now.start !== start)) { tracked.delete(pid); continue; }
      if (now.error) { unknown.push(`process ${pid}: its identity cannot be checked (${now.error})`); continue; }
      if (seenNow.has(pid) || now.start === start) toSignal.push(pid);
    }
    if (!tracked.size && !unknown.length) return { gone: true, scopes: [...scopes], left: [], unknown: [] };
    if (round >= 200) break;
    for (const pid of toSignal) { try { signal(pid); } catch { /* gone meanwhile; confirmed on the next scan */ } }
    await sleep(25);
  }
  return { gone: false, scopes: [...scopes], left: [...tracked.keys()], leftIdentities: [...tracked], unknown };
}
/**
 * Signals a relayed process group only while its leader is the reported process and every live member of the group
 * carries the owned copy's token (its scope in LOFF_MUT_LINEAGE, which everything a copy starts inherits): `signalled`,
 * or `gone` (the leader, or every live member, has ended), `reused` (another process holds the id now), `foreign` (a live member does not carry
 * the token) or `unknown` (the identity or a member cannot be read, or the start was not reported), none of which is
 * signalled. `scope` is the owned copy's; `signal` is for the forged-ownership controls only.
 */
function signalOwnedGroup(pgid, start, root = "/proc", signal = (g) => process.kill(-g, "SIGKILL"), scope) {
  if (start === undefined || start === "?") return "unknown";
  const now = processIdentity(pgid, root);
  if (now.gone) return "gone";
  if (now.error) return "unknown";
  if (now.start !== start) return "reused";
  const members = groupMembers(pgid, scope, root);
  // No live member left (only zombies, say): nothing to signal, and the group's end is judged at the decision.
  if (members !== "ours") return members;
  try { signal(pgid); } catch { /* ended meanwhile */ }
  return "signalled";
}
/**
 * Whether every live member of process group `pgid` in `root` carries `scope` in its LOFF_MUT_LINEAGE: `ours`, `gone`
 * (no live member), `foreign` (one does not) or `unknown` (no scope given, or a listing, stat or environ that cannot be
 * read for any reason but its process having ended).
 */
function groupMembers(pgid, scope, root = "/proc") {
  if (!scope) return "unknown";
  let pids;
  try { pids = readdirSync(root).filter((name) => /^\d+$/.test(name)); } catch { return "unknown"; }
  const ended = (error) => error?.code === "ENOENT" || error?.code === "ESRCH";
  let members = 0;
  for (const pid of pids) {
    let stat;
    try { stat = readFileSync(`${root}/${pid}/stat`, "utf8"); } catch (error) { if (ended(error)) continue; return "unknown"; }
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (fields.length < 3 || !/^\d+$/.test(fields[2])) return "unknown";
    if (Number(fields[2]) !== pgid || fields[0] === "Z") continue;
    let env;
    try { env = readFileSync(`${root}/${pid}/environ`, "utf8"); } catch (error) { if (ended(error)) continue; return "unknown"; }
    const line = env.split("\0").find((e) => e.startsWith("LOFF_MUT_LINEAGE="));
    if (!line || !line.slice("LOFF_MUT_LINEAGE=".length).split(" ").includes(scope)) return "foreign";
    members++;
  }
  return members ? "ours" : "gone";
}
/**
 * Ends a copy's own (saved) process group. While the copy, its leader, is unreaped the group id is still its own and is
 * signalled as before. Once the leader has exited the id may be handed out again when the last member ends, so the
 * group is signalled only when every live member carries the copy's token (its scope in LOFF_MUT_LINEAGE); otherwise
 * nothing is sent (its members carry the lineage and are ended by it). Returns `signalled`, or what held it back:
 * `gone`, `foreign` or `unknown`. `root` and `signal` are for the owner-token control only.
 */
function endSavedGroup(group, leaderExited, scope, root = "/proc", signal = killGroup) {
  if (group === undefined) return "gone";
  if (leaderExited) {
    const members = groupMembers(group, scope, root);
    if (members !== "ours") return members;
  }
  signal(group);
  return "signalled";
}
/** A process's identity in `root`: its start time and whether it is a zombie, or `gone`, or the read `error`. */
function processIdentity(pid, root = "/proc") {
  try {
    const stat = readFileSync(`${root}/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return { start: fields[19], zombie: fields[0] === "Z" };
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ESRCH") return { gone: true };
    return { error: error?.code ?? error?.message };
  }
}
/**
 * A report line to this copy's owner (RESERVED, OWNED), written with fs.writeSync to fd 1, so it is in the pipe before
 * this call returns, before any spawn that follows it. process.stdout writes to a pipe can be asynchronous, and a line
 * still buffered here would be lost if this copy were killed. EAGAIN (a full non-blocking pipe) is retried.
 */
function report(line) {
  const bytes = Buffer.from(`${line}\n`);
  let off = 0;
  for (let tries = 0; off < bytes.length; ) {
    try { off += writeSync(1, bytes, off); } catch (error) {
      if (error?.code !== "EAGAIN" || ++tries > 10_000) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
    }
  }
}
/**
 * Whether the group still has a running process: `alive`, `gone`, or `unknown` when that cannot be told. A zombie
 * (state Z in /proc/<pid>/stat) has ended and only waits to be reaped (a container's init may never do so), so it does
 * not count; otherwise a dead group could skip the sweep for ever. Only a proven absence is `gone`: a process whose stat
 * cannot be read for any reason but its having ended (ENOENT, ESRCH) makes the answer `unknown`. Without a /proc
 * listing, a signal 0 to the group is the check, and only ESRCH proves the group gone (EPERM means it exists).
 */
function groupState(pgid) {
  let pids;
  try { pids = readdirSync("/proc").filter((name) => /^\d+$/.test(name)); } catch {
    try { process.kill(-pgid, 0); return "alive"; } catch (error) { return error?.code === "ESRCH" ? "gone" : "unknown"; }
  }
  let unreadable = false;
  for (const pid of pids) {
    let stat;
    try { stat = readFileSync(`/proc/${pid}/stat`, "utf8"); } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "ESRCH") unreadable = true; // ended meanwhile, or unreadable
      continue;
    }
    // Fields after the command name (which is in parentheses and may hold spaces): state, ppid, pgrp, ...
    const [state, , pgrp] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (Number(pgrp) === pgid && state !== "Z") return "alive";
  }
  return unreadable ? "unknown" : "gone";
}
/** True unless the group is proven gone: a group whose liveness is unknown is waited on and held, never dropped. */
function groupAlive(pgid) { return groupState(pgid) !== "gone"; }
function killGroup(pid) { try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ } }
/**
 * Runs a copy of this harness that this process owns whole:
 * - its process group: the copy is started detached, as the leader of a group of its own, and the suite child it starts
 *   (a child of its own process) stays in that group; at the timeout (or, with `killMidSuite`, as soon as the copy's suite child has a
 *   database of its own, or when this harness is stopping) everything under the copy's scope is first brought to a point
 *   where every database its runs made is recorded (quiesceGroup, by lineage), then the whole group gets SIGKILL, and
 *   afterwards it must be gone;
 * - the built modules' original bytes, read before it starts: any module that differs afterwards is put back and named;
 * - its run scope: every run token of the copy starts with a scope of its own, and afterwards everything under that
 *   scope is swept.
 * Every exit after the spawn, including a failed observation while waiting for the copy, ends the copy's group and
 * then restores the modules and sweeps the scope; an observation failure is raised after that cleanup (with any cleanup
 * failure named beside it). `seen.scope` gets the scope as soon as it is chosen. With `failObserve`, the wait fails on
 * purpose once the copy's suite child has started: that is the observation-failure control below. With `probeStalls`,
 * the probe never answers: only the deadline's kill (or the copy's close, or a stop) releases the watch; that is the
 * stalled-probe control. With `inventoryFails`, the inventory before the sweep fails on purpose: that is the
 * failed-inventory control. Every probe, check and sweep uses a bounded connection (10 s to connect, 30 s a query).
 * Returns the copy's exit, its output, the modules it left mutated (already restored) and what was left under its scope.
 */
function ownedHarness(env, options = {}, seen = {}) { return track(ownedHarnessOnce(env, options, seen)); }
async function ownedHarnessOnce(env, { timeoutMs = 600_000, killMidSuite = false, killInWindow = false, failObserve = false, probeStalls = false, inventoryFails = false, closeStalls = false, killOnNested = false, holdAfterSpawn = false, killOnSpawned = false, killAfterReserve = false, procRoot = "/proc", signal, groupSignal, forgeOwned }, seen) {
  checkpoint();
  const scope = seen.scope = `s${randomBytes(4).toString("hex")}`;
  pending.runNames.add(scope);
  const originals = harnessFiles.map((f) => readFileSync(f));
  checkpoint();
  // A copy reserves the scope with its owner before it spawns anything under it (`report` writes it into the pipe with
  // fs.writeSync before returning), so there is no moment in which a copy runs under a scope its owner cannot read. Every copy also carries
  // its lineage (LOFF_MUT_LINEAGE: the scopes of all its owners and its own), and so does every process it starts; an
  // owner ends whatever runs under its copy's scope by that lineage (see `endLineage`), at any depth, reported or not.
  if (SCOPE !== undefined) report(`RESERVED ${scope}`);
  // The reservation-delivery control: the copy dies at once after reserving, before it spawns anything.
  if (killAfterReserve) process.kill(process.pid, "SIGKILL");
  const lineage = `${process.env.LOFF_MUT_LINEAGE ?? ""} ${scope}`.trim();
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url)],
    { detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env, LOFF_MUT_SCOPE: scope, LOFF_MUT_LINEAGE: lineage } });
  child.on("error", () => undefined); // a failed spawn still emits close; it then has no pid and no group to end
  const group = child.pid;
  if (group !== undefined) pending.groups.set(group, undefined);
  // The copy's own group is signalled only while its leader is unreaped: until 'exit' its pid (the group id) cannot be
  // reused. Once 'exit' is seen the group record has no identity left, so it is dropped and never signalled again
  // (here or by stop()); anything still running under the copy's scope is ended by lineage below (endLineage).
  // After the copy (the group's leader) has exited, its group is signalled only when every live member carries its token.
  let leaderExited = false;
  child.once("exit", () => { leaderExited = true; pending.groups.delete(group); });
  const endOwnGroup = () => endSavedGroup(group, leaderExited, scope);
  /** Every scope at or under this copy's: its own, each one reserved or owned under it, and each a process under it carries. */
  const scopesUnder = (found = []) => [...new Set([scope, ...reserved, ...[...descendants.values()].map((d) => d.scope), ...found.map((p) => p.own).filter(Boolean)])];
  /**
   * Brings everything under the copy's scope (by lineage, at any depth: the copy, its suite child, nested copies and
   * theirs) to a point where every database their runs made is recorded, and leaves it stopped for the kill. Each
   * process is signalled as itself, and the set is read afresh each round. A quiesce that fails is named by the cleanup.
   */
  let quiesceError;
  const quiesceScope = async () => {
    let found = [];
    const pids = () => { found = lineageProcesses(scope).found; return found.map((p) => p.pid); };
    try { await quiesceRuns(pids, () => scopesUnder(found).flatMap(ledgerTokens)); }
    catch (error) { quiesceError ??= error; }
    finally { if (pending.quiesceControl) pending.quiesceControl.killedAt ??= Date.now(); }
  };
  // The copy's one deliberate kill: quiesced first, then its group, then the post-kill close deadline starts.
  let ending;
  const endCopy = () => ending ??= (async () => { try { await quiesceScope(); } finally { endOwnGroup(); killed(); } })();
  /** Every copy this copy reported owning, at any depth: process group to scope, and every scope reserved. */
  const descendants = new Map();
  /** Every OWNED record ever read, in order, for the controls (a dropped group stays listed here). */
  const everOwned = [];
  const retired = new Set();
  const reserved = new Set();
  // Report lines are read only once their newline has arrived; a trailing fragment waits for the next read, so a pid cut
  // in two (RETIRED 12 of RETIRED 1234) is never taken as a record. A relay up the chain that fails (EPIPE, say) is not
  // thrown from the output handler: it is kept, ends the wait like a kill, and is named by the cleanup below.
  let pendingLine = "", relayError;
  const relay = (line) => {
    if (SCOPE === undefined) return;
    try { report(line); } catch (error) {
      if (relayError === undefined) relayError = error;
      releaseWatch(); void endCopy();
    }
  };
  const learnLine = (line) => {
    let m;
    if ((m = /^RESERVED (s[0-9a-f]{8})$/.exec(line))) {
      const owned = m[1];
      if (reserved.has(owned)) return;
      reserved.add(owned);
      pending.runNames.add(owned);
      relay(`RESERVED ${owned}`); // passed up, so an owner further out learns it
    } else if ((m = /^OWNED (\d+) (s[0-9a-f]{8}) (\d+|\?)$/.exec(line))) {
      // A relayed group comes with its leader's start time: it is signalled only while that leader is still the same
      // process (a RETIRED that never arrives must not let a reused group id be hit).
      const pgid = Number(m[1]), owned = m[2], start = m[3];
      if (descendants.has(pgid) || retired.has(pgid)) return;
      descendants.set(pgid, { scope: owned, start });
      everOwned.push([pgid, { scope: owned, start }]);
      pending.groups.set(pgid, start);
      pending.runNames.add(owned);
      relay(`OWNED ${pgid} ${owned} ${start}`);
    } else if ((m = /^RETIRED (\d+)$/.exec(line))) {
      // A group its owner has confirmed gone is no longer owned: it is never signalled again (its pid may be reused).
      const pgid = Number(m[1]);
      if (retired.has(pgid)) return;
      retired.add(pgid);
      descendants.delete(pgid);
      pending.groups.delete(pgid);
      relay(`RETIRED ${pgid}`);
    }
  };
  const learnDescendants = (chunk = "") => {
    const lines = (pendingLine + chunk).split("\n");
    pendingLine = lines.pop();
    for (const line of lines) learnLine(line);
  };
  let stdout = "", stderr = "", timedOut = false, closed = false, observeError, releaseWatch, deadline, exit, killed;
  const windowHeld = [];
  // Resolved by a kill: from then on the close has a deadline of its own.
  const afterKill = new Promise((resolve) => { killed = resolve; });
  // Released when the copy is killed, closes, or this harness stops, so no probe can hold the watch past any of them.
  const released = new Promise((resolve) => { releaseWatch = resolve; });
  // The stop handler ends the group itself; this release both frees the watch and starts the same post-kill close
  // deadline as a local kill, so a stop never waits on the run's own deadline for a close that does not come.
  const stopRelease = () => { releaseWatch(); void endCopy(); };
  pending.releases.add(stopRelease);
  // With `closeStalls` (the stalled-close-on-stop control) the close never comes, as with a pipe held open elsewhere.
  const closing = new Promise((resolve) => child.on("close", (status, signal) => { closed = true; if (!closeStalls) resolve({ status, signal }); }));
  closing.then(() => releaseWatch());
  child.stdout.on("data", (d) => { stdout += d; learnDescendants(String(d)); });
  child.stderr.on("data", (d) => { stderr += d; });
  // The control for the old spawn-to-report window: the copy stops here, after the spawn and before it reports the
  // group, until its owner kills it. The close, the stop release and the output are all registered already, and the
  // hold ends at the release.
  if (holdAfterSpawn && group !== undefined) { process.stdout.write("SPAWNED\n"); await Promise.race([sleep(120_000), released]); }
  let killReason;
  try {
    // The group too, so a stop handler further out can end it at once. Inside the protected part: a failed write here
    // (EPIPE, say) goes to the same cleanup as any other failure after the spawn.
    if (SCOPE !== undefined && group !== undefined) report(`OWNED ${group} ${scope} ${processIdentity(group).start ?? "?"}`);
    // The forged-ownership control: a nested owner's group, relayed but never retired, whose id is now someone else's.
    if (forgeOwned) report(forgeOwned);
    // Every kill names its cause, so a control can tell the observation it meant from the ordinary deadline.
    const kill = (reason) => { if (killReason === undefined) killReason = reason; timedOut = true; releaseWatch(); void endCopy(); };
    deadline = setTimeout(() => kill("deadline"), timeoutMs);
    // Mid-suite: the copy has started its suite child and that child has made a database under the copy's scope. Each
    // probe is bounded (boundedClient) and raced against the release, so a stalled probe never keeps the watch from the
    // cleanup below.
    while ((killMidSuite || killInWindow || failObserve || killOnNested || killOnSpawned) && !closed && !timedOut && !pending.stopping) {
      if (killOnSpawned) {
        // The spawn-window control: kill the copy's own group the moment it has spawned its nested copy, before it
        // reports that copy's group.
        if (/^SPAWNED$/m.test(stdout)) { kill("spawned"); continue; }
      } else if (killOnNested && descendants.size) {
        // The nested-copy control: once a copy this copy owns has a suite database, only this copy's own group is
        // killed; its owned copy is left running, for the cleanup below to find.
        const names = await Promise.race([harnessDatabases(), released.then(() => [])]);
        // Positive evidence only: a database that a ledger of the owned copy's runs records as created.
        if ([...descendants.values()].some((d) => recordedUnder(d.scope, names).length)) { kill("nested-database"); continue; }
      } else if (killInWindow && /^CHILD /m.test(stdout)) {
        // The record-window control: kill once a run under the copy's scope has a database for an intent it does not yet
        // record as created (its CREATE committed, its record not yet written).
        const names = await Promise.race([harnessDatabases(), released.then(() => [])]);
        const held = ledgerTokens(scope).flatMap((t) => readLedger(t).uncommitted.filter((n) => names.includes(n)));
        if (held.length) { windowHeld.push(...held); kill("record-window"); continue; }
        await sleep(10);
        continue;
      } else if (!killOnNested && /^CHILD /m.test(stdout)) {
        if (failObserve) throw new Error("control: the observation of the copy fails");
        // The stalled-probe control: a probe that never answers, as one to a stalled server would not.
        const probe = probeStalls ? new Promise(() => {}) : harnessDatabases();
        const names = await Promise.race([probe, released.then(() => [])]);
        // Positive evidence only: a database that a ledger of the copy's runs records as created.
        if (recordedUnder(scope, names).length) { kill("mid-suite"); continue; }
      }
      await sleep(50);
    }
    // The deadline still runs here: a copy that never closes on its own is killed at it. After a kill the close gets
    // 5 s; a copy that has not closed by then is reported below as a failed shutdown, never waited on for ever.
    exit = await Promise.race([closing, afterKill.then(() => sleep(5_000)).then(() => ({ status: null, signal: "SIGKILL", unreaped: true }))]);
  } catch (error) {
    // The copy is not waited on any more; end it now (quiesced first), so the cleanup below runs against a dead copy.
    observeError = error;
    await endCopy();
  } finally { clearTimeout(deadline); releaseWatch(); pending.releases.delete(stopRelease); }
  if (exit === undefined) {
    // The wait ended early (a failed observation). Reaping is bounded: the copy is ended first, so the close comes at
    // once unless something is badly wrong.
    await endCopy();
    exit = await Promise.race([closing, sleep(5_000).then(() => ({ status: null, signal: null, unreaped: true }))]);
  }
  // A copy that died on its own was never quiesced (endCopy did not run): its suite child may sit between a CREATE's
  // commit and its record, so the scope is quiesced first. A copy ended by endCopy was quiesced there already.
  if (!ending) await quiesceScope();
  // Anything still in the copy's group (its suite child) is ended too, and must be gone before cleanup: by the group
  // while the leader is unreaped, and otherwise by lineage below.
  endOwnGroup();
  const failures = [];
  // The copy is gone; anything still in its group (its suite child) is ended too, and must be gone before cleanup.
  if (exit.unreaped) failures.push(`the copy ${group} did not close within 5 s of SIGKILL`);
  let groupGone = true;
  // Confirmed gone: no longer owned, so no owner further out signals that pid again. A failed report is named.
  const retire = () => {
    pending.groups.delete(group);
    if (SCOPE !== undefined) { try { report(`RETIRED ${group}`); } catch (error) { failures.push(`a report to this copy's owner failed: ${error?.code ?? error?.message}`); } }
  };
  if (group !== undefined) {
    for (let i = 0; i < 200 && groupAlive(group); i++) await sleep(25);
    groupGone = !groupAlive(group);
    // A group still there is named with the other survivors at the decision below, after one more look.
    if (groupGone) retire();
  }
  // Everything still running under this copy's scope, at any depth (nested copies have detached groups of their own, so
  // killing this copy's group alone would leave them running), is ended by lineage before any module is restored or
  // any database swept; its scopes are swept below with the reported ones.
  learnDescendants();
  // A kill under way has settled (its quiesce error is named below). Whatever still runs under the scope (a nested copy
  // the copy left when it closed, say) is quiesced too before the lineage kill; with nothing left it returns at once.
  await ending;
  await quiesceScope();
  const root = typeof procRoot === "function" ? procRoot(scope) : procRoot;
  // A relayed group is signalled only while its leader is the process that was reported (same start time). A leader
  // reused by another process means the group is no longer the one owned: it is dropped and never signalled. A leader
  // that is gone, or an identity that cannot be read, is not a reason to drop the group: Linux does not hand out a
  // group's id while any member lives, so live members may still be writing. Such a group is not signalled (its members
  // carry the lineage and are ended below), and is judged again at the decision.
  const ownershipUnknown = new Set();
  const watched = [];
  for (const [pgid, { start, scope: owned }] of [...descendants]) {
    const result = signalOwnedGroup(pgid, start, root, groupSignal, owned);
    if (result === "reused") { descendants.delete(pgid); pending.groups.delete(pgid); continue; }
    if (result === "unknown" || result === "foreign") ownershipUnknown.add(pgid);
    watched.push(pgid);
  }
  const ended = await endLineage(scope, root, signal);
  // Each kept group gets a bounded liveness check of its own, re-checking ownership before every signal; it is signalled
  // only while that check says `signalled`.
  for (const pgid of watched) {
    const { start, scope: owned } = descendants.get(pgid);
    // A leader that is gone, or an identity that cannot be read, stops the signals but not the wait: the group's members
    // were already sent SIGKILL by lineage and may still be exiting (a loaded runner reaps them late), so the group gets
    // the same bounded wait before the decision judges it. Only a reused leader (another process's group now) ends it.
    let signalling = true;
    for (let i = 0; i < 200 && groupAlive(pgid); i++) {
      if (signalling) {
        const result = signalOwnedGroup(pgid, start, root, groupSignal, owned);
        if (result === "unknown" || result === "foreign") ownershipUnknown.add(pgid);
        if (result === "reused") break;
        if (result !== "signalled") signalling = false;
      }
      await sleep(25);
    }
  }
  // Two different outcomes. Discovery that could not look everywhere (`unknown`) is a named failure, but no live writer
  // was seen, so the restore and the own-scope sweep still run. A process seen alive after the bounded SIGKILL rounds
  // (`left`), or a direct group that outlived SIGKILL, is a known survivor: it may still be writing the shared built
  // modules or the scope's databases, so nothing that could race it runs: no restore, no sweep. That is a named failure
  // of its own, and the modules and databases are left for an operator.
  // At the decision, every saved survivor is checked again: only exits still unconfirmed now hold the cleanup back. (The
  // lineage set was already taken after its last wait; a group is looked at once more here.)
  const ownState = groupGone ? "gone" : groupState(group);
  if (!groupGone && ownState === "gone") { groupGone = true; retire(); }
  // Each kept group is judged once more here, from its liveness and its leader's identity read now. Only a group with no
  // live process left, or whose leader is now another process, is dropped. A live group whose identity cannot be read
  // may be a writer, and so may a live group whose leader has gone (its other members live on): both hold the cleanup.
  const stillOwned = [];
  const unknownAlive = [];
  const leaderless = [];
  const livenessUnknown = [];
  for (const pgid of watched) {
    const state = groupState(pgid);
    if (state === "gone") continue;
    if (state === "unknown") { livenessUnknown.push(pgid); continue; }
    const { start } = descendants.get(pgid);
    const now = processIdentity(pgid, root);
    if (start === undefined || start === "?" || now.error) { ownershipUnknown.add(pgid); unknownAlive.push(pgid); }
    else if (now.gone) leaderless.push(pgid);
    else if (now.start !== start) { descendants.delete(pgid); pending.groups.delete(pgid); }
    else stillOwned.push(pgid);
  }
  // The lineage survivors were found before the waits above; each is judged again now, by its saved identity. A process
  // that has ended, is a zombie, or whose pid another process now holds is dropped; one still the same, or whose
  // identity cannot be read, holds the cleanup.
  const lineageLeft = [];
  for (const [pid, start] of ended.leftIdentities ?? []) {
    const now = processIdentity(pid, root);
    if (now.gone || now.zombie || (now.start !== undefined && now.start !== start)) continue;
    lineageLeft.push(now.error ? `process ${pid} (its identity cannot be checked)` : `process ${pid}`);
  }
  const survivors = [...unknownAlive.map((g) => `process group ${g} of unknown ownership`), ...(groupGone ? [] : [ownState === "unknown" ? `process group ${group} (its liveness cannot be checked)` : `process group ${group}`]), ...stillOwned.map((g) => `owned process group ${g}`), ...leaderless.map((g) => `owned process group ${g} (its leader is gone, live members remain)`), ...livenessUnknown.map((g) => `owned process group ${g} (its liveness cannot be checked)`), ...lineageLeft];
  if (relayError) failures.push(`a report to this copy's owner failed after the spawn: ${relayError.code ?? relayError.message}`);
  if (quiesceError) failures.push(`quiesce of copy scope ${scope} before its kill: ${quiesceError.message}`);
  if (ownershipUnknown.size) failures.push(`ownership of owned process groups ${[...ownershipUnknown].join(", ")} cannot be checked; no signal is sent to them while it cannot be`);
  if (ended.unknown.length) failures.push(`descendant discovery under scope ${scope} is unavailable: ${ended.unknown.join(", ")}`);
  if (survivors.length) failures.push(`known live processes under scope ${scope} after SIGKILL: ${survivors.join(", ")}; restore and sweeps held back`);
  const quiet = survivors.length === 0;
  const held = new Set([...stillOwned, ...unknownAlive, ...leaderless, ...livenessUnknown]);
  for (const pgid of descendants.keys()) if (!held.has(pgid)) pending.groups.delete(pgid);
  const descendantsGone = quiet ? [...new Set([...reserved, ...[...descendants.values()].map((d) => d.scope), ...ended.scopes])].filter((s) => s !== scope) : [];
  const mutatedAtEnd = [];
  if (quiet) {
    harnessFiles.forEach((f, i) => {
      try {
        if (!readFileSync(f).equals(originals[i])) { mutatedAtEnd.push(fileURLToPath(f)); writeFileSync(f, originals[i]); }
      } catch (error) { failures.push(`restore of ${fileURLToPath(f)}: ${error.message}`); }
    });
  }
  // What the copy left: suite databases and control templates under its scope, and nothing else (another worker's
  // databases and templates never carry this scope).
  const leftover = async () => (await harnessDatabases()).filter((n) => n.startsWith(`loff_${scope}`) || n.startsWith(`loff_inflight_template_${scope}`));
  let leftAtEnd = [];
  if (quiet) {
    // The child is gone and the scope is known, so the inventory, the sweep and the verification each run on their own:
    // a failed (or timed-out) inventory never skips the sweep, and a failed sweep never skips the verification. Each
    // failure is named.
    try {
      if (inventoryFails) throw new Error("control: the first inventory fails");
      leftAtEnd = await leftover();
    } catch (error) { failures.push(`inventory of scope ${scope}: ${error.message}`); }
    try { await dropRunDatabases(scope); } catch (error) { failures.push(`sweep of scope ${scope}: ${error.message}`); }
    try {
      const after = await leftover();
      if (after.length) failures.push(`databases left under scope ${scope}: ${after.join(", ")}`);
    } catch (error) { failures.push(`verification of scope ${scope}: ${error.message}`); }
  }
  // The scopes of the owned copies, each swept and verified on its own.
  for (const owned of descendantsGone) {
    try { await dropRunDatabases(owned); } catch (error) { failures.push(`sweep of owned scope ${owned}: ${error.message}`); }
    try {
      const after = (await harnessDatabases()).filter((n) => n.startsWith(`loff_${owned}`) || n.startsWith(`loff_inflight_template_${owned}`));
      if (after.length) failures.push(`databases left under owned scope ${owned}: ${after.join(", ")}`);
    } catch (error) { failures.push(`verification of owned scope ${owned}: ${error.message}`); }
  }
  if (failures.length) throw new CleanupError(observeError ? [`observation: ${observeError.message}`, ...failures] : failures);
  if (observeError) throw observeError;
  return { ...exit, pid: group, timedOut, killReason, stdout, stderr, scope, mutatedAtEnd, leftAtEnd, windowHeld, owned: everOwned, reserved: [...reserved] };
}
/**
 * Ownership control: a sweep drops only what its run's ledger records as created. Under one fresh run token: a database
 * intended and recorded as created is dropped; a database under the run's own prefix and shape with no record, an intent
 * with no record that its CREATE committed (its database exists), a record with no intent before it, a malformed line
 * naming a database, and a neighbouring run's database (the token and one more digit) all survive, and the sweep fails
 * naming each ambiguous entry. The control drops every fixture itself, on every path, and its fixtures are known to the
 * stop handler's check.
 */
function ownershipControl() { return track(ownershipControlOnce()); }
async function ownershipControlOnce() {
  checkpoint();
  const token = `r${randomBytes(5).toString("hex")}`, name = (n) => `loff_${token}_ctl_${n}_${randomBytes(6).toString("hex")}`;
  const own = name(1), unowned = name(2), uncommitted = name(3), orphan = name(5), neighbour = `loff_${token}0_1_other`;
  const validRun = `r${randomBytes(5).toString("hex")}`, validOwn = `loff_${validRun}_ctl_7_${randomBytes(6).toString("hex")}`, validStray = `loff_${validRun}_ctl_8_${randomBytes(6).toString("hex")}`;
  const fixtures = [own, unowned, uncommitted, orphan, neighbour, validOwn, validStray];
  const bad = `CREATED ${name(4)}" WITH (FORCE); DROP DATABASE "${neighbour}`;
  for (const d of fixtures) pending.templates.add(d);
  let failure;
  try {
    writeFileSync(ledgerOf(token), [`INTENT ${own}`, `CREATED ${own}`, `INTENT ${uncommitted}`, bad, `CREATED ${orphan}`, ""].join("\n"));
    const admin = boundedClient();
    await admin.connect();
    try {
      for (const d of [own, unowned, uncommitted, orphan, neighbour]) { checkpoint(); await admin.query(`CREATE DATABASE ${admin.escapeIdentifier(d)}`); }
      const listed = async () => (await admin.query("SELECT datname FROM pg_database WHERE datname = ANY($1) ORDER BY 1", [[own, unowned, uncommitted, orphan, neighbour]])).rows.map((r) => r.datname);
      assert.deepEqual(await listed(), [own, unowned, uncommitted, orphan, neighbour].sort(), "ownership: every fixture exists before the sweep");
      await assert.rejects(dropRunDatabases(token), (error) => {
        assert.ok(error.message.includes(`${uncommitted} has no record that its CREATE committed, so it is left untouched`), "ownership: the uncommitted intent is reported");
        assert.ok(error.message.includes(`ledger line ${JSON.stringify(bad)} rejected`), "ownership: the malformed line is reported");
        assert.ok(error.message.includes(`ledger line ${JSON.stringify(`CREATED ${orphan}`)} rejected`), "ownership: a record with no intent before it is reported");
        assert.ok(error.message.includes(`${unowned} is under the run's prefix with no ledger record, so it is left untouched`), "ownership: the unrecorded database under the run's prefix is reported");
        return true;
      }, "ownership: a sweep with ambiguous entries fails, naming each");
      assert.deepEqual(await listed(), [unowned, uncommitted, orphan, neighbour].sort(), "ownership: the sweep dropped only its recorded database; the unrecorded one under its own prefix survives");
      // An otherwise valid ledger: the run's own recorded database is dropped, and an unrecorded one under its exact
      // prefix is still reported by name and left in place, so such a sweep never passes silently.
      writeFileSync(ledgerOf(validRun), [`INTENT ${validOwn}`, `CREATED ${validOwn}`, ""].join("\n"));
      for (const d of [validOwn, validStray]) { checkpoint(); await admin.query(`CREATE DATABASE ${admin.escapeIdentifier(d)}`); }
      // A backend tagged with the run's admin tag (`<prefix>admin`), busy but showing no CREATE, stands in for one the server
      // has been sent but does not show yet: the sweep must end it by its tag.
      const tagged = boundedClient(Object.assign(new URL(process.env.DATABASE_URL), { pathname: "/postgres" }).toString(), { application_name: `loff_${validRun}_admin`, query_timeout: 0 });
      await tagged.connect();
      const { rows: [{ pid: taggedPid }] } = await tagged.query("SELECT pg_backend_pid() AS pid");
      const busy = tagged.query("SELECT pg_sleep(30)").catch(() => undefined);
      await assert.rejects(dropRunDatabases(validRun), (error) => {
        assert.equal(error.message, `run ${validRun}: ${validStray} is under the run's prefix with no ledger record, so it is left untouched`, "ownership: a valid ledger's sweep names the unrecorded database, and only it");
        return true;
      }, "ownership: a sweep that finds an unrecorded database under its prefix fails");
      await busy; await closeClient(tagged, "the tagged backend's connection").catch(() => undefined);
      assert.equal((await admin.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1", [taggedPid])).rowCount, 0, "ownership: the sweep ended the backend carrying the run's admin tag");
      const validLeft = (await admin.query("SELECT datname FROM pg_database WHERE datname = ANY($1) ORDER BY 1", [[validOwn, validStray]])).rows.map((r) => r.datname);
      assert.deepEqual(validLeft, [validStray], "ownership: with a valid ledger, the recorded database is dropped and the unrecorded one survives");
    } finally { await closeClient(admin, "the ownership control's connection"); }
  } catch (error) { failure = error; }
  // Teardown: every drop, the ledger's removal and the close are attempted, each failure named.
  const teardown = [];
  const client = boundedClient();
  try {
    await client.connect();
    for (const d of fixtures) {
      try { await client.query(`DROP DATABASE IF EXISTS ${client.escapeIdentifier(d)} WITH (FORCE)`); } catch (error) { teardown.push(`drop of ${d}: ${error.message}`); }
    }
  } catch (error) { teardown.push(error.message); } finally {
    try { await closeClient(client, "the ownership control's teardown connection"); } catch (error) { teardown.push(error.message); }
  }
  // The control's ledgers are removed only once every fixture drop and the teardown connection succeeded; after a failed
  // teardown they stay as the record of what the control made (the harness then keeps its ledger directory and names it).
  if (!teardown.length) for (const r of [token, validRun]) { try { rmSync(ledgerOf(r), { force: true }); } catch (error) { teardown.push(`removal of the control's ledger: ${error.message}`); } }
  else teardown.push(`the control's ledgers are kept: ${[token, validRun].map(ledgerOf).join(", ")}`);
  if (!teardown.length) for (const d of fixtures) pending.templates.delete(d);
  // The control's own failure stays first; a teardown failure is added to it, never put in its place.
  if (teardown.length) throw new CleanupError([...(failure ? [`${failure.message}`] : []), ...teardown]);
  if (failure) throw failure;
  process.stdout.write("CONTROL a sweep drops only what its run's ledger records as created: an unrecorded database under the run's prefix (with a valid ledger too), an uncommitted intent, a record with no intent and a malformed line are left untouched and reported\n");
}
/**
 * Interruption control: an owned copy of this harness, told to send itself SIGTERM at `point`, must exit 143 having put
 * every built module back byte for byte and left no database or template of its own (checked before its owner's own
 * restore and sweep).
 */
async function interruptionControl(point) {
  const before = harnessFiles.map(sha);
  const child = await ownedHarness({ LOFF_MUT_INTERRUPT: point });
  assert.deepEqual([child.timedOut, child.signal, child.status], [false, null, 143], `interrupted at ${point}: exits 143\n${child.stdout}${child.stderr}`);
  assert.match(child.stdout, /^SIGNAL SIGTERM acknowledged: stopping$/m, `interrupted at ${point}: the handler acknowledged the signal`);
  assert.match(child.stdout, /^CLEANUP verified after SIGTERM: /m, `interrupted at ${point}: the cleanup was verified`);
  // At inflight the signal lands while the in-flight control holds the child's CREATE back (the copy says so first).
  assert.equal(/^INFLIGHT held$/m.test(child.stdout), point === "inflight", `interrupted at ${point}: the signal came ${point === "inflight" ? "while the CREATE was held" : "outside the held CREATE"}`);
  assert.equal(/^CHILD /m.test(child.stdout), point === "child", `interrupted at ${point}: ${point === "child" ? "the suite child had started" : "no suite child started after the signal"}`);
  assert.deepEqual([child.mutatedAtEnd, child.leftAtEnd], [[], []], `interrupted at ${point}: the copy itself restored every module and dropped its databases`);
  assert.deepEqual(harnessFiles.map(sha), before, `interrupted at ${point}: every built module is byte-identical to before`);
  process.stdout.write(`CONTROL interrupted at ${point}: exit 143, built modules unchanged, no database left\n`);
}
/**
 * Timeout-path control: an owned copy runs its first mutant with no signal, and its owner kills the whole process group
 * as soon as the copy's suite child has a database of its own. The copy cannot clean up; its owner must.
 */
async function timeoutControl() {
  const before = harnessFiles.map(sha);
  const child = await ownedHarness({ LOFF_MUT_INTERRUPT: "none" }, { killMidSuite: true });
  assert.deepEqual([child.timedOut, child.signal, child.killReason], [true, "SIGKILL", "mid-suite"], `the timeout path: the copy was killed by its owner mid-suite\n${child.stdout}${child.stderr}`);
  assert.match(child.stdout, /^CHILD s[0-9a-f]{11} starts$/m, "the timeout path: the suite child had started");
  assert.doesNotMatch(child.stdout, /^CLEANUP /m, "the timeout path: the copy never ran its own cleanup");
  assert.deepEqual(child.mutatedAtEnd, [fileURLToPath(mutations[0][3])], "the timeout path: the copy left its mutant written, and the owner put it back");
  assert.ok(child.leftAtEnd.length > 0, "the timeout path: the killed suite left databases, and the owner swept them");
  assert.deepEqual(harnessFiles.map(sha), before, "the timeout path: every built module is byte-identical to before");
  assert.deepEqual((await harnessDatabases()).filter((n) => n.startsWith(`loff_${child.scope}`)), [], "the timeout path: nothing is left under the copy's scope");
  process.stdout.write(`CONTROL a copy killed mid-suite: process group gone, ${child.mutatedAtEnd.length} module restored, ${child.leftAtEnd.length} database(s) swept by its owner\n`);
}

/**
 * Unrelated-names control: while an owned copy runs (stopped at its CREATE point), databases that another worker could
 * own appear on the server: another copy's control template and suite database, and an unscoped run's template. The
 * owner's cleanup must leave every one of them; this control then drops them itself, on every path.
 */
function unrelatedControl() { return track(unrelatedControlOnce()); }
async function unrelatedControlOnce() {
  checkpoint();
  const seen = {};
  const copy = ownedHarness({ LOFF_MUT_INTERRUPT: "create" }, {}, seen);
  let other;
  do other = `s${randomBytes(4).toString("hex")}`; while (other === seen.scope);
  const foreign = [`loff_inflight_template_${other}${randomBytes(2).toString("hex").slice(0, 3)}`,
    `loff_inflight_template_r${randomBytes(5).toString("hex")}`, `loff_${other}abc_1_foreign`];
  for (const name of foreign) pending.templates.add(name);
  const admin = boundedClient();
  // Every name whose CREATE was sent, recorded before it is sent: a read timeout can fire although the server commits
  // the CREATE. `made` holds the ones that answered, for the assertion.
  const attempted = [];
  const made = [];
  const dropFailures = [];
  let failure, setupIdentity;
  try {
    let child, copyError;
    try {
      await admin.connect();
      // The setup backend's identity, so teardown terminates that backend and never another that reused its pid.
      setupIdentity = (await admin.query("SELECT pid, backend_start::text AS started FROM pg_stat_activity WHERE pid = pg_backend_pid()")).rows[0];
      for (const name of foreign) {
        checkpoint();
        attempted.push(name);
        try { await admin.query(`CREATE DATABASE "${name}"`); } catch (error) {
          // 42P04: the name already exists, so this run did not create it and its teardown must never drop it. Any other
          // failure (a read timeout included) keeps the name: the server may have committed the CREATE.
          if (error?.code === "42P04") attempted.splice(attempted.indexOf(name), 1);
          throw error;
        }
        made.push(name);
      }
    } finally {
      // The copy is always waited for, so its cleanup has run before anything is checked or dropped.
      try { child = await copy; } catch (error) { copyError = error; }
    }
    if (copyError) throw copyError;
    assert.equal(child.status, 143, `unrelated names: the copy was interrupted at create\n${child.stdout}${child.stderr}`);
    const { rows } = await admin.query("SELECT datname FROM pg_database WHERE datname = ANY($1) ORDER BY 1", [foreign]);
    assert.deepEqual(rows.map((r) => r.datname), [...made].sort(), "unrelated names: the owner's cleanup left every database it does not own");
    assert.deepEqual((await harnessDatabases()).filter((n) => n.includes(seen.scope)), [], "unrelated names: nothing is left under the copy's own scope");
    process.stdout.write(`CONTROL another worker's ${made.length} databases and templates, made while a copy ran, are left by its owner's cleanup\n`);
  } catch (error) { failure = error; } finally {
    // Teardown: end the setup connection's backend first (a CREATE whose read timed out may still be running there),
    // then drop every attempted name, each on its own, on a fresh connection. Every failure is named and raised below.
    try { await closeClient(admin, "the control's admin connection"); } catch (error) { dropFailures.push(error.message); }
    if (attempted.length) {
      // Ending the setup backend runs on a connection of its own. If it fails or times out, the drops do not queue
      // behind it: they run on a second connection, closed in a finally of its own.
      let terminated = true;
      if (setupIdentity) {
        const ender = boundedClient(process.env.DATABASE_URL, { application_name: "loff_fixture_end" });
        try {
          await ender.connect();
          let left = 1;
          for (let i = 0; i < 200 && left > 0; i++) {
            ({ rowCount: left } = await ender.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid = $1 AND backend_start::text = $2",
              [setupIdentity.pid, setupIdentity.started]));
            if (left > 0) await sleep(25);
          }
          if (left > 0) { terminated = false; dropFailures.push(`the setup backend ${setupIdentity.pid} did not end`); }
        } catch (error) { terminated = false; dropFailures.push(`termination of the setup backend ${setupIdentity.pid}: ${error.message}`); } finally {
          try { await closeClient(ender, "the setup-backend termination connection"); } catch (error) { dropFailures.push(error.message); }
        }
      }
      const fresh = boundedClient(process.env.DATABASE_URL, { application_name: "loff_fixture_drop" });
      try {
        await fresh.connect();
        for (const name of attempted) {
          try { await fresh.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`); } catch (error) { dropFailures.push(`drop of fixture ${name}: ${error.message}`); }
        }
      } catch (error) { dropFailures.push(`fixture drop connection${terminated ? "" : " (after a failed termination)"}: ${error.message}`); } finally {
        try { await closeClient(fresh, "the fixture drop connection"); } catch (error) { dropFailures.push(error.message); }
      }
    }
  }
  // A drop failure is added to the control's own failure, never put in its place.
  if (dropFailures.length) throw new CleanupError([...(failure ? [`${failure.message}`] : []), ...dropFailures]);
  if (failure) throw failure;
}
/**
 * Observation-failure control: the owner's wait on a copy fails once the copy's suite child has started. The owner must
 * still end the copy's group, restore the modules and sweep the scope before it raises the failure.
 */
async function observeFailureControl() {
  const before = harnessFiles.map(sha);
  const seen = {};
  await assert.rejects(ownedHarness({ LOFF_MUT_INTERRUPT: "none" }, { failObserve: true }, seen), (error) => /^Error: control: the observation of the copy fails$/.test(String(expectedRejection(error))),
    "observation failure: the failure itself is raised, with no cleanup failure beside it");
  assert.deepEqual(harnessFiles.map(sha), before, "observation failure: every built module is byte-identical to before");
  assert.deepEqual((await harnessDatabases()).filter((n) => n.includes(seen.scope)), [], "observation failure: nothing is left under the copy's scope");
  process.stdout.write("CONTROL a failed observation of a copy still ends it, restores the modules and sweeps its scope\n");
}

/**
 * Stalled-probe control: the owner's database probe never answers once the copy's suite child has started, and the copy
 * lingers after its run (LOFF_MUT_LINGER), so only the deadline can end the wait. The deadline must kill the group and
 * release the watch, so the cleanup runs: group gone, modules byte-identical, nothing left under the scope.
 */
async function stalledProbeControl() {
  const before = harnessFiles.map(sha);
  const started = Date.now();
  const child = await ownedHarness({ LOFF_MUT_INTERRUPT: "none", LOFF_MUT_LINGER: "1" }, { killMidSuite: true, probeStalls: true, timeoutMs: 8_000 });
  assert.deepEqual([child.timedOut, child.signal, child.killReason], [true, "SIGKILL", "deadline"], `a stalled probe: the deadline killed the copy\n${child.stdout}${child.stderr}`);
  assert.ok(Date.now() - started < 30_000, "a stalled probe: the owner's cleanup came soon after the deadline");
  assert.equal(groupAlive(child.pid), false, "a stalled probe: the copy's whole process group is gone");
  assert.deepEqual(harnessFiles.map(sha), before, "a stalled probe: every built module is byte-identical to before");
  assert.deepEqual((await harnessDatabases()).filter((n) => n.includes(child.scope)), [], "a stalled probe: nothing is left under the copy's scope");
  process.stdout.write("CONTROL a probe that never answers: the deadline still reached the cleanup (group gone, modules unchanged, scope swept)\n");
}

/**
 * Stalled-close control: a harness connection whose `end()` never finishes, as at a server that stalls during teardown.
 * closeClient must give up within its 5 s bound, destroy the socket and throw a named teardown error.
 */
async function stalledCloseControl() {
  checkpoint();
  const client = boundedClient();
  await client.connect();
  const realEnd = client.end.bind(client);
  client.end = () => new Promise(() => {});
  const started = Date.now();
  try {
    await assert.rejects(closeClient(client, "the control's connection"), /^Error: teardown: the control's connection did not close within 5 s; its socket was destroyed$/,
      "a stalled close: a named teardown error");
    assert.ok(Date.now() - started < 8_000, "a stalled close: it gave up within its bound");
    assert.equal(client.connection.stream.destroyed, true, "a stalled close: the socket was destroyed");
  } finally { await Promise.race([realEnd().catch(() => {}), sleep(1_000)]); }
  process.stdout.write("CONTROL a connection whose close stalls is given up after 5 s, its socket destroyed, with a named teardown error\n");
}

/**
 * Failed-inventory control: a copy is killed mid-suite with a database of its own, and the owner's inventory before the
 * sweep fails. The scoped sweep must still run and the verification must find nothing, so the only failure raised is
 * the named inventory failure.
 */
async function failedInventoryControl() {
  const before = harnessFiles.map(sha);
  const seen = {};
  await assert.rejects(ownedHarness({ LOFF_MUT_INTERRUPT: "none" }, { killMidSuite: true, inventoryFails: true }, seen),
    (error) => {
      expectedRejection(error);
      assert.ok(error instanceof CleanupError, `a failed inventory: a cleanup failure is raised, not ${error}`);
      assert.deepEqual(error.failures, [`inventory of scope ${seen.scope}: control: the first inventory fails`], "a failed inventory: the inventory failure is the only one; the sweep and the verification succeeded");
      return true;
    });
  assert.deepEqual(harnessFiles.map(sha), before, "a failed inventory: every built module is byte-identical to before");
  assert.deepEqual((await harnessDatabases()).filter((n) => n.includes(seen.scope)), [], "a failed inventory: the scoped sweep still left nothing");
  process.stdout.write("CONTROL a failed inventory before the sweep: the scoped sweep and its verification still ran, nothing left\n");
}

/**
 * Stalled-close-on-stop control: a copy starts a nested copy whose close never comes, then gets SIGTERM. Its stop
 * handler ends the nested group and must start the same 5 s post-kill bound as a local kill: the copy exits 1 within
 * seconds (not at the nested run's 10-minute deadline), names the unclosed copy, and the nested scope is swept.
 */
async function stalledCloseOnStopControl() {
  const before = harnessFiles.map(sha);
  const started = Date.now();
  const child = await ownedHarness({ LOFF_MUT_INTERRUPT: "stopclose" }, { timeoutMs: 90_000 });
  const nested = /^NESTED (s[0-9a-f]{8})$/m.exec(child.stdout)?.[1];
  assert.ok(nested, `a stalled close on stop: the nested copy started\n${child.stdout}${child.stderr}`);
  assert.deepEqual([child.timedOut, child.signal, child.status], [false, null, 1], `a stalled close on stop: the copy stopped by itself and exits 1\n${child.stdout}${child.stderr}`);
  assert.ok(Date.now() - started < 60_000, "a stalled close on stop: the stop reached the post-kill bound, not the run's deadline");
  assert.match(child.stdout, /^CLEANUP FAILED after SIGTERM: .*did not close within 5 s of SIGKILL/m, "a stalled close on stop: the unclosed copy is a named failure");
  assert.deepEqual(harnessFiles.map(sha), before, "a stalled close on stop: every built module is byte-identical to before");
  assert.deepEqual((await harnessDatabases()).filter((n) => n.includes(nested) || n.includes(child.scope)), [], "a stalled close on stop: nothing is left under either scope");
  process.stdout.write(`CONTROL a stop while a copy never closes: the 5 s post-kill bound applied, failed shutdown named, exit 1 after ${Math.round((Date.now() - started) / 1000)} s\n`);
}

/**
 * Nested-copy control: a copy owns a nested copy of its own (a detached group and scope of its own). Once the nested
 * copy has a suite database, the owner kills only the copy's group, as a SIGKILL of the copy alone would. The owner's
 * cleanup must still end the nested copy's group and sweep its scope, from the OWNED line the copy reported.
 */
async function nestedCopyControl() {
  const before = harnessFiles.map(sha);
  const child = await ownedHarness({ LOFF_MUT_INTERRUPT: "nested" }, { killOnNested: true, timeoutMs: 90_000 });
  assert.equal(child.owned.length, 1, `a nested copy: the copy reported the copy it owns\n${child.stdout}${child.stderr}`);
  const [[pgid, { scope: owned }]] = child.owned;
  assert.deepEqual([child.timedOut, child.signal, child.killReason], [true, "SIGKILL", "nested-database"], "a nested copy: the owner killed the copy's own group on seeing the nested database, not at the deadline");
  assert.equal(groupAlive(pgid), false, "a nested copy: the owned copy's process group is gone too");
  assert.deepEqual(harnessFiles.map(sha), before, "a nested copy: every built module is byte-identical to before");
  assert.deepEqual((await harnessDatabases()).filter((n) => n.includes(owned) || n.includes(child.scope)), [], "a nested copy: nothing is left under either scope");
  process.stdout.write("CONTROL a copy killed while it owns a nested copy: the owner ended the nested group and swept its scope\n");
}

/**
 * Spawn-window control: a copy spawns a nested copy (which runs a mutant and lingers) and is killed before it reports
 * the nested group, as by a stop of its owner inside the old spawn-to-report window. The owner's cleanup must still end
 * the nested copy and its suite child by lineage, put back the module the nested copy mutated, and sweep the reserved
 * scope.
 */
async function spawnWindowControl() {
  const before = harnessFiles.map(sha);
  const child = await ownedHarness({ LOFF_MUT_INTERRUPT: "spawnwindow" }, { killOnSpawned: true, timeoutMs: 90_000 });
  assert.deepEqual([child.timedOut, child.signal, child.killReason], [true, "SIGKILL", "spawned"], `a spawn-window kill: the owner killed the copy on seeing the spawn, not at the deadline\n${child.stdout}${child.stderr}`);
  assert.equal(child.owned.length, 0, "a spawn-window kill: the copy never reported the nested group");
  assert.equal(child.reserved.length, 1, "a spawn-window kill: the copy had reserved the nested scope before the spawn");
  const [nested] = child.reserved;
  assert.deepEqual(lineageProcesses(nested), { found: [], unknown: [] }, "a spawn-window kill: nothing runs, or is unknown, under the nested scope");
  assert.deepEqual(harnessFiles.map(sha), before, "a spawn-window kill: every built module is byte-identical to before");
  assert.deepEqual((await harnessDatabases()).filter((n) => n.includes(nested) || n.includes(child.scope)), [], "a spawn-window kill: nothing is left under either scope");
  process.stdout.write("CONTROL a copy killed between spawning a nested copy and reporting it: the owner ended it by lineage and swept its scope\n");
}

/**
 * Reservation-delivery control: a copy reserves a nested scope and SIGKILLs itself in the same turn, before any spawn.
 * Its owner must still read the reservation (it was written into the pipe synchronously) and sweep that scope.
 */
async function reservationDeliveredControl() {
  const before = harnessFiles.map(sha);
  const child = await ownedHarness({ LOFF_MUT_INTERRUPT: "reservekill" }, { timeoutMs: 60_000 });
  assert.deepEqual([child.timedOut, child.signal], [false, "SIGKILL"], `reservation delivery: the copy killed itself\n${child.stdout}${child.stderr}`);
  assert.equal(child.reserved.length, 1, "reservation delivery: the reservation reached the owner although the copy died right after it");
  assert.deepEqual(harnessFiles.map(sha), before, "reservation delivery: every built module is byte-identical to before");
  assert.deepEqual((await harnessDatabases()).filter((n) => n.includes(child.reserved[0]) || n.includes(child.scope)), [], "reservation delivery: nothing is left under either scope");
  process.stdout.write("CONTROL a copy killed right after reserving a nested scope: the reservation still reached its owner\n");
}
/**
 * Discovery controls: descendant discovery fails closed. With no readable process table, or a process of this user
 * whose environ cannot be read, endLineage never reports the scope as gone, and an owner whose discovery is unavailable
 * raises a named failure instead of a clean shutdown (after restoring the modules and sweeping its own scope).
 */
async function discoveryFailsClosedControl() {
  checkpoint();
  const missing = await endLineage("s00000000", "/nonexistent-proc-root");
  assert.equal(missing.gone, false, "discovery: no process table is never clean");
  assert.match(missing.unknown.join("\n"), /\/nonexistent-proc-root cannot be listed \(ENOENT\): descendants cannot be found/, "discovery: the missing table is named");
  const root = mkdtempSync(`${tmpdir()}/loff-proc-`);
  try {
    const uid = process.getuid?.() ?? 0;
    mkdirSync(`${root}/424242/environ`, { recursive: true }); // a directory: reading it fails with EISDIR, not ENOENT
    writeFileSync(`${root}/424242/status`, `Name:\tx\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
    // A start time after this process's own (taken from the real table), so it could be a descendant.
    const own = readFileSync("/proc/self/stat", "utf8");
    const ownStart = BigInt(own.slice(own.lastIndexOf(")") + 2).split(" ")[19]);
    const statOf = (pid, start) => `${pid} (x) S 1 ${pid} ${pid} ${Array.from({ length: 15 }, () => "0").join(" ")} ${start} 0\n`;
    mkdirSync(`${root}/self`);
    writeFileSync(`${root}/self/stat`, statOf(process.pid, ownStart));
    writeFileSync(`${root}/424242/stat`, statOf(424242, ownStart + 1n));
    const unreadable = await endLineage("s00000000", root);
    assert.equal(unreadable.gone, false, "discovery: a process whose environ cannot be read is never clean");
    assert.deepEqual(unreadable.unknown, ["process 424242 cannot be checked (EISDIR)"], "discovery: the unreadable process is named");
  } finally { rmSync(root, { recursive: true, force: true }); }
  const before = harnessFiles.map(sha);
  const seen = {};
  await assert.rejects(ownedHarness({ LOFF_MUT_INTERRUPT: "write" }, { procRoot: "/nonexistent-proc-root" }, seen), (error) => {
    expectedRejection(error);
    assert.ok(error instanceof CleanupError, `discovery: a cleanup failure is raised, not ${error}`);
    assert.match(error.failures.join("\n"), /^descendant discovery under scope s[0-9a-f]{8} is unavailable: \/nonexistent-proc-root cannot be listed/m, "discovery: the owner names the unavailable discovery");
    return true;
  });
  assert.deepEqual(harnessFiles.map(sha), before, "discovery: every built module is byte-identical to before");
  assert.deepEqual((await harnessDatabases()).filter((n) => n.includes(seen.scope)), [], "discovery: the owner still swept its own scope");
  process.stdout.write("CONTROL descendant discovery fails closed: no process table, or an unreadable environ, is never a clean shutdown\n");
}

/**
 * Known-survivor control: a copy is killed mid-suite with its mutant still written and its suite database alive, and the
 * owner's discovery then sees a process under the copy's scope that outlives every SIGKILL round. (It is a fake process
 * table with one same-user, later-started process whose lineage names the scope; its pid does not exist, so no kill
 * ends it.) The owner must name the survivor and hold back the restore and every sweep: the module stays mutated and
 * the database stays. The control itself then puts the module back and sweeps the scope.
 */
function knownSurvivorControl() { return track(knownSurvivorControlOnce()); }
async function knownSurvivorControlOnce() {
  checkpoint();
  const originals = harnessFiles.map((f) => readFileSync(f));
  const before = harnessFiles.map(sha);
  const roots = [];
  const fakeTable = (scope) => {
    const root = mkdtempSync(`${tmpdir()}/loff-proc-`);
    roots.push(root);
    const own = readFileSync("/proc/self/stat", "utf8");
    const ownStart = BigInt(own.slice(own.lastIndexOf(")") + 2).split(" ")[19]);
    const statOf = (pid, start) => `${pid} (x) S 1 ${pid} ${pid} ${Array.from({ length: 15 }, () => "0").join(" ")} ${start} 0\n`;
    const uid = process.getuid?.() ?? 0;
    mkdirSync(`${root}/self`);
    writeFileSync(`${root}/self/stat`, statOf(process.pid, ownStart));
    mkdirSync(`${root}/4999999`);
    writeFileSync(`${root}/4999999/stat`, statOf(4999999, ownStart + 1n));
    writeFileSync(`${root}/4999999/status`, `Name:\tx\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
    writeFileSync(`${root}/4999999/environ`, `LOFF_MUT_LINEAGE=${scope}\0LOFF_MUT_SCOPE=${scope}\0`);
    return root;
  };
  const seen = {};
  try {
    // The fake survivor's pid is above any pid_max (at most 2^22), and its signals go to a recorder, never the kernel:
    // nothing real can be hit. The real cleanup in the finally below uses real signals.
    const signalled = new Set();
    await assert.rejects(ownedHarness({ LOFF_MUT_INTERRUPT: "none" }, { killMidSuite: true, procRoot: fakeTable, signal: (pid) => { signalled.add(pid); } }, seen), (error) => {
      expectedRejection(error);
      assert.ok(error instanceof CleanupError, `known survivor: a cleanup failure is raised, not ${error}`);
      assert.deepEqual(error.failures, [`known live processes under scope ${seen.scope} after SIGKILL: process 4999999; restore and sweeps held back`],
        "known survivor: the survivor is the only failure, named, with the hold");
      return true;
    });
    assert.deepEqual([...signalled], [4999999], "known survivor: the fake survivor was signalled through the recorder only");
    assert.notDeepEqual(harnessFiles.map(sha), before, "known survivor: the copy's mutant was not restored while the survivor was live");
    assert.ok((await harnessDatabases()).some((n) => n.startsWith(`loff_${seen.scope}`)), "known survivor: the copy's scope was not swept while the survivor was live");
    process.stdout.write("CONTROL a known live process under a copy's scope: the restore and sweeps were held back, and the survivor is named\n");
  } finally {
    // The control's own cleanup. First the real process table must show nothing left under the copy's scope (the copy
    // and its suite child carry its lineage); only then are the modules put back and the scope swept. If a real
    // process survived, only the fake table is removed and the control fails with that survivor named.
    for (const root of roots) rmSync(root, { recursive: true, force: true });
    const real = seen.scope ? await endLineage(seen.scope) : { gone: true, left: [], unknown: [] };
    if (!real.gone) throw new Error(`known survivor: a real process under scope ${seen.scope} is not shown gone (${[...real.left.map((p) => `process ${p}`), ...real.unknown].join(", ")}); modules and databases left in place`);
    harnessFiles.forEach((f, i) => { if (!readFileSync(f).equals(originals[i])) writeFileSync(f, originals[i]); });
    if (seen.scope) await dropRunDatabases(seen.scope);
  }
  assert.deepEqual(harnessFiles.map(sha), before, "known survivor: the control put every built module back");
}

/**
 * Prerequisites, checked before any module is mutated or any database created: Linux with a readable procfs. Descendant
 * discovery reads /proc (its listing and /proc/self/stat), and without it every cleanup would fail closed; so a host
 * without it is refused at once, with a named error, instead of failing every control.
 */
function preflight() {
  const missing = [];
  if (process.platform !== "linux") missing.push(`Linux (this is ${process.platform})`);
  try { if (!readdirSync("/proc").some((n) => /^\d+$/.test(n))) missing.push("a /proc listing with processes"); } catch (error) { missing.push(`a listable /proc (${error?.code ?? error?.message})`); }
  try {
    const stat = readFileSync("/proc/self/stat", "utf8");
    if (!/^\d+$/.test(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? "")) missing.push("a /proc/self/stat with a start time");
  } catch (error) { missing.push(`a readable /proc/self/stat (${error?.code ?? error?.message})`); }
  if (missing.length) {
    process.stderr.write(`PREREQUISITE missing for the organization snapshots mutation harness: ${missing.join("; ")}. Nothing was mutated or created.\n`);
    process.exit(2);
  }
}

/**
 * Identity controls, on fake process tables with a signal recorder (no real signal is sent): a tracked descendant whose
 * pid is reused by an unrelated process after the first signal is dropped and never signalled again; one whose identity
 * becomes unreadable is unknown, so the scope is never reported gone.
 */
function identityControl() { return track(identityControlOnce()); }
async function identityControlOnce() {
  checkpoint();
  const own = readFileSync("/proc/self/stat", "utf8");
  const ownStart = BigInt(own.slice(own.lastIndexOf(")") + 2).split(" ")[19]);
  const statOf = (pid, start) => `${pid} (x) S 1 ${pid} ${pid} ${Array.from({ length: 15 }, () => "0").join(" ")} ${start} 0\n`;
  const uid = process.getuid?.() ?? 0;
  const table = (scope) => {
    const root = mkdtempSync(`${tmpdir()}/loff-proc-`);
    mkdirSync(`${root}/self`);
    writeFileSync(`${root}/self/stat`, statOf(process.pid, ownStart));
    mkdirSync(`${root}/4999998`);
    writeFileSync(`${root}/4999998/stat`, statOf(4999998, ownStart + 1n));
    writeFileSync(`${root}/4999998/status`, `Name:\tx\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
    writeFileSync(`${root}/4999998/environ`, `LOFF_MUT_LINEAGE=${scope}\0`);
    return root;
  };
  const reusedRoot = table("s0000000a");
  const unreadableRoot = table("s0000000b");
  try {
    const reusedSignals = [];
    const reused = await endLineage("s0000000a", reusedRoot, (pid) => {
      reusedSignals.push(pid);
      // The descendant ends and an unrelated process (no lineage, a later start) takes its pid.
      writeFileSync(`${reusedRoot}/4999998/stat`, statOf(4999998, ownStart + 99n));
      writeFileSync(`${reusedRoot}/4999998/environ`, "PATH=/usr/bin\0");
    });
    assert.deepEqual([reused.gone, reusedSignals], [true, [4999998]], "identity: a reused pid is dropped and signalled only once, before the reuse");
    const unreadable = await endLineage("s0000000b", unreadableRoot, () => {
      // The identity can no longer be read (a directory where the stat was: EISDIR).
      rmSync(`${unreadableRoot}/4999998/stat`, { force: true });
      mkdirSync(`${unreadableRoot}/4999998/stat`, { recursive: true });
    });
    assert.equal(unreadable.gone, false, "identity: an unreadable identity is never gone");
    assert.ok(unreadable.unknown.some((u) => /^process 4999998(: its identity)? cannot be checked/.test(u)), `identity: the unreadable process is named\n${unreadable.unknown.join("\n")}`);
  } finally {
    rmSync(reusedRoot, { recursive: true, force: true });
    rmSync(unreadableRoot, { recursive: true, force: true });
  }
  process.stdout.write("CONTROL process identity: a reused pid is never signalled again, and an unreadable identity blocks the cleanup\n");
}

/**
 * Forged-ownership controls: a copy relays an OWNED record for group 4999997 (above any pid_max) whose RETIRED never
 * arrives, with the leader start time 12345. The owner reads a fake process table and signals through a recorder only.
 * Where 4999997's leader now has another start time (the id was reused), the owner drops the group and never signals
 * it; where its identity cannot be read, it never signals it either and fails closed with the group named.
 */
async function forgedOwnershipControl() {
  checkpoint();
  const own = readFileSync("/proc/self/stat", "utf8");
  const ownStart = BigInt(own.slice(own.lastIndexOf(")") + 2).split(" ")[19]);
  const statOf = (pid, start) => `${pid} (x) S 1 ${pid} ${pid} ${Array.from({ length: 15 }, () => "0").join(" ")} ${start} 0\n`;
  const roots = [];
  const table = (unreadable) => () => {
    const root = mkdtempSync(`${tmpdir()}/loff-proc-`);
    roots.push(root);
    mkdirSync(`${root}/self`);
    writeFileSync(`${root}/self/stat`, statOf(process.pid, ownStart));
    if (unreadable) mkdirSync(`${root}/4999997/stat`, { recursive: true });
    else { mkdirSync(`${root}/4999997`); writeFileSync(`${root}/4999997/stat`, statOf(4999997, 99999)); }
    return root;
  };
  const forge = { LOFF_MUT_INTERRUPT: "forgeowned", LOFF_MUT_FORGE: "OWNED 4999997 s0000000c 12345" };
  const before = harnessFiles.map(sha);
  try {
    const reusedSignals = [];
    const reused = await ownedHarness(forge, { procRoot: table(false), groupSignal: (g) => reusedSignals.push(g) });
    assert.ok(reused.owned.some(([g, { start }]) => g === 4999997 && start === "12345"), `forged ownership: the relayed record arrived\n${reused.stdout}${reused.stderr}`);
    assert.deepEqual(reusedSignals, [], "forged ownership: a group whose leader is now another process is never signalled");
    const unknownSignals = [];
    await assert.rejects(ownedHarness(forge, { procRoot: table(true), groupSignal: (g) => unknownSignals.push(g) }), (error) => {
      expectedRejection(error);
      assert.ok(error instanceof CleanupError, `forged ownership: a cleanup failure is raised, not ${error}`);
      // The same unreadable entry also makes the lineage scan unavailable: both are fail-closed failures, nothing else.
      assert.deepEqual(error.failures.filter((f) => !/^descendant discovery under scope s[0-9a-f]{8} is unavailable: process 4999997 cannot be checked \(EISDIR\)$/.test(f)),
        ["ownership of owned process groups 4999997 cannot be checked; no signal is sent to them while it cannot be"], "forged ownership: the unverifiable group is named, and nothing else fails");
      return true;
    });
    assert.deepEqual(unknownSignals, [], "forged ownership: a group whose ownership cannot be checked is never signalled");
    assert.deepEqual(harnessFiles.map(sha), before, "forged ownership: every built module is byte-identical to before");
  } finally { for (const root of roots) rmSync(root, { recursive: true, force: true }); }
  process.stdout.write("CONTROL a relayed group never retired: a reused id is never signalled, and an unverifiable one fails closed unsignalled\n");
}

/**
 * Live-group controls on a real process: a detached Node timer (its own group G, signalled only by this control's own
 * cleanup) is relayed by a copy as an OWNED group that never retires. The owner reads a fake process table and signals
 * through a recorder, so the kernel never sees a harness signal for G. Where G's leader identity turns unreadable after
 * the first signal, and where G's leader is gone from the table while G still has a live member, the owner keeps G as a
 * known survivor: the failure names it, and restore and sweeps are held back.
 */
function liveGroupControl() { return track(liveGroupControlOnce()); }
async function liveGroupControlOnce() {
  checkpoint();
  const originals = harnessFiles.map((f) => readFileSync(f));
  const before = harnessFiles.map(sha);
  const own = readFileSync("/proc/self/stat", "utf8");
  const ownStart = BigInt(own.slice(own.lastIndexOf(")") + 2).split(" ")[19]);
  const statOf = (pid, start) => `${pid} (x) S 1 ${pid} ${pid} ${Array.from({ length: 15 }, () => "0").join(" ")} ${start} 0\n`;
  // The sleeper is this Node binary with a timer (no external `sleep` needed); its pid is used only once it has started.
  const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], { detached: true, stdio: "ignore" });
  const started = await new Promise((resolve) => { sleeper.once("spawn", () => resolve(true)); sleeper.once("error", () => resolve(false)); });
  const g = sleeper.pid;
  const start = String(ownStart + 1n);
  const roots = [];
  // Both copies' seen objects outlive the try: the finally collects every scope a copy acquired, even when its
  // assertion failed.
  const unknownSeen = {};
  const goneSeen = {};
  const lateSeen = {};
  let lateGroup;
  const discovery = /^descendant discovery under scope s[0-9a-f]{8} is unavailable: process \d+(: its identity)? cannot be checked \(EISDIR\)(, process \d+(: its identity)? cannot be checked \(EISDIR\))*$/;
  try {
    assert.ok(started && Number.isInteger(g) && groupState(g) === "alive", "live group: the sleeper started and its group is running");
    const forge = { LOFF_MUT_INTERRUPT: "forgeowned", LOFF_MUT_FORGE: `OWNED ${g} s0000000d ${start}` };
    // Unreadable after the first signal: the recorder replaces the leader's stat with a directory (EISDIR).
    const unknownSignals = [];
    await assert.rejects(ownedHarness(forge, {
      procRoot: () => {
        const root = mkdtempSync(`${tmpdir()}/loff-proc-`);
        roots.push(root);
        mkdirSync(`${root}/self`);
        writeFileSync(`${root}/self/stat`, statOf(process.pid, ownStart));
        mkdirSync(`${root}/${g}`);
        writeFileSync(`${root}/${g}/stat`, statOf(g, start));
        // The relayed group's one member carries the owned copy's token (its scope in the lineage).
        writeFileSync(`${root}/${g}/environ`, "LOFF_MUT_LINEAGE=s0000000d\0");
        return root;
      },
      groupSignal: (pgid) => {
        unknownSignals.push(pgid);
        const root = roots.at(-1);
        rmSync(`${root}/${pgid}/stat`, { force: true });
        mkdirSync(`${root}/${pgid}/stat`, { recursive: true });
      },
    }, unknownSeen), (error) => {
      expectedRejection(error);
      assert.ok(error instanceof CleanupError, `live group, unreadable: a cleanup failure is raised, not ${error}`);
      assert.deepEqual(error.failures.filter((f) => !discovery.test(f)), [
        `ownership of owned process groups ${g} cannot be checked; no signal is sent to them while it cannot be`,
        `known live processes under scope ${unknownSeen.scope} after SIGKILL: process group ${g} of unknown ownership; restore and sweeps held back`,
      ], "live group, unreadable: the live group is kept as a survivor of unknown ownership, with the hold");
      return true;
    });
    assert.deepEqual(unknownSignals, [g], "live group, unreadable: signalled once while its identity matched, never after");
    assert.equal(groupState(g), "alive", "live group, unreadable: the sleeper was never really signalled");
    // Leader gone, member live: the fake table has no entry for G, while the real G still runs.
    const goneSignals = [];
    await assert.rejects(ownedHarness(forge, {
      procRoot: () => {
        const root = mkdtempSync(`${tmpdir()}/loff-proc-`);
        roots.push(root);
        mkdirSync(`${root}/self`);
        writeFileSync(`${root}/self/stat`, statOf(process.pid, ownStart));
        return root;
      },
      groupSignal: (pgid) => goneSignals.push(pgid),
    }, goneSeen), (error) => {
      expectedRejection(error);
      assert.ok(error instanceof CleanupError, `live group, leader gone: a cleanup failure is raised, not ${error}`);
      assert.deepEqual(error.failures, [
        `known live processes under scope ${goneSeen.scope} after SIGKILL: owned process group ${g} (its leader is gone, live members remain); restore and sweeps held back`,
      ], "live group, leader gone: the group with live members is kept as a survivor, with the hold, and nothing else fails");
      return true;
    });
    assert.deepEqual(goneSignals, [], "live group, leader gone: the group is never signalled");
    assert.equal(groupState(g), "alive", "live group, leader gone: the sleeper was never really signalled");
    // Leader gone, members still exiting: the fake table has no leader, and the real group ends 300 ms after the owner
    // starts judging it (as members killed by lineage are reaped late on a loaded runner). The bounded wait sees the group
    // go, so nothing is named and nothing is held back.
    const late = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], { detached: true, stdio: "ignore" });
    lateGroup = await new Promise((resolve) => { late.once("spawn", () => resolve(late.pid)); late.once("error", () => resolve(undefined)); });
    assert.ok(Number.isInteger(lateGroup) && groupState(lateGroup) === "alive", "late exit: the second sleeper started");
    const lateForge = Object.fromEntries(Object.entries(forge).map(([k, v]) => [k, v.replace(`OWNED ${g} `, `OWNED ${lateGroup} `)]));
    const lateSignals = [];
    let lateTimer;
    try {
      await ownedHarness(lateForge, {
        procRoot: () => {
          const root = mkdtempSync(`${tmpdir()}/loff-proc-`);
          roots.push(root);
          mkdirSync(`${root}/self`);
          writeFileSync(`${root}/self/stat`, statOf(process.pid, ownStart));
          lateTimer = setTimeout(() => { try { process.kill(-lateGroup, "SIGKILL"); } catch { /* already gone */ } }, 300);
          return root;
        },
        groupSignal: (pgid) => lateSignals.push(pgid),
      }, lateSeen);
    } finally { clearTimeout(lateTimer); }
    assert.deepEqual(lateSignals, [], "late exit: the group is never signalled by the owner");
    assert.equal(groupState(lateGroup), "gone", "late exit: the group did end within the wait");
    process.stdout.write("CONTROL a relayed group still live: an unreadable identity or a gone leader keeps it a survivor, and restore and sweeps are held back; members that end within the wait are not\n");
  } finally {
    // The control's own cleanup: end the sleeper (its own group, by the pid this control spawned), confirm each copy's
    // lineage is gone on the real process table, and only then put modules back and sweep the copies' scopes.
    const scopes = [unknownSeen.scope, goneSeen.scope, lateSeen.scope].filter(Boolean);
    if (Number.isInteger(lateGroup)) {
      try { process.kill(-lateGroup, "SIGKILL"); } catch { /* already gone */ }
      for (let i = 0; i < 200 && groupAlive(lateGroup); i++) await sleep(25);
    }
    if (started && Number.isInteger(g)) {
      try { process.kill(-g, "SIGKILL"); } catch { /* already gone */ }
      for (let i = 0; i < 200 && groupAlive(g); i++) await sleep(25);
    }
    for (const root of roots) rmSync(root, { recursive: true, force: true });
    const left = [];
    if (started && Number.isInteger(g) && groupAlive(g)) left.push(`process group ${g} (${groupState(g)})`);
    for (const scope of scopes) {
      const real = await endLineage(scope);
      if (!real.gone) left.push(...real.left.map((p) => `process ${p}`), ...real.unknown);
    }
    if (left.length) throw new Error(`live group: real processes are not shown gone (${left.join(", ")}); modules and databases left in place`);
    harnessFiles.forEach((f, i) => { if (!readFileSync(f).equals(originals[i])) writeFileSync(f, originals[i]); });
    for (const scope of scopes) await dropRunDatabases(scope);
  }
  assert.deepEqual(harnessFiles.map(sha), before, "live group: the control put every built module back");
}

/**
 * Record-window controls: a kill that lands after a CREATE committed and before the run recorded it would leave a
 * database the sweep must refuse. The suite is held in that window (LEGACY_OFFERS_RECORD_DELAY_MS), and the run is
 * killed there: by this harness's own suite-child kill (its timeout path), and by an owner killing a copy. Each kill must
 * first let the run write the record (quiesceGroup), so the sweep is clean. Whether the suite's own teardown dropped the
 * held database in the moment it ran, or the sweep did, it is gone.
 */
async function runRecordWindowControl() {
  process.env.LEGACY_OFFERS_RECORD_DELAY_MS = "1500";
  let result;
  try { result = await run("OFFERS_BASELINE", { killInWindow: true }); } finally { delete process.env.LEGACY_OFFERS_RECORD_DELAY_MS; }
  // run() did not throw, so its sweep was clean and its quiesce succeeded: the held database was recorded before the kill.
  assert.ok(result.held.length > 0, "a suite child's record window: it was killed with a committed CREATE not yet recorded");
  assert.equal(result.signal, "SIGKILL", "a suite child's record window: the child was killed");
  assert.deepEqual((await harnessDatabases()).filter((n) => result.held.includes(n)), [], "a suite child's record window: the held database is gone");
  process.stdout.write("CONTROL a suite child killed between a CREATE's commit and its record: it recorded it first, and its sweep was clean\n");
}
async function recordWindowControl() {
  const before = harnessFiles.map(sha);
  const child = await ownedHarness({ LOFF_MUT_INTERRUPT: "none", LEGACY_OFFERS_RECORD_DELAY_MS: "1500" }, { killInWindow: true });
  assert.deepEqual([child.timedOut, child.signal, child.killReason], [true, "SIGKILL", "record-window"], `the record window: the copy was killed by its owner there\n${child.stdout}${child.stderr}`);
  // The cleanup did not fail (ownedHarness would have thrown): each held database was recorded before the kill.
  assert.ok(child.windowHeld.length > 0, "the record window: the owner killed with a committed CREATE not yet recorded");
  assert.deepEqual((await harnessDatabases()).filter((n) => child.windowHeld.includes(n)), [], "the record window: the held database is gone");
  assert.deepEqual(harnessFiles.map(sha), before, "the record window: every built module is byte-identical to before");
  assert.deepEqual((await harnessDatabases()).filter((n) => n.startsWith(`loff_${child.scope}`)), [], "the record window: nothing is left under the copy's scope");
  process.stdout.write(`CONTROL a copy killed between a CREATE's commit and its record: the owner let it record it first, and the cleanup was clean (${child.leftAtEnd.length} swept by the owner)\n`);
}
/**
 * Late-probe control: the owner's quiesce of a copy it kills mid-suite has a short deadline (300 ms), and each of its
 * probes answers only after 1.5 s, so the deadline passes with a probe pending. The quiesce must settle at its deadline,
 * reported as a cleanup failure, and send no signal from the moment the kill starts, even when that probe answers later.
 * The owner still kills, reaps, restores and sweeps.
 */
async function lateProbeControl() {
  const before = harnessFiles.map(sha);
  const control = { deadlineMs: 300, probeDelayMs: 1_500, signals: [] };
  const seen = {};
  pending.quiesceControl = control;
  let error;
  try { error = await ownedHarness({ LOFF_MUT_INTERRUPT: "none" }, { killMidSuite: true }, seen).then(() => undefined, (e) => expectedRejection(e)); }
  finally { pending.quiesceControl = undefined; }
  // Long enough for the pending probe to answer, and for any round after it to have sent its signals.
  await sleep(3_000);
  assert.ok(error instanceof CleanupError, `the late probe: the owner reports the quiesce that passed its deadline (${error})`);
  assert.ok(error.failures.includes(`quiesce of copy scope ${seen.scope} before its kill: it did not finish within its 300 ms deadline`), `the late probe: the failure names the quiesce's deadline\n${error.failures.join("\n")}`);
  assert.ok(control.killedAt !== undefined, "the late probe: the owner went on to the kill");
  assert.deepEqual(control.signals.filter((s) => s.at >= control.killedAt), [], "the late probe: no signal is sent once the kill starts");
  assert.ok(control.signals.length > 0 && control.signals.every((s) => s.signal === "SIGSTOP"), "the late probe: the only signals are the stops before the first probe");
  assert.deepEqual(lineageProcesses(seen.scope).found, [], "the late probe: nothing is left running under the copy's scope");
  assert.deepEqual(harnessFiles.map(sha), before, "the late probe: every built module is byte-identical to before");
  assert.deepEqual((await harnessDatabases()).filter((n) => n.startsWith(`loff_${seen.scope}`)), [], "the late probe: nothing is left under the copy's scope");
  process.stdout.write("CONTROL a quiesce whose probe answers after its deadline: it settled at the deadline, sent nothing after the kill began, and the owner still cleaned up\n");
}
/** A sleeping process group for the quiesce self-checks, owned by this harness: a stop ends it, and it is reaped after. */
function spawnSleeper() {
  const sleeper = spawn(process.execPath, ["-e", "setInterval(() => undefined, 1000)"], { detached: true, stdio: "ignore" });
  if (sleeper.pid !== undefined) {
    pending.sleepers.add(sleeper.pid);
    sleeper.once("exit", () => pending.sleepers.delete(sleeper.pid));
  }
  return sleeper;
}
async function quiesceSelfChecks() {
  checkpoint();
  const seen = await checkQuiesceDeadline(spawnSleeper);
  process.stdout.write(`CONTROL quiesceGroup past its deadline: settled in ${seen.settledMs} ms, ${seen.signals} signal sent (the first stop), none after\n`);
  checkpoint();
  const near = await checkQuiesceResumeNearDeadline(spawnSleeper);
  process.stdout.write(`CONTROL quiesceGroup near its deadline: no resume it could not stop again in time, the group left stopped (${near.states.join(", ")})\n`);
  // Each check killed its sleeper; it is reaped (its exit seen) before the harness goes on.
  for (let i = 0; i < 200 && pending.sleepers.size; i++) await sleep(25);
  assert.equal(pending.sleepers.size, 0, "the quiesce self-checks: every sleeper is gone");
}

/**
 * Exit-before-close controls: a suite child that starts a detached grandchild sharing its stdout and stderr, then ends,
 * so Node reports its `exit` long before its `close`. The child is retired at the exit: from then on nothing may signal
 * its pid. Two ways in:
 * - the timer: the child exits before its timeout, and the timeout would fire while the pipes are still open;
 * - an in-flight quiesce: the timeout starts a quiesce whose probes answer only after 1.5 s, the child then dies (an
 *   outside SIGKILL, as the kernel's OOM killer would) while a probe is pending, and the quiesce ends long before the
 *   pipes close.
 * In both, no signal (the quiesce's or the final SIGKILL) may reach the pid after its exit, and the close, when it
 * comes, still collects the output.
 */
async function exitBeforeCloseControl() {
  checkpoint();
  const child = (holdMs, exitMs) => ["-e", `const { spawn } = require("node:child_process"); const g = spawn(process.execPath, ["-e", "setTimeout(() => {}, ${holdMs})"], { detached: true, stdio: ["ignore", "inherit", "inherit"] }); g.unref(); process.stdout.write("GRANDCHILD " + g.pid + "\\n"); setTimeout(() => process.exit(0), ${exitMs});`];
  const env = { ...process.env };
  // The timer: the child exits at 100 ms, its 400 ms timeout would fire while the grandchild holds the pipes (2.5 s).
  {
    const control = { signals: [], kills: [] };
    pending.quiesceControl = control;
    let exitAt, result;
    try { result = await suiteChild(newRun(), child(2_500, 100), env, 400, false, (at) => { exitAt = at; }); }
    finally { pending.quiesceControl = undefined; }
    assert.ok(exitAt !== undefined, "exit before close, timer: the child's exit was seen");
    assert.match(result.stdout, /^GRANDCHILD \d+$/m, "exit before close, timer: the close still collected the output");
    assert.deepEqual([result.error, result.status, result.unclosed], [undefined, 0, false], "exit before close, timer: the timeout never fired after the exit");
    assert.deepEqual([control.signals, control.kills], [[], []], "exit before close, timer: nothing was sent to the child's pid");
  }
  // An in-flight quiesce: the 500 ms timeout starts it (SIGSTOP, after the grandchild has started), the child is killed
  // from outside at 800 ms while the
  // quiesce's probe is pending, and the grandchild holds the pipes for 12 s, past the quiesce's end.
  {
    const control = { deadlineMs: 10_000, probeDelayMs: 1_500, signals: [], kills: [] };
    pending.quiesceControl = control;
    let exitAt, result, outside;
    try {
      const running = suiteChild(newRun(), child(12_000, 60_000), env, 500, false, (at) => { exitAt = at; });
      // The child is still unreaped (stopped by the quiesce), so its pid is still its own.
      outside = setTimeout(() => { for (const pid of pending.children.keys()) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } } }, 800);
      result = await running;
    } finally { clearTimeout(outside); pending.quiesceControl = undefined; }
    assert.ok(exitAt !== undefined, "exit before close, in-flight quiesce: the child's exit was seen");
    assert.ok(control.killedAt !== undefined && control.killedAt > exitAt + 1_000, "exit before close, in-flight quiesce: the quiesce was still running well after the exit");
    assert.deepEqual(control.signals.filter((x) => x.at >= exitAt), [], "exit before close, in-flight quiesce: the quiesce sent nothing after the exit");
    assert.deepEqual(control.kills, [], "exit before close, in-flight quiesce: no final SIGKILL went to the released pid");
    assert.deepEqual([result.signal, result.unclosed], ["SIGKILL", false], "exit before close, in-flight quiesce: the outside kill ended the child, and the close still came");
    assert.match(result.stdout, /^GRANDCHILD \d+$/m, "exit before close, in-flight quiesce: the close still collected the output");
  }
  process.stdout.write("CONTROL a suite child that exits long before its pipes close: retired at the exit, so neither its timer nor an in-flight quiesce signalled its pid afterwards\n");
}
/**
 * Owner-token control: a relayed group is signalled only when every live member carries the owned copy's token (its
 * scope in LOFF_MUT_LINEAGE). On a fake process table, with the leader's identity matching each time: all members carry
 * it (signalled), one member does not (foreign, not signalled), a member's environment cannot be read (unknown, not
 * signalled), and no scope is known (unknown, not signalled).
 */
function memberTokenControl() {
  const statOf = (pid, pgrp, start) => `${pid} (x) S 1 ${pgrp} ${pgrp} ${Array.from({ length: 15 }, () => "0").join(" ")} ${start} 0\n`;
  const root = mkdtempSync(`${tmpdir()}/loff-proc-`);
  try {
    const leader = 4999990, member = 4999991, other = 4999992, scope = "s0000000f";
    const proc = (pid, pgrp, environ) => { mkdirSync(`${root}/${pid}`, { recursive: true }); writeFileSync(`${root}/${pid}/stat`, statOf(pid, pgrp, 777)); if (environ !== undefined) writeFileSync(`${root}/${pid}/environ`, environ); };
    proc(leader, leader, `LOFF_MUT_LINEAGE=s00000001 ${scope}\0`);
    proc(member, leader, `LOFF_MUT_LINEAGE=s00000001 ${scope}\0`);
    proc(other, other, "PATH=/usr/bin\0"); // another group's process, not a member
    const signals = [];
    const record = (g) => signals.push(g);
    assert.equal(signalOwnedGroup(leader, "777", root, record, scope), "signalled", "owner token: every member carries it, so the group is signalled");
    writeFileSync(`${root}/${member}/environ`, "LOFF_MUT_LINEAGE=s00000001\0");
    assert.equal(signalOwnedGroup(leader, "777", root, record, scope), "foreign", "owner token: a member without it makes the group foreign");
    rmSync(`${root}/${member}/environ`); mkdirSync(`${root}/${member}/environ`);
    assert.equal(signalOwnedGroup(leader, "777", root, record, scope), "unknown", "owner token: a member whose environment cannot be read makes the group unknown");
    assert.equal(signalOwnedGroup(leader, "777", root, record, undefined), "unknown", "owner token: with no scope known, nothing is signalled");
    assert.deepEqual(signals, [leader], "owner token: only the group whose every member carries the token was signalled, once");
    // A copy's own group after its leader has exited: signalled only when every live member carries the copy's token.
    const saved = [];
    const save = (g) => saved.push(g);
    rmSync(`${root}/${leader}`, { recursive: true }); // the leader has exited and been reaped; one member lives on
    rmSync(`${root}/${member}/environ`, { recursive: true }); writeFileSync(`${root}/${member}/environ`, "LOFF_MUT_LINEAGE=s00000001\0");
    assert.equal(endSavedGroup(leader, true, scope, root, save), "foreign", "owner token: after the leader's exit, a member without the token holds the saved group's kill");
    writeFileSync(`${root}/${member}/environ`, `LOFF_MUT_LINEAGE=s00000001 ${scope}\0`);
    assert.equal(endSavedGroup(leader, true, scope, root, save), "signalled", "owner token: after the leader's exit, the saved group is signalled when every member carries the token");
    rmSync(`${root}/${member}`, { recursive: true });
    assert.equal(endSavedGroup(leader, true, scope, root, save), "gone", "owner token: after the leader's exit, an empty saved group is not signalled");
    assert.equal(endSavedGroup(leader, false, undefined, root, save), "signalled", "owner token: an unreaped leader's own group is signalled as before");
    assert.deepEqual(saved, [leader, leader], "owner token: the saved group was signalled only with every member's token or a live leader");
  } finally { rmSync(root, { recursive: true, force: true }); }
  process.stdout.write("CONTROL a relayed group is signalled only when every live member carries the owned copy's token: a foreign or unreadable member, or no known scope, sends nothing, and so does a saved group whose leader has exited unless every member carries it\n");
}

async function main() {
preflight();
if (INTERRUPT) {
  assert.ok(["write", "create", "inflight", "child", "expected", "stopclose", "nested", "spawnwindow", "reservekill", "forgeowned", "none"].includes(INTERRUPT), `LOFF_MUT_INTERRUPT must be write, create, inflight, child, expected, stopclose, nested, spawnwindow, reservekill, forgeowned or none, not ${INTERRUPT}`);
  if (INTERRUPT === "create" || INTERRUPT === "inflight") await inFlightControl({}, {});
  else if (INTERRUPT === "forgeowned") {
    // This copy relays an OWNED record for a group whose RETIRED never comes (LOFF_MUT_FORGE), beside a real nested
    // copy, then ends cleanly.
    await ownedHarness({ LOFF_MUT_INTERRUPT: "write" }, { forgeOwned: process.env.LOFF_MUT_FORGE }, {});
    process.exit(0);
  } else if (INTERRUPT === "reservekill") {
    // This copy reserves a nested scope and is killed by SIGKILL at once, before anything is spawned under it.
    await ownedHarness({ LOFF_MUT_INTERRUPT: "none" }, { killAfterReserve: true }, {});
  } else if (INTERRUPT === "spawnwindow") {
    // A nested copy that lingers, and this copy stops right after spawning it, before it reports the nested group.
    await ownedHarness({ LOFF_MUT_INTERRUPT: "none", LOFF_MUT_LINGER: "1" }, { holdAfterSpawn: true }, {}).catch(() => {});
    await sleep(60_000);
  } else if (INTERRUPT === "nested") {
    // A nested copy that runs its first mutant and lingers; this copy waits on it, until its owner kills this copy.
    await ownedHarness({ LOFF_MUT_INTERRUPT: "none", LOFF_MUT_LINGER: "1" }, {}, {}).catch(() => {});
    await sleep(60_000);
  } else if (INTERRUPT === "stopclose") {
    // A nested copy whose close never comes, then a stop: the stop must reach the 5 s post-kill bound, not the run's
    // 10-minute deadline, and report the unclosed copy as a failed shutdown.
    const seen = {};
    const nested = ownedHarness({ LOFF_MUT_INTERRUPT: "none", LOFF_MUT_LINGER: "1" }, { closeStalls: true }, seen);
    process.stdout.write(`NESTED ${seen.scope}\n`);
    await sleep(1_500);
    process.kill(process.pid, "SIGTERM");
    await nested.catch(() => {});
    await sleep(60_000);
  } else if (INTERRUPT === "expected") {
    // A control's expected, asserted rejection first; a signal after it must still find a clean stop (exit 143).
    await assert.rejects(inFlightControl({ failAfterObserve: true }, {}), (error) => /control: injected failure after the CREATE was seen in flight/.test(String(expectedRejection(error))));
    interruptAt("expected");
    await sleep(60_000);
  }
  else {
    const [, , pattern, file, from, to] = mutations[0];
    await mutate(file, from, to, () => run(pattern));
    // The stalled-probe control's copy outlives its owner's deadline.
    if (process.env.LOFF_MUT_LINGER) await sleep(60_000);
  }
  throw new Error(`the run was not interrupted at ${INTERRUPT}`);
}
const passed = {};
await inFlightControl({}, passed);
await assertNothingLeft(passed, "control");
process.stdout.write("CONTROL a child killed during its CREATE DATABASE leaves no database\n");
// The failure path: the control first sees the real CREATE in flight, then fails on purpose. It must still confirm the
// child's exit, sweep its run and drop its template.
const failed = {};
await assert.rejects(inFlightControl({ failAfterObserve: true }, failed), (error) => /control: injected failure after the CREATE was seen in flight/.test(String(expectedRejection(error))), "failed control: it fails where injected");
assert.equal(failed.observed, true, "failed control: the real CREATE was in flight before the failure");
await assertNothingLeft(failed, "failed control");
process.stdout.write("CONTROL a control that fails after seeing the CREATE in flight leaves no child, database, connection or template\n");

const baseline = await run();
assert.deepEqual([baseline.error, baseline.signal, baseline.status], [undefined, null, 0], `the unmutated suite passes\n${baseline.stdout}${baseline.stderr}`);
assert.match(baseline.stdout, new RegExp(`^# pass ${JOURNEYS.length}$`, "m"));
// Each journey passes on its own, unmutated, so no mutant is counted as killed for state an earlier journey left behind.
for (const journey of JOURNEYS) {
  const alone = await run(journey);
  assert.deepEqual([alone.error, alone.signal, alone.status], [undefined, null, 0], `${journey} passes alone\n${alone.stdout}${alone.stderr}`);
  assert.match(alone.stdout, /^# pass 1$/m, `${journey} runs exactly one test alone`);
  process.stdout.write(`ALONE ${journey} passes on its own\n`);
}
// Harness check: a suite whose setup fails (before() throws) fails the named test as a hook failure. That must not
// count as a kill.
const control = await mutate(suiteUrl, 'assert.ok(URL, "DATABASE_URL is required for the legacy offer journeys");', 'throw new Error("control: setup fails");', () => run("OFFERS_BASELINE"));
assert.notEqual(control.status, 0, "the broken setup fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken setup is reported as a hook failure");
assert.notEqual(verdict(control, "OFFERS_BASELINE", BASELINE_STEP), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing setup is not counted: ${verdict(control, "OFFERS_BASELINE", BASELINE_STEP).split("\n")[0]}\n`);

// Interruption controls: a signal just before the mutant is written, just before the in-flight control's CREATE DATABASE,
// and just before a suite child starts.
for (const point of ["write", "create", "inflight", "child", "expected"]) await interruptionControl(point);
// Timeout-path control: a copy killed with its suite mid-journey is cleaned up by its owner.
await timeoutControl();
// Ownership controls: another worker's names survive an owner's cleanup, and a failed observation still cleans up.
await unrelatedControl();
// Ownership control: a sweep drops only what its run's ledger records, and leaves an unrecorded database under its own prefix.
await ownershipControl();
await observeFailureControl();
await stalledProbeControl();
await stalledCloseControl();
await stalledCloseOnStopControl();
await nestedCopyControl();
await spawnWindowControl();
await reservationDeliveredControl();
await discoveryFailsClosedControl();
await knownSurvivorControl();
await identityControl();
await forgedOwnershipControl();
await liveGroupControl();
await failedInventoryControl();
// Record-window controls: a kill between a CREATE's commit and its record still ends with a clean sweep, for this
// harness's own suite child (its timeout path) and for a copy its owner kills.
await runRecordWindowControl();
await recordWindowControl();
// Failed-spawn control: the suite child cannot be spawned at all (no such executable), with the record-window watch on.
// It calls suiteChild directly, so it covers the child and its watch settling, not runOnce's sweep (a child that never
// started makes nothing to sweep). The child must settle well within a bound, with the original spawn error, and its watch must stop and close its client
// rather than loop on a child that never had an exit.
{
  const token = newRun();
  pending.spawnPath = "/nonexistent/harness-node";
  const started = Date.now();
  let result;
  try { result = await Promise.race([suiteChild(token, [], runEnv(token), 20_000, true), new Promise((r) => setTimeout(r, 10_000, "unsettled").unref())]); }
  finally { delete pending.spawnPath; }
  assert.notEqual(result, "unsettled", "a failed spawn: the run settles within 10 s, with its record-window watch on");
  assert.equal(result.error?.code, "ENOENT", "a failed spawn: the run returns the original spawn error");
  assert.deepEqual([result.watchFailure, result.held, result.quiesceError], [undefined, [], undefined], "a failed spawn: the watch stopped cleanly, held nothing, and nothing was killed");
  process.stdout.write(`CONTROL a suite child that cannot be spawned settles with its spawn error, its watch stopped (${Date.now() - started} ms)\n`);
}
// Watch-failure control: the record-window watch fails at once (LOFF_MUT_FAIL_WATCH) while the run itself completes
// normally, with no stop. The run must still fail, naming the watch, through its own cleanup and not only a stop's.
{
  process.env.LOFF_MUT_FAIL_WATCH = "1";
  let error;
  // Once a stop is under way the rejection stays tracked (the stop reports it) and nothing below is asserted.
  try { error = await run(JOURNEYS[0], { killInWindow: true }).then(() => undefined, (e) => (pending.stopping ? e : expectedRejection(e))); }
  finally { delete process.env.LOFF_MUT_FAIL_WATCH; }
  if (!pending.stopping) {
    assert.ok(error instanceof CleanupError, `the watch failure: the run fails with a cleanup error (${error})`);
    assert.deepEqual(error.failures.map((f) => f.replace(/run \S+:/, "run <token>:")), ["the record-window watch of run <token>: control: the record-window watch fails"],
      "the watch failure: the cleanup names the watch, and nothing else failed");
    assert.deepEqual([error.result?.status, error.result?.signal, error.result?.error], [0, null, undefined], "the watch failure: the child itself completed normally (exit 0, no signal, no error)");
    assert.equal(pending.failures.some((f) => f.includes("record-window watch")), false, "the watch failure is the run's, not left for a stop to find");
    process.stdout.write("CONTROL a record-window watch that fails on a normally completing run fails that run, named by its cleanup\n");
  }
}
// The quiesce's deadline itself, on a real process group with a probe that answers late: it settles at the deadline
// and sends nothing after it; and it never resumes a group it could not stop again in time.
await track(quiesceSelfChecks());
// Late-probe control: a quiesce past its deadline sends nothing once the kill starts.
await lateProbeControl();
// Exit-before-close control: a suite child retired at its exit is never signalled while its pipes stay open.
await track(exitBeforeCloseControl());
// Owner-token control: a relayed group, and a copy's saved group after its leader's exit, are signalled only when every
// live member carries the copy's token.
memberTokenControl();
// Cleanup-failure control: the run's sweep fails during an interruption. The stop must be reported as failed (exit 1, a
// line naming the failed sweep), never as a clean interruption.
{
  const before = harnessFiles.map(sha);
  const child = await ownedHarness({ LOFF_MUT_INTERRUPT: "child", LOFF_MUT_FAIL_SWEEP: "1" });
  const started = /^CHILD (s[0-9a-f]{11}) starts$/m.exec(child.stdout)?.[1];
  assert.deepEqual([child.timedOut, child.signal, child.status], [false, null, 1], `a failed sweep: exits 1, not 143\n${child.stdout}${child.stderr}`);
  assert.match(child.stdout, /^SIGNAL SIGTERM acknowledged: stopping$/m, "a failed sweep: the signal is acknowledged");
  assert.doesNotMatch(child.stdout, /^CLEANUP verified/m, "a failed sweep: the cleanup is not reported as verified");
  assert.match(child.stdout, new RegExp(`^CLEANUP FAILED after SIGTERM: sweep of run ${started}: control: the sweep fails$`, "m"),
    "a failed sweep: the line names the run whose sweep failed");
  assert.deepEqual(child.mutatedAtEnd, [], "a failed sweep: the copy itself restored the built modules");
  assert.deepEqual(harnessFiles.map(sha), before, "a failed sweep: the built modules are byte-identical to before");
  process.stdout.write("CONTROL a sweep that fails during an interruption is reported as failed (exit 1), not as clean\n");
}

for (const [name, expected, pattern, file, from, to] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}: ${expected}\n`);
}
const restored = await run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
process.stdout.write(`${mutations.length}/${mutations.length} legacy offer mutations killed\n`);
}
main().catch((error) => {
  // Once stopping, the handler owns the exit; any other failure is the harness's own.
  if (pending.stopping) return;
  console.error(error);
  process.exit(1);
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { principalAuditRef, PostgresAuthzStore, PostgresLoginStore, runMigrations } from "@studenthub/db";
import { BANK_DETAILS_OPERATION } from "@studenthub/db/profile";
import { DEFAULT_OPERATOR_ORG_IDS } from "@studenthub/organizations";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const OPERATOR_ORG = DEFAULT_OPERATOR_ORG_IDS[0]!;
const ORIGIN = "https://studenthub-bank-acceptance.test.invalid";
const FOREIGN = "https://foreign.test.invalid";
const HTML = { accept: "text/html" };
const KW = withCheckDigits("KW", 30, "CBKU".padEnd(26, "1"));
const GB = withCheckDigits("GB", 22, "WEST".padEnd(18, "2"));
let pool: pg.Pool;
let authz: PostgresAuthzStore;
let rootAdmin: string;

before(async () => {
  if (!DATABASE_URL) throw new Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: DATABASE_URL });
  await runMigrations(pool);
  authz = new PostgresAuthzStore(pool);
  const held = (await pool.query<{ principal_id: string; scope: string }>(
    "SELECT principal_id,scope FROM grants WHERE org_id=$1 AND role='admin' LIMIT 1", [OPERATOR_ORG],
  )).rows[0];
  if (held && held.scope !== "subtree") throw new Error(`root admin grant has scope ${held.scope}; expected subtree`);
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES($1,'StudentHub',NULL) ON CONFLICT (id) DO NOTHING", [OPERATOR_ORG]);
  rootAdmin = held?.principal_id ?? await person("root-admin", [{ orgId: OPERATOR_ORG, role: "admin", scope: "subtree" }]);
});
after(async () => { if (pool) await pool.end(); });

type Grant = { orgId: string; role: "admin" | "staff" | "org-owner" | "candidate"; scope?: "self" | "subtree" };
async function person(prefix: string, grants: Grant[] = []) {
  const id = `bank-accept-${prefix}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, displayName: `Synthetic ${prefix}`, email: `${id}@example.invalid`, pbuuids: [] }));
  if (grants.length) await authz.grantMany(id, grants);
  return id;
}
async function company(prefix: string) {
  const id = `bank-accept-${prefix}-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id, name: `Synthetic ${prefix}`, parentOrgId: OPERATOR_ORG }));
  return id;
}
async function candidate(prefix: string) {
  const orgId = await company(prefix);
  return person(`${prefix}-candidate`, [{ orgId, role: "candidate" }]);
}
async function bank(prefix: string) {
  const id = randomUUID(); const name = `Synthetic ${prefix} ${randomUUID()}`;
  await pool.query(`INSERT INTO catalogue_items
    (id,catalogue_type,name,normalized_name,status,created_by_ref,updated_by_ref,created_at,updated_at,deleted_at)
    VALUES($1,'bank',$2,$2,'active',$3,$3,clock_timestamp(),clock_timestamp(),NULL)`, [id, name, "a".repeat(64)]);
  return { id, name };
}
async function state(id: string) {
  const [details, audit] = await Promise.all([
    pool.query("SELECT bank_id::text,iban,beneficiary_name FROM candidate_bank_details WHERE principal_id=$1 ORDER BY principal_id", [id]),
    pool.query("SELECT request_ref,actor_principal_ref,operation,target_org_refs,before_summary,after_summary FROM authorization_mutation_audit WHERE operation=$1 AND actor_principal_ref=$2 ORDER BY id", [BANK_DETAILS_OPERATION, principalAuditRef(id)]),
  ]);
  return { details: details.rows, audit: audit.rows };
}
function withCheckDigits(country: string, length: number, bban = "0".repeat(length - 4)) {
  const rearranged = `${bban}${country}00`.toUpperCase().replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let remainder = 0;
  for (const digit of rearranged) remainder = (remainder * 10 + Number(digit)) % 97;
  return `${country.toUpperCase()}${String(98 - remainder).padStart(2, "0")}${bban.toUpperCase()}`;
}
const mask = (iban: string) => `${iban.slice(0, 4)}${"•".repeat(iban.length - 8)}${iban.slice(-4)}`;
function unescape(value: string) { return value.replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&"); }
function renderedForm(page: string, action: string) {
  const escaped = action.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`<form[^>]*action="${escaped}"[^>]*>([\\s\\S]*?)<\\/form>`).exec(page);
  assert.ok(match, `rendered form ${action}`);
  const values = new URLSearchParams();
  for (const input of match[1]!.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) values.set(input[1]!, unescape(input[2]!));
  return values;
}
function renderedFormControls(page: string, action: string) {
  const escaped = action.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`<form[^>]*action="${escaped}"[^>]*>([\\s\\S]*?)<\\/form>`).exec(page);
  assert.ok(match, `rendered form ${action}`);
  return [...match[1]!.matchAll(/<(?:input|select|textarea)\b[^>]*\bname="([^"]+)"[^>]*>/g)].map((control) => control[1]);
}
function assertSavedLocation(response: Response) {
  assert.equal(response.status, 303);
  const location = response.headers.get("location");
  assert.match(location ?? "", /^\/profile\/bank\?saved=[0-9a-f]{64}$/);
  return location!;
}
async function browser(t: TestContext, people: string[], signing = true) {
  const sessions = new PostgresLoginStore({ connectionString: DATABASE_URL }); const cookies = new Map<string, string>();
  for (const id of people) { const sid = randomUUID().replaceAll("-", "").padEnd(43, "x"); await sessions.sessions.put({ id: sid, personId: id }); cookies.set(id, `__Host-studenthub_session=${sid}`); }
  await sessions.close();
  const runtime = createRuntimeLoginFromEnv({ DATABASE_URL, ...(signing ? { SAFE_WRITE_SIGNING_KEY: Buffer.alloc(32, 23).toString("base64") } : {}), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic-bank-acceptance", OIDC_CLIENT_SECRET: "synthetic-unused", OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize", OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks", LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile` });
  assert.ok(runtime); const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); await runtime.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; const cookie = (id?: string): Record<string, string> => id ? { cookie: cookies.get(id)! } : {};
  const get = (id: string | undefined, path: string, headers: Record<string, string> = {}) => fetch(base + path, { headers: { ...HTML, ...cookie(id), ...headers } });
  const post = (id: string | undefined, path: string, body: URLSearchParams, headers: Record<string, string> = {}) => fetch(base + path, { method: "POST", redirect: "manual", body: new URLSearchParams(body), headers: { ...HTML, origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded", ...cookie(id), ...headers } });
  const json = (id: string | undefined, path: string, body?: unknown, headers: Record<string, string> = {}) => fetch(base + path, { method: body === undefined ? "GET" : "POST", redirect: "manual", ...(body === undefined ? {} : { body: JSON.stringify(body) }), headers: { accept: "application/json", origin: ORIGIN, "sec-fetch-site": "same-origin", ...(body === undefined ? {} : { "content-type": "application/json" }), ...cookie(id), ...headers } });
  return { get, post, json };
}
type Http = Awaited<ReturnType<typeof browser>>;
async function review(http: Http, id: string, bankId: string, iban: string, name: string) {
  const open = await http.get(id, "/profile/bank"); assert.equal(open.status, 200); const openPage = await open.text();
  const form = renderedForm(openPage, "/profile/bank/review"); form.set("bankId", bankId); form.set("iban", iban); form.set("beneficiaryName", name);
  const response = await http.post(id, "/profile/bank/review", form); const page = await response.text();
  return { response, page, form: renderedForm(page, "/profile/bank/confirm") };
}
async function save(http: Http, id: string, bankId: string, iban: string, name: string) { const staged = await review(http, id, bankId, iban, name); assert.equal(staged.response.status, 200); const response = await http.post(id, "/profile/bank/confirm", staged.form); assert.equal(response.status, 303); return response; }
function assertConflict(response: Response, page: string) { assert.equal(response.status, 409); assert.match(page, /Your bank details weren’t changed\./); assert.match(page, /This review has expired, or your bank details changed while you were reviewing\. Open them again and retry\./); }
function assertUnavailable(response: Response, page: string, status = 400) { assert.equal(response.status, status); assert.match(page, /Your bank details weren’t changed\./); assert.match(page, /This change is no longer available\./); }

test("BANK_ACCEPT_ADD candidate reviews without storing and confirms one masked add", async (t) => {
  const id = await candidate("add"), b = await bank("add"), name = `Synthetic Holder ${randomUUID()}`, http = await browser(t, [id]);
  const first = await http.get(id, "/profile/bank"), firstPage = await first.text(); assert.equal(first.status, 200);
  for (const text of ["Bank details", "Your pay is sent to this account. Only you can see or change it here.", "You haven’t added bank details yet.", "Add your bank details"]) assert.match(firstPage, new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(firstPage, new RegExp(`<option value="${b.id}">${b.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}<\\/option>`));
  const before = await state(id); const staged = await review(http, id, b.id, KW.toLowerCase().replace(/(.{4})/g, "$1 "), name); assert.equal(staged.response.status, 200);
  for (const text of ["Review bank details", "You haven’t added bank details yet.", "After the change", b.name, mask(KW), name]) assert.ok(staged.page.includes(text));
  assert.doesNotMatch(staged.page, new RegExp(KW, "i")); assert.deepEqual(renderedFormControls(staged.page, "/profile/bank/confirm"), ["review"]); assert.deepEqual([...staged.form.keys()], ["review"]); assert.match(staged.form.get("review")!, /^[0-9a-f]{64}$/); assert.deepEqual(await state(id), before);
  const done = await http.post(id, "/profile/bank/confirm", staged.form); const location = assertSavedLocation(done); const receipt = location.slice(-64);
  const stored = await state(id); assert.deepEqual(stored.details, [{ bank_id: b.id, iban: KW, beneficiary_name: name }]); assert.equal(stored.audit.length, 1); assert.deepEqual({ ...stored.audit[0], after_summary: { fields: stored.audit[0].after_summary.fields } }, { request_ref: receipt, actor_principal_ref: principalAuditRef(id), operation: BANK_DETAILS_OPERATION, target_org_refs: [], before_summary: { valuePresent: false }, after_summary: { fields: ["bank_details"] } });
  const shown = await http.get(id, location), shownPage = await shown.text(); assert.equal(shown.status, 200); for (const text of ["Your bank details were saved.", b.name, mask(KW), name, "Change your bank details"]) assert.ok(shownPage.includes(text));
  const plain = await http.get(id, "/profile/bank"), plainPage = await plain.text(); assert.equal(plain.status, 200); assert.ok(plainPage.includes(mask(KW))); assert.doesNotMatch(plainPage, /Your bank details were saved\./);
});

test("BANK_ACCEPT_CHANGE_ONCE changed, replaced and session-bound reviews commit once", async (t) => {
  const id = await candidate("change"), other = await candidate("change-other"), [a,b] = [await bank("change-a"), await bank("change-b")], http = await browser(t, [id, other]);
  await save(http, id, a.id, KW, "Synthetic First Holder"); const staged = await review(http, id, b.id, GB, "Synthetic Second Holder"); assert.ok(staged.page.includes("Now") && staged.page.includes(mask(KW)) && staged.page.includes("After the change") && staged.page.includes(mask(GB)));
  let before = await state(id); const done = await http.post(id, "/profile/bank/confirm", staged.form); assertSavedLocation(done); let stored = await state(id); assert.equal(stored.audit.length, before.audit.length + 1); assert.deepEqual(stored.audit.at(-1)!.before_summary, { valuePresent: true }); assert.deepEqual(stored.details, [{ bank_id: b.id, iban: GB, beneficiary_name: "Synthetic Second Holder" }]);
  before = stored; let refused = await http.post(id, "/profile/bank/confirm", staged.form); assertConflict(refused, await refused.text()); assert.deepEqual(await state(id), before);
  const older = await review(http, id, a.id, KW, "Synthetic Third Holder"), newer = await review(http, id, b.id, GB, "Synthetic Fourth Holder"); before = await state(id); refused = await http.post(id, "/profile/bank/confirm", older.form); assertConflict(refused, await refused.text()); assert.deepEqual(await state(id), before);
  assertSavedLocation(await http.post(id, "/profile/bank/confirm", newer.form)); assert.deepEqual((await state(id)).details, [{ bank_id: b.id, iban: GB, beneficiary_name: "Synthetic Fourth Holder" }]);
  const open = await review(http, id, a.id, KW, "Synthetic Session Holder"); before = await state(id); refused = await http.post(other, "/profile/bank/confirm", open.form); assertConflict(refused, await refused.text()); assert.deepEqual(await state(id), before); assertSavedLocation(await http.post(id, "/profile/bank/confirm", open.form));
  assert.deepEqual((await state(id)).details, [{ bank_id: a.id, iban: KW, beneficiary_name: "Synthetic Session Holder" }]);
});

test("BANK_ACCEPT_STALE API change and retired bank stop stale page confirms", async (t) => {
  const id = await candidate("stale"), [a,b,c] = [await bank("stale-a"), await bank("stale-b"), await bank("stale-c")], http = await browser(t, [id]); await save(http, id, a.id, KW, "Synthetic Initial Holder");
  const pageReview = await review(http, id, b.id, GB, "Synthetic Page Holder"), before = await state(id); const details = { bankId: c.id, beneficiaryName: "Synthetic API Holder", iban: KW };
  const preview = await http.json(id, "/candidate/bank-details/preview", details); assert.equal(preview.status, 200); const body = await preview.json() as Record<string, unknown>; assert.deepEqual(Object.keys(body).sort(), ["after","before","token"]); assert.ok(JSON.stringify(body).includes(mask(KW))); assert.ok(!JSON.stringify(body).includes(KW)); assert.deepEqual(await state(id), before);
  const confirmed = await http.json(id, "/candidate/bank-details/confirm", { ...details, token: body.token }); assert.equal(confirmed.status, 200); const receiptBody = await confirmed.json() as { receipt: { receiptRef: string } }; assert.match(receiptBody.receipt.receiptRef, /^[0-9a-f]{64}$/);
  assert.deepEqual((await state(id)).details, [{ bank_id: c.id, iban: KW, beneficiary_name: "Synthetic API Holder" }]);
  const replay = await http.json(id, "/candidate/bank-details/confirm", { ...details, token: body.token }); assert.equal(replay.status, 409); assert.deepEqual(await replay.json(), { error: "token_already_used" });
  let saved = await state(id); let refused = await http.post(id, "/profile/bank/confirm", pageReview.form); assertConflict(refused, await refused.text()); assert.deepEqual(await state(id), saved);
  const retired = await review(http, id, c.id, GB, "Synthetic Retired Holder"); await pool.query("UPDATE catalogue_items SET status='deleted',deleted_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=$1", [c.id]); saved = await state(id); refused = await http.post(id, "/profile/bank/confirm", retired.form); assertUnavailable(refused, await refused.text()); assert.deepEqual(await state(id), saved);
  const receipt = await http.json(id, `/candidate/bank-details/receipts/${receiptBody.receipt.receiptRef}`); assert.equal(receipt.status, 200); assert.equal(((await receipt.json()) as {receipt:{receiptRef:string}}).receipt.receiptRef, receiptBody.receipt.receiptRef);
});

test("BANK_ACCEPT_INVALID invalid forms name errors without echoing values or storing", async (t) => {
  const id = await candidate("invalid"), b = await bank("invalid"), http = await browser(t, [id]); const open = await http.get(id, "/profile/bank"), base = renderedForm(await open.text(), "/profile/bank/review"), before = await state(id);
  const cases: Array<[URLSearchParams,string[]]> = [];
  cases.push([new URLSearchParams({ bankId:"",iban:"",beneficiaryName:"" }), ["Your bank details weren’t saved yet:","Choose your bank.","Enter your IBAN.","Enter the account holder&#39;s name."]]);
  cases.push([new URLSearchParams({ bankId:b.id,iban:"",beneficiaryName:"Synthetic Hidden Name" }), ["id=\"bank-error\"","Enter your IBAN."]]);
  cases.push([new URLSearchParams({ bankId:b.id,iban:`KW00${KW.slice(4)}`,beneficiaryName:"Synthetic Hidden Name" }), ["Enter a valid IBAN. A Kuwaiti IBAN starts with KW and has 30 characters."]]);
  cases.push([new URLSearchParams({ bankId:b.id,iban:KW,beneficiaryName:"A" }), ["Enter the account holder&#39;s name as the bank has it, between 2 and 70 characters."]]);
  cases.push([new URLSearchParams({ bankId:randomUUID(),iban:KW,beneficiaryName:"Synthetic Hidden Name" }), ["Choose your bank from the list."]]);
  for (const [form, texts] of cases) { const response = await http.post(id, "/profile/bank/review", form), page = await response.text(); assert.equal(response.status, 400); for (const text of texts) assert.ok(page.includes(text)); assert.ok(page.includes(`value=\"${b.id}\" selected`) || form.get("bankId") !== b.id); assert.ok(!page.includes(form.get("iban") || "impossible")); const typedName = form.get("beneficiaryName"); if (typedName === "A") { assert.ok(!page.includes('value="A"')); assert.ok(!page.includes(">A<")); } else assert.ok(!page.includes(typedName || "impossible")); assert.deepEqual(await state(id), before); assert.equal((await state(id)).details.length, 0); }
  const valid = new URLSearchParams(base); valid.set("bankId", b.id); valid.set("iban", KW); valid.set("beneficiaryName", "Synthetic Valid Holder");
  const malformed = [new URLSearchParams([...valid, ["extra","x"]]), new URLSearchParams([...valid, ["iban",KW]])];
  for (const form of malformed) { const response = await http.post(id, "/profile/bank/review", form); assertUnavailable(response, await response.text()); assert.deepEqual(await state(id), before); }
  let response = await http.post(id, "/profile/bank/review", valid, { "content-type":"text/plain" }); assertUnavailable(response, await response.text()); assert.deepEqual(await state(id), before); assert.equal((await state(id)).details.length, 0);
  response = await http.json(id, "/candidate/bank-details/preview", { bankId:b.id,iban:KW,beneficiaryName:"Synthetic Valid Holder",extra:"x" }); assert.equal(response.status, 400); assert.deepEqual(await response.json(), { error:"invalid_request" }); assert.deepEqual(await state(id), before);
});

test("BANK_ACCEPT_DENIED only the candidate can see, change or receive their details", async (t) => {
  const id = await candidate("denied"), second = await candidate("denied-second"), org = await company("denied-owner"), zero = await person("denied-zero"), owner = await person("denied-owner", [{orgId:org,role:"org-owner",scope:"self"}]), staff = await person("denied-staff", [{orgId:OPERATOR_ORG,role:"staff",scope:"subtree"}]), b = await bank("denied"), http = await browser(t, [id,second,zero,owner,staff,rootAdmin]);
  const done = await save(http,id,b.id,KW,"Synthetic Private Holder"), receipt = done.headers.get("location")!.slice(-64), before = await state(id); const form = new URLSearchParams({bankId:b.id,iban:GB,beneficiaryName:"Synthetic Denied Holder"});
  for (const request of [() => http.get(undefined,"/profile/bank"), () => http.post(undefined,"/profile/bank/review",form)]) { const r=await request(); assert.equal(r.status,401); assert.match(await r.text(),/Let’s get you signed in\./); assert.deepEqual(await state(id),before); }
  let r=await http.json(undefined,"/candidate/bank-details/preview",Object.fromEntries(form)); assert.equal(r.status,401); assert.deepEqual(await r.json(),{error:"unauthorized"});
  for (const caller of [zero,owner,staff,rootAdmin]) { for (const request of [() => http.get(caller,"/profile/bank"),() => http.post(caller,"/profile/bank/review",form)]) { r=await request(); const page=await r.text(); assert.equal(r.status,404); assert.match(page,/We can’t find that page\./); assert.ok(!page.includes(b.name)&&!page.includes(KW)&&!page.includes("Synthetic Private Holder")); assert.deepEqual(await state(id),before); } r=await http.json(caller,"/candidate/bank-details/preview",Object.fromEntries(form)); assert.equal(r.status,403); assert.deepEqual(await r.json(),{error:"not_own_record"}); }
  r=await http.json(second,`/candidate/bank-details/receipts/${receipt}`); assert.equal(r.status,404); assert.deepEqual(await r.json(),{error:"receipt_not_found"}); const secondPageResponse=await http.get(second,`/profile/bank?saved=${receipt}`), page=await secondPageResponse.text(); assert.equal(secondPageResponse.status,200); assert.ok(!page.includes("Your bank details were saved.")&&!page.includes(b.name)&&!page.includes(KW)&&!page.includes("Synthetic Private Holder")); assert.deepEqual(await state(id),before);
});

test("BANK_ACCEPT_ORIGIN refused origins consume no review and missing signing hides page", async (t) => {
  const id = await candidate("origin"), b = await bank("origin"), http = await browser(t,[id]), values = new URLSearchParams({bankId:b.id,iban:KW,beneficiaryName:"Synthetic Origin Holder"}), before = await state(id);
  const refusedHeaders: Record<string, string>[] = [{origin:FOREIGN},{"sec-fetch-site":"cross-site"}];
  for (const headers of refusedHeaders) { const r=await http.post(id,"/profile/bank/review",values,headers); assertUnavailable(r,await r.text(),403); assert.deepEqual(await state(id),before); }
  const staged=await review(http,id,b.id,KW,"Synthetic Origin Holder"); for (const headers of refusedHeaders) { const r=await http.post(id,"/profile/bank/confirm",staged.form,headers); assertUnavailable(r,await r.text(),403); assert.deepEqual(await state(id),before); } assertSavedLocation(await http.post(id,"/profile/bank/confirm",staged.form));
  const stored=await state(id); assert.deepEqual(stored.details,[{bank_id:b.id,iban:KW,beneficiary_name:"Synthetic Origin Holder"}]); const detail={bankId:b.id,iban:GB,beneficiaryName:"Synthetic API Origin"}; let rejected=await http.json(id,"/candidate/bank-details/preview",detail,{origin:FOREIGN}); assert.equal(rejected.status,403); assert.deepEqual(await rejected.json(),{error:"origin_rejected"}); assert.deepEqual(await state(id),stored);
  const apiPreview=await http.json(id,"/candidate/bank-details/preview",detail); assert.equal(apiPreview.status,200); const token=(await apiPreview.json() as {token:unknown}).token; assert.deepEqual(await state(id),stored);
  rejected=await http.json(id,"/candidate/bank-details/confirm",{...detail,token},{origin:FOREIGN}); assert.equal(rejected.status,403); assert.deepEqual(await rejected.json(),{error:"origin_rejected"}); assert.deepEqual(await state(id),stored);
  const noKey=await browser(t,[id],false), hidden=await noKey.get(id,"/profile/bank"); assert.equal(hidden.status,404); assert.match(await hidden.text(),/We can’t find that page\./);
});

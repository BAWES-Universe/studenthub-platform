import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Synthetic acceptance evidence for U-04 (staff messages reaching a person's feed) on the real gateway over PostgreSQL.
// Each mutation rewrites one built module in place, the named journey test must fail by assertion, and the module is
// restored before the next. This shows the journey would notice each fault; it is not release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the staff messages acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const store = new URL("../dist/comms/postgres-staff-messages-store.js", import.meta.url);
const feed = new URL("../dist/postgres-notifications-store.js", import.meta.url);
const rules = built("packages/comms/src/staff-messages.js");
const http = built("apps/gateway/src/comms/staff-messages-http.js");
const gateway = built("apps/gateway/src/index.js");
const suite = fileURLToPath(built("packages/db/test/postgres-comms-staff-messages-acceptance.test.js"));
const readAllGuard = `requestPath(request.url) === "/notifications/read-all") {
                    if (request.headers["sec-fetch-site"] === "cross-site" || request.headers.origin !== login?.web?.origin) {`;
const readOneGuard = `/^\\/notifications\\/[^/]+\\/read$/.test(requestPath(request.url))) {
                    if (request.headers["sec-fetch-site"] === "cross-site" || request.headers.origin !== login?.web?.origin) {`;
const signedOut = "    if (!sender) {\n        req.resume();\n        return reply(req, res, 404, NOT_FOUND, \"Not found\", \"The page could not be found.\");";
const sendGuard = `if (!req.headers.origin || !origin || req.headers.origin !== origin || req.headers["sec-fetch-site"] === "cross-site") {
        req.resume();
        return reply(req, res, 403, { status: "forbidden" }, "Not sent"`;
const mutations = [
  // Skipping the send-key lookup is not a mutant here: the unique key and the store's conflict path still answer
  // already_sent, so the repeat is pinned by the database. Reusing a key for another kind still has to be refused:
  ["accept a send key reused for another kind", "MSG_ACCEPT_NORMAL", store,
    "if (row.recipient_principal_id === draft.recipientPrincipalId && row.kind === draft.kind)", "if (row.recipient_principal_id === draft.recipientPrincipalId)"],
  // Listing every person's rows is not a mutant here: the staff message renderer reads each message for its own
  // recipient only, so another person's row is left out. The unread count has no such second check:
  ["count every person's unread staff messages", "MSG_ACCEPT_NORMAL", feed,
    "WHERE n.recipient_principal_id=$1 AND n.kind='staff.message' AND n.read_at IS NULL", "WHERE $1::text IS NOT NULL AND n.kind='staff.message' AND n.read_at IS NULL"],
  ["let anyone mark a feed row read", "MSG_ACCEPT_NORMAL", feed, "WHERE recipient_principal_id=$1 AND id=$2", "WHERE $1::text IS NOT NULL AND id=$2"],
  ["count read staff messages as unread", "MSG_ACCEPT_NORMAL", feed,
    "WHERE n.recipient_principal_id=$1 AND n.kind='staff.message' AND n.read_at IS NULL", "WHERE n.recipient_principal_id=$1 AND n.kind='staff.message'"],
  ["give the form the same send key every time", "MSG_ACCEPT_NORMAL", http,
    '<input type="hidden" name="send_key" value="${randomUUID()}">', '<input type="hidden" name="send_key" value="00000000-0000-4000-8000-000000000000">'],
  ["refuse a message of exactly the limit", "MSG_ACCEPT_NORMAL", rules, "[...body].length > STAFF_MESSAGE_BODY_MAX)", "[...body].length >= STAFF_MESSAGE_BODY_MAX)"],
  // Each same-site check is broken alone, so the journey must refuse on the other condition's own case.
  ["mark all read with no Origin", "MSG_ACCEPT_NORMAL", gateway, readAllGuard, readAllGuard.replace(" || request.headers.origin !== login?.web?.origin", "")],
  ["mark all read from a cross-site request", "MSG_ACCEPT_NORMAL", gateway, readAllGuard, readAllGuard.replace('request.headers["sec-fetch-site"] === "cross-site" || ', "")],
  ["mark one read with no Origin", "MSG_ACCEPT_NORMAL", gateway, readOneGuard, readOneGuard.replace(" || request.headers.origin !== login?.web?.origin", "")],
  ["mark one read from a cross-site request", "MSG_ACCEPT_NORMAL", gateway, readOneGuard, readOneGuard.replace('request.headers["sec-fetch-site"] === "cross-site" || ', "")],
  // A signed-out POST that differs from a signed-out GET: the denied callers must be compared per method (review 7537835828).
  ["answer a signed-out POST with 401", "MSG_ACCEPT_DENIED", http, signedOut, signedOut.replace("reply(req, res, 404,", 'reply(req, res, req.method === "POST" ? 401 : 404,')],
  ["give a signed-out POST different not-found text", "MSG_ACCEPT_DENIED", http, signedOut, signedOut.replace('"The page could not be found."', 'req.method === "POST" ? "Sign in to send." : "The page could not be found."')],
  ["let anyone signed in send", "MSG_ACCEPT_DENIED", http, "    if (!staff) {\n        req.resume();\n        return reply(req, res, 404, NOT_FOUND", "    if (false) {\n        req.resume();\n        return reply(req, res, 404, NOT_FOUND"],
  ["let staff send with no Origin", "MSG_ACCEPT_DENIED", http, sendGuard, sendGuard.replace("!req.headers.origin || !origin || req.headers.origin !== origin || ", "")],
  ["let staff send from a cross-site request", "MSG_ACCEPT_DENIED", http, sendGuard, sendGuard.replace(' || req.headers["sec-fetch-site"] === "cross-site"', "")],
];
const run = (pattern) => spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1",
  ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite], { encoding: "utf8", timeout: 180_000 });
assert.equal(run().status, 0, "the unmutated suite passes");
for (const [name, pattern, file, from, to] of mutations) {
  const original = await readFile(file, "utf8");
  assert.equal(original.split(from).length - 1, 1, `mutation binds exactly once: ${name}`);
  try {
    await writeFile(file, original.replace(from, to));
    const result = run(pattern);
    const output = result.stdout + result.stderr;
    assert.notEqual(result.status, 0, `${name}: mutation survived\n${output}`);
    assert.match(output, new RegExp(`not ok \\d+ - ${pattern} `), `${name}: named test did not fail\n${output}`);
    assert.match(output, /AssertionError|ERR_ASSERTION/, `${name}: did not die by assertion\n${output}`);
    process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
  } finally {
    await writeFile(file, original);
  }
}
assert.equal(run().status, 0, "the restored suite passes");
process.stdout.write(`${mutations.length}/${mutations.length} staff messages acceptance mutations killed\n`);

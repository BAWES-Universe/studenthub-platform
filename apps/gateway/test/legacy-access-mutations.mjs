// Exercise the emitted form handlers, import boundary and staff authorization
// independently of the database harness. Only the private copy of dist is mutated.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const claim = "dist/apps/gateway/src/access/admin-access.js";
const queue = "dist/apps/gateway/src/access/legacy-access-queue.js";
const staff = "dist/packages/access/src/legacy-access-review.js";
const authorize = "dist/apps/gateway/src/access/legacy-access-authorize.js";
const cases = [
  ["CLAIM_BOUNDARY", claim, 'import { randomUUID }', 'import "@studenthub/db/legacy-access-review";\nimport { randomUUID }'],
  ["OFFERS", claim, "offers.respond(caller,", 'offers.respond("person",'],
  ["OFFERS", claim, "const company = e(offer.orgName);", "const company = offer.orgName;"],
  ["OFFERS", claim, "civil ID images before placement", "files"],
  ["OFFER_FORM", claim, "Object.keys(form).length !== 2 ||", ""],
  ["OFFER_FORM", claim, 'req.headers["sec-fetch-site"] === "cross-site") {\n        req.resume();\n        return answer(403,',
    'false) {\n        req.resume();\n        return answer(403,'],
  ["OFFER_STATUS", claim, 'case "notFound": return answer(404,', 'case "notFound": return answer(403,'],
  ["OFFER_DISABLED", claim, "if (offers === null)", "if (offers === null) return renderOffers([]); if (false)"],
  ["QUEUE", queue, "if (!caller || !mayOpenAccessAdmin(", "if (!caller || false && !mayOpenAccessAdmin("],
  ["QUEUE", queue, "e(row.contactDisplay)", "row.contactDisplay"],
  ["REVIEW_FIELDS", queue, "req.headers.origin !== origin ||", ""],
  ["ASSIGN_AUTHORITY", staff, "if (!mayOpenAccessAdmin(", "if (false && !mayOpenAccessAdmin("],
  ["ASSIGN_AUTHORITY", staff, "return catalogueAllows(", "return true || catalogueAllows("],
  ["ASSIGN_AUTHORITY", staff, "&& mayManageStoreAccess(callerGrants, orgId, ancestors)", ""],
  ["REVIEW_FIELDS", staff, "if (request.target === caller)", "if (false)"],
  ["REVIEW_FIELDS", staff, "if (Number(expiresAt) <= now())", "if (false)"],
  ["REVIEW_FIELDS", staff, "Object.keys(form).length !== expected.length ||", ""],
  ["REVIEW_CONFIRM", staff, '"legacy-access-review-confirm:v1", caller,', '"legacy-access-review-confirm:v1",'],
  ["REVIEW_CONFIRM", staff, "request.target, request.reason, request.evidence,", "request.target, request.reason,"],
  ["REVIEW_CONFIRM", staff, "request.target, request.reason, request.evidence,", "request.reason, request.evidence,"],
  ["REVIEW_CONFIRM", staff, "request.target, request.reason, request.evidence,", "request.target, request.evidence,"],
  ["REVIEW_CONFIRM", staff, "token.tokenId, token.version, token.expiresAt,", "token.tokenId, token.version,"],
  ["AUTHORIZE_OPERATOR_ORG", authorize, '.find((g) => g.role === "admin" && operatorOrgIds.includes(g.orgId))', ".find((g) => operatorOrgIds.includes(g.orgId))"],
  ["AUTHORIZE_OPERATOR_ORG", authorize, '.find((g) => g.role === "staff" && g.scope === "subtree" && operatorOrgIds.includes(g.orgId))', '.find((g) => g.role === "staff" && operatorOrgIds.includes(g.orgId))'],
  ["AUTHORIZE_SIGNOFF_ADMIN", authorize, ": !adminOrgId ?", ": false ?"],
  ["AUTHORIZE_SIGNOFF_ADMIN", authorize, ": !claim ?", ": false ?"],
  ["AUTHORIZE_SIGNOFF_RECORDER", authorize, ": member.recordedBy === caller ?", ": false ?"],
  ["AUTHORIZE_OPERATOR_ORG", authorize, '["M4_OPERATOR_ORG_ID", operatorOrgId], ', ""],
  ["AUTHORIZE_OPERATOR_ORG", authorize, "if (!operatorOrgId)\n            return show(403,", "if (false)\n            return show(403,"],
  ["AUTHORIZE_SKEW", authorize, "if (at > now())", "if (false)"],
  ["AUTHORIZE_SKEW", authorize, "at <= now() + 60 &&", "at <= now() + 120 &&"],
];
const root = mkdtempSync(join(process.cwd(), ".legacy-access-mutations-"));
function run(label) {
  const suite = /^(CLAIM|OFFER)/.test(label) ? "offers" : /^AUTHORIZE/.test(label) ? "authorize" : "review";
  const test = `LEGACY_${label}`;
  const result = spawnSync(process.execPath, [
    "--test", "--experimental-test-isolation=none", "--test-reporter=tap", `--test-name-pattern=^${test} `,
    `dist/apps/gateway/test/legacy-access-${suite}.test.js`,
  ], { cwd: root, encoding: "utf8", timeout: 60_000 });
  assert.ifError(result.error);
  assert.equal(result.signal, null, test);
  const log = result.stdout + result.stderr;
  assert.match(log, new RegExp(`^# Subtest: ${test} `, "m"));
  return { test, log, status: result.status };
}
try {
  cpSync("dist", join(root, "dist"), { recursive: true });
  // Resolve the same package exports and deployment import parser as the build.
  for (const name of ["packages", "apps", "tools", "deploy", "package-lock.json"]) symlinkSync(resolve(name), join(root, name));
  for (const label of new Set(cases.map(([name]) => name))) {
    const { status, log } = run(label);
    assert.equal(status, 0, log);
  }
  for (const [label, relative, from, to] of cases) {
    const path = join(root, relative), source = readFileSync(path, "utf8");
    assert.equal(source.split(from).length - 1, 1, `unique compiled anchor ${from}`);
    writeFileSync(path, source.replace(from, to));
    const { test, status, log } = run(label);
    writeFileSync(path, source);
    assert.equal(status, 1, log);
    assert.equal(log.match(/^not ok /gm)?.length, 1, log);
    assert.match(log, new RegExp(`^not ok \\d+ - ${test} `, "m"));
    assert.match(log, /failureType: 'testCodeFailure'/);
    assert.match(log, /code: 'ERR_ASSERTION'/);
    console.log(`KILLED ${test} · ${from.split("\n")[0]} → ${to.split("\n")[0] || "removed"}`);
  }
  console.log(`${cases.length}/${cases.length} legacy access gateway mutations killed`);
} finally {
  rmSync(root, { recursive: true, force: true });
}

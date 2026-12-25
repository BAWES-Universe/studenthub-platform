/**
 * Preload for the failure-page cookie control (see comms-close-control.mjs `--control failure-sets-cookie`), loaded
 * with `node --import` into the error pages runner. Every failure response the gateway sends (a 404 or 503, or any
 * /error/ page) sends the request's own session cookie back, under its own name and with its own value, as a
 * "refresh". The browser's cookie jar ends up exactly as it started, so only a check of each response's Set-Cookie
 * header can see it. The preload records how many responses it changed in the file named by CLOSE_CONTROL_MARKER.
 * Synthetic control only.
 */
import { writeFileSync } from "node:fs";
import { ServerResponse } from "node:http";

const marker = process.env.CLOSE_CONTROL_MARKER;
if (!marker) throw new Error("CLOSE_CONTROL_MARKER is required");
const state = { refreshedCookies: 0 };
const save = () => writeFileSync(marker, JSON.stringify(state));
save();
const SESSION = "__Host-studenthub_session";
const writeHead = ServerResponse.prototype.writeHead;
ServerResponse.prototype.writeHead = function (status, ...rest) {
  const url = this.req?.url ?? "";
  const session = /(?:^|;\s*)__Host-studenthub_session=([^;]+)/.exec(this.req?.headers?.cookie ?? "")?.[1];
  if (session && (status === 404 || status === 503 || url.startsWith("/error/"))) {
    this.setHeader("set-cookie", `${SESSION}=${session}; Path=/; HttpOnly; Secure; SameSite=Lax`);
    state.refreshedCookies += 1; save();
  }
  return writeHead.call(this, status, ...rest);
};

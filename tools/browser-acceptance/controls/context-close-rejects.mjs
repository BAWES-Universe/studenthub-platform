/**
 * Preload for the close-failure control (see comms-list-exports-close-control.mjs), loaded with `node --import`.
 * It wraps the Playwright browser the runner launches: every browser context still closes for real, then its close()
 * rejects, so the runner sees a cleanup failure after each case. browser.close() is left to succeed, and the preload
 * records that it ran and resolved in the file named by CLOSE_CONTROL_MARKER. Synthetic control only.
 */
import { writeFileSync } from "node:fs";
import { chromium } from "playwright";

const marker = process.env.CLOSE_CONTROL_MARKER;
if (!marker) throw new Error("CLOSE_CONTROL_MARKER is required");
const state = { contextCloses: 0, browserClosed: false };
const save = () => writeFileSync(marker, JSON.stringify(state));
save();
const launch = chromium.launch.bind(chromium);
chromium.launch = async (...args) => {
  const browser = await launch(...args);
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (...options) => {
    const context = await newContext(...options);
    const close = context.close.bind(context);
    context.close = async (...closeArgs) => {
      await close(...closeArgs);
      state.contextCloses += 1; save();
      throw new Error("synthetic context close failure");
    };
    return context;
  };
  const closeBrowser = browser.close.bind(browser);
  browser.close = async (...closeArgs) => {
    await closeBrowser(...closeArgs);
    state.browserClosed = true; save();
  };
  return browser;
};

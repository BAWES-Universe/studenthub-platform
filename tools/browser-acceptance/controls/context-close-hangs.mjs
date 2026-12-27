/**
 * Preload for the hung-close control (see comms-close-control.mjs), loaded with `node --import`.
 * It wraps the Playwright browser the runner launches so that every browser context's close() never settles, as with a
 * hung Chromium. The context is left open, and browser.close() closes it with everything else. browser.close() itself
 * still works, and the preload records in the file named by CLOSE_CONTROL_MARKER how many closes were started and
 * whether the browser closed. Synthetic control only.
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
    context.close = () => { state.contextCloses += 1; save(); return new Promise(() => {}); };
    return context;
  };
  const closeBrowser = browser.close.bind(browser);
  browser.close = async (...closeArgs) => {
    await closeBrowser(...closeArgs);
    state.browserClosed = true; save();
  };
  return browser;
};

import { brand } from "../web-ui.js";

/** The platform pages in menu order; each page's own handler decides who may open it. */
const PAGES = [
  { key: "operations", href: "/platform/operations", label: "Operations" },
  { key: "integrations", href: "/platform/integrations", label: "Integrations" },
  { key: "events", href: "/platform/events", label: "Events" },
] as const;
export type PlatformPage = typeof PAGES[number]["key"];

/** Where the workspace menu's Platform link goes. */
export const PLATFORM_HOME = PAGES[0].href;

/**
 * The header and menu around a platform page, so an admin can move between the three and back to the workspace.
 * `exact` is false on a page below the current one (a job, an integration), which is in the section but is not its page.
 * Links only: the platform pages are read-only and submit nothing, so signing out stays on the workspace pages.
 */
export function platformShell(current: PlatformPage, main: string, exact = true): string {
  const links = PAGES.map(p => `<a class="nav-item${p.key === current ? " active" : ""}" href="${p.href}"${p.key === current ? ` aria-current="${exact ? "page" : "true"}"` : ""}>${p.label}</a>`).join("");
  return `<header class="topbar">${brand}</header><div class="workspace"><aside class="sidebar"><div class="eyebrow">PLATFORM</div><nav aria-label="Platform"><a class="nav-item" href="/workspace">Workspaces</a>${links}</nav></aside>${main}</div>`;
}

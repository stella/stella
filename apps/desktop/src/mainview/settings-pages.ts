import { panic } from "better-result";

import type { DesktopFeature } from "../shared/desktop-features";
import { DESKTOP_FEATURES } from "../shared/desktop-features";
import type { AgentSettingsFocus } from "./AgentSubscriptionsSection";

/**
 * The Settings window's pages; `SIDEBAR_PAGES` orders them. Each id is also the
 * window's URL hash and the `tab` the native side sends with
 * `activate-tab` (`PreferencesTab` in `src-tauri/src/lib.rs`). A window the
 * native side opens for a view starts at `#tab` or `#tab/focus`.
 */
export const SETTINGS_PAGES = [
  "general",
  "clipboard",
  "signing",
  "dictation",
  "agents",
  "activity",
  "notifications",
  "permissions",
  "about",
] as const;

export type SettingsPage = (typeof SETTINGS_PAGES)[number];

/** Where a page sits in the sidebar: with a feature, in the order every
 *  surface lists the features in; right after the last feature's page,
 *  whichever feature that is; or among the closing pages. */
type PagePlace =
  { feature: DesktopFeature } | { afterFeatures: true } | { closing: number };

const PAGE_PLACES = {
  // Documents have no page of their own: General holds them.
  general: { feature: "documents" },
  clipboard: { feature: "clipboard" },
  signing: { feature: "signing" },
  dictation: { feature: "dictation" },
  // AI and agents serves every feature, so it closes the features' pages.
  agents: { afterFeatures: true },
  activity: { feature: "activity" },
  notifications: { closing: 0 },
  permissions: { closing: 1 },
  about: { closing: 2 },
} as const satisfies Record<SettingsPage, PagePlace>;

const sidebarRank = (page: SettingsPage): number => {
  const place: PagePlace = PAGE_PLACES[page];
  if ("closing" in place) {
    return DESKTOP_FEATURES.length + 1 + place.closing;
  }
  if ("afterFeatures" in place) {
    return DESKTOP_FEATURES.length;
  }
  const index = DESKTOP_FEATURES.indexOf(place.feature);
  if (index === -1) {
    return panic(`The shared feature order leaves out ${place.feature}`);
  }
  return index;
};

/** The pages in sidebar order: the features' pages in the shared feature
 *  order (`src/shared/desktop-features.ts`), AI and agents, then the closing
 *  pages. */
// Sorted in place, a fresh array: older WebViews lack `toSorted`.
export const SIDEBAR_PAGES: readonly SettingsPage[] = [...SETTINGS_PAGES].sort(
  (first, second) => sidebarRank(first) - sidebarRank(second),
);

/** Whether a page sits below the sidebar's divider: the closing pages (the
 *  app's own housekeeping), never a feature's page. */
export const isClosingPage = (page: SettingsPage): boolean =>
  "closing" in PAGE_PLACES[page];

/**
 * Where on the AI and agents page a `stella://settings/agents` link scrolls
 * to: the coding agents' group or one agent's card. Native code sends only
 * these ids (`AgentSettingsFocus` in `src-tauri/src/lib.rs`).
 */
const AGENT_SETTINGS_FOCUS = [
  "agents",
  "codex",
  "claude-code",
  "row-codex",
  "row-claude-code",
  "row-antigravity",
] as const satisfies readonly AgentSettingsFocus[];

const isSettingsPage = (value: unknown): value is SettingsPage =>
  SETTINGS_PAGES.some((page) => page === value);

const isAgentSettingsFocus = (value: unknown): value is AgentSettingsFocus =>
  AGENT_SETTINGS_FOCUS.some((focus) => focus === value);

/** A page the native side opens and what it asks for there. */
export type SettingsView = {
  page: SettingsPage;
  agentFocus: AgentSettingsFocus | null;
  dictationFocus: "microphone" | null;
};

/** The view a native `tab` and `focus` name; null for an unknown page. A
 *  focus counts only on the page it belongs to. */
export const settingsView = ({
  tab,
  focus,
}: {
  tab: unknown;
  focus?: unknown;
}): SettingsView | null => {
  if (!isSettingsPage(tab)) {
    return null;
  }
  return {
    page: tab,
    agentFocus: tab === "agents" && isAgentSettingsFocus(focus) ? focus : null,
    dictationFocus:
      tab === "dictation" && focus === "microphone" ? focus : null,
  };
};

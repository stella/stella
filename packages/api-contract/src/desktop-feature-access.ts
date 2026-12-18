import { STELLA_API_VERSION_PREFIX } from "./index";

// desktop-feature-access.json carries the same values for the native client;
// desktop-feature-access.test.ts binds the two.
export const DESKTOP_FEATURE_ACCESS_PATH =
  `${STELLA_API_VERSION_PREFIX}/desktop/feature-access` as const;

export const DESKTOP_FEATURE_IDS = [
  "activity-timeline",
  "desktop-dictation",
  "desktop-dictation-cloud",
  "desktop-dictation-retaining-models",
  "local-agents",
] as const;

export type DesktopFeatureId = (typeof DESKTOP_FEATURE_IDS)[number];

/** Whether the member's role may use AI. The API refuses its own AI without
 *  it; the desktop holds AI it runs on the member's computer to the same
 *  answer. */
export const DESKTOP_AI_USE_STATUSES = ["permitted", "withheld"] as const;

export type DesktopAiUseStatus = (typeof DESKTOP_AI_USE_STATUSES)[number];

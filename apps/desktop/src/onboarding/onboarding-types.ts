/** The setup flow as the native side reports it (`onboarding.rs`). */

import { isPermission } from "../shared/permissions";
import type { Permission } from "../shared/permissions";

export const ONBOARDING_STEPS = [
  "welcome",
  "connect",
  "tryIt",
  "dictation",
  "activity",
  "done",
] as const;

export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

/** The inputs the window sends; the native `Input` also has the shortcut. */
export const ONBOARDING_NAVIGATION = ["continue", "back"] as const;

export type OnboardingNavigation = (typeof ONBOARDING_NAVIGATION)[number];

export const SCREEN_EDGES = ["top", "bottom", "left", "right"] as const;

/** Where the status icon sits: the screen edge and its centre along that
 *  edge, 0 at its left (or top) end and 1 at the other. */
export type TrayLocation = {
  along: number;
  edge: (typeof SCREEN_EDGES)[number];
};

/** The menu bar's own symbols as data URLs; `null` where the system offers
 *  none, and before the last step. */
export type MenuBarIcons = Record<
  "battery" | "controlCenter" | "search" | "wifi",
  string | null
>;

/** One entry of the app's menu, as the native menu lists it. */
export type TrayMenuEntry = {
  /** The feature the entry opens; `null` for the rest. */
  feature: "activity" | "clipboard" | "dictation" | null;
  label: string;
  submenu: boolean;
};

/** Features setup introduces once when they arrive after the tour. */
export const INTRODUCED_FEATURES = ["activityTimeline", "dictation"] as const;

export type IntroducedFeature = (typeof INTRODUCED_FEATURES)[number];

/** The tour, permissions turned off since, or a feature that arrived later. */
export type OnboardingMode =
  | { type: "tour" }
  | { permissions: Permission[]; type: "fix" }
  | { feature: IntroducedFeature; type: "introduce" };

export type OnboardingSnapshot = {
  activityAvailable: boolean;
  /** Asked on the Activity step; the last step shows the rest. */
  activityPermissions: Permission[];
  /** Off where the organization turned the clipboard history off. */
  clipboardAvailable: boolean;
  /** Dictation is on for the account and this build can run it. */
  dictationAvailable: boolean;
  /** Asked on the Dictation step once dictation is turned on. */
  dictationPermissions: Permission[];
  mode: OnboardingMode;
  linked: boolean;
  step: OnboardingStep;
  steps: OnboardingStep[];
  /** Read for the last step only; `null` when the OS cannot tell. */
  trayLocation: TrayLocation | null;
  /** The icon's menu as it opens now, group by group; empty before the
   *  last step. */
  trayMenu: TrayMenuEntry[][];
  menuBarIcons: MenuBarIcons;
  /** Today as the Windows taskbar writes it, in the format the user set;
   *  `null` elsewhere, before the last step and when Windows cannot tell. */
  taskbarDate: string | null;
};

/** Who this computer is connected as (`onboarding_get_account`); `name` is
 *  the email of a member without a name. */
export type ConnectedAccount = { name: string; organization: string };

/** Mirrors `CHANGED_EVENT`; payload-free. */
export const ONBOARDING_CHANGED_EVENT = "onboarding-changed";
export const ONBOARDING_CLIPBOARD_SHORTCUT_EVENT =
  "onboarding-clipboard-shortcut";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const isConnectedAccount = (value: unknown): value is ConnectedAccount =>
  isRecord(value) &&
  typeof value["name"] === "string" &&
  typeof value["organization"] === "string";

const isStep = (value: unknown): value is OnboardingStep =>
  typeof value === "string" &&
  (ONBOARDING_STEPS as readonly string[]).includes(value);

const isTrayLocation = (value: unknown): value is TrayLocation =>
  isRecord(value) &&
  typeof value["along"] === "number" &&
  value["along"] >= 0 &&
  value["along"] <= 1 &&
  typeof value["edge"] === "string" &&
  (SCREEN_EDGES as readonly string[]).includes(value["edge"]);

const isMenuBarIcons = (value: unknown): value is MenuBarIcons =>
  isRecord(value) &&
  [
    value["battery"],
    value["controlCenter"],
    value["search"],
    value["wifi"],
  ].every((icon) => icon === null || typeof icon === "string");

const isTrayMenuEntry = (value: unknown): value is TrayMenuEntry =>
  isRecord(value) &&
  (value["feature"] === null ||
    value["feature"] === "activity" ||
    value["feature"] === "clipboard" ||
    value["feature"] === "dictation") &&
  typeof value["label"] === "string" &&
  typeof value["submenu"] === "boolean";

const isMode = (value: unknown): value is OnboardingMode => {
  if (!isRecord(value)) {
    return false;
  }
  switch (value["type"]) {
    case "tour":
      return true;
    case "fix":
      return (
        Array.isArray(value["permissions"]) &&
        value["permissions"].every(isPermission)
      );
    case "introduce":
      return (
        typeof value["feature"] === "string" &&
        (INTRODUCED_FEATURES as readonly string[]).includes(value["feature"])
      );
    default:
      return false;
  }
};

export const isOnboardingSnapshot = (
  value: unknown,
): value is OnboardingSnapshot =>
  isRecord(value) &&
  isMode(value["mode"]) &&
  isStep(value["step"]) &&
  Array.isArray(value["steps"]) &&
  value["steps"].every(isStep) &&
  typeof value["linked"] === "boolean" &&
  typeof value["activityAvailable"] === "boolean" &&
  typeof value["clipboardAvailable"] === "boolean" &&
  Array.isArray(value["activityPermissions"]) &&
  value["activityPermissions"].every(isPermission) &&
  typeof value["dictationAvailable"] === "boolean" &&
  Array.isArray(value["dictationPermissions"]) &&
  value["dictationPermissions"].every(isPermission) &&
  (value["trayLocation"] === null || isTrayLocation(value["trayLocation"])) &&
  isMenuBarIcons(value["menuBarIcons"]) &&
  (value["taskbarDate"] === null || typeof value["taskbarDate"] === "string") &&
  Array.isArray(value["trayMenu"]) &&
  value["trayMenu"].every(
    (group) => Array.isArray(group) && group.every(isTrayMenuEntry),
  );

/**
 * What setup tells the user it never asks for. Each entry is bound by
 * `tests/never-requested.test.ts` to the declarations and native calls that
 * would contradict it, so the list cannot outlive the truth.
 */
export const NEVER_REQUESTED = {
  mac: ["screenRecording", "camera", "keystrokes", "fullDiskAccess"],
  other: ["screenRecording", "camera", "keystrokes"],
  windows: [
    "screenRecording",
    "camera",
    "keystrokesWithoutHoldKey",
    "administrator",
  ],
} as const;

export type NeverRequested =
  (typeof NEVER_REQUESTED)[keyof typeof NEVER_REQUESTED][number];

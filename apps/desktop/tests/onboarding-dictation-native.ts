import { mockIPC } from "@tauri-apps/api/mocks";
import { panic } from "better-result";

import type { OnboardingSnapshot } from "../src/onboarding/onboarding-types";
import type { DictationSnapshot } from "../src/onboarding/use-dictation";
import type { PermissionsSnapshot } from "../src/shared/permissions";

/**
 * A native side for the setup window's dictation screens: it answers from
 * the snapshots it holds, applies the dictation commands to them as the
 * native side does, and records every command the window sends.
 */

export const DICTATION_OFF = {
  access: "available",
  cleanup: true,
  cleanupComputerMiss: "notOffered",
  cleanupModel: null,
  cleanupPlace: "automatic",
  cloudAccess: "unavailable",
  cloudModel: null,
  customWords: [],
  destination: "local",
  destinationChosen: false,
  enabled: false,
  failure: null,
  failureInputDevice: null,
  holdKey: "combination",
  instructionPhrases: {
    builtIn: ["pokyn k úpravě", "cleanup instruction"],
    mode: "builtIn",
  },
  keyMode: "holdOrLock",
  keys: { code: "Space", modifiers: ["control", "alt"] },
  model: { status: "missing" },
  modelBytes: 740_363_168,
  phase: "idle",
  shareTextBeforeCursor: false,
  shareWindowTitle: false,
  shortcutTaken: false,
  stopPhrases: {
    builtIn: ["konec diktátu", "end dictation", "stop dictation"],
    mode: "builtIn",
  },
  textBeforeCursorAvailable: true,
  learnFromEdits: "off",
  learnFromEditsSeconds: 30,
} satisfies DictationSnapshot;

export const DICTATION_STEP = {
  activityAvailable: false,
  clipboardAvailable: true,
  activityPermissions: [],
  dictationAvailable: true,
  dictationPermissions: ["microphone", "accessibility"],
  linked: true,
  mode: { type: "tour" },
  step: "dictation",
  steps: ["welcome", "connect", "tryIt", "dictation", "done"],
  trayLocation: null,
  trayMenu: [],
  menuBarIcons: {
    battery: null,
    controlCenter: null,
    search: null,
    wifi: null,
  },
  taskbarDate: null,
} satisfies OnboardingSnapshot;

const PERMISSION_ROWS = {
  rows: [
    { icon: null, permission: "notifications", status: "granted" },
    { icon: null, permission: "accessibility", status: "notDetermined" },
    { icon: null, permission: "microphone", status: "notDetermined" },
  ],
} satisfies PermissionsSnapshot;

/** The same rows once the microphone is allowed. */
export const MICROPHONE_ALLOWED = {
  rows: PERMISSION_ROWS.rows.map((row) =>
    row.permission === "microphone" ? { ...row, status: "granted" } : row,
  ),
} satisfies PermissionsSnapshot;

/** The input devices, the system default a Bluetooth headset. */
const MICROPHONES = {
  chosen: null,
  chosenMissing: null,
  defaultName: "AirPods Pro 3",
  devices: [
    {
      bluetooth: false,
      id: "coreaudio:BuiltInMicrophoneDevice",
      name: "Built-in Microphone",
    },
    { bluetooth: true, id: "coreaudio:AA-BB-CC:input", name: "AirPods Pro 3" },
  ],
};

/** The region's stella AI models, one of them from a provider that keeps
 *  the audio. */
const CLOUD_MODELS = {
  defaultModelId: "mistralai/voxtral-mini-transcribe",
  models: [
    {
      displayName: "Voxtral Mini Transcribe",
      id: "mistralai/voxtral-mini-transcribe",
      outsideRegion: false,
      provider: "Mistral AI",
      retainsData: false,
    },
    {
      displayName: "Scribe v3",
      id: "elevenlabs-direct/scribe-v3",
      outsideRegion: true,
      provider: "ElevenLabs",
      retainsData: true,
    },
  ],
  unavailable: null,
};

export type NativeSide = {
  /** The dictation snapshot, or what a native side without it answers. */
  dictation: DictationSnapshot | { access: "unavailable" };
  /** The dictation notice snapshot returned by `dictation_notice_get_state`. */
  dictationNotice:
    ((args: unknown) => unknown) | Record<string, unknown> | null;
  /** While set, reading the dictation snapshot fails. */
  dictationUnreadable: boolean;
  /** Settles when the native side has started a microphone test. */
  microphoneTestStarted: Promise<null>;
  onboarding: OnboardingSnapshot;
  permissions: PermissionsSnapshot;
  calls: { args: unknown; command: string }[];
};

export const nativeSide = (
  overrides: Partial<Omit<NativeSide, "calls">> = {},
): NativeSide => ({
  calls: [],
  dictation: DICTATION_OFF,
  dictationNotice: null,
  dictationUnreadable: false,
  microphoneTestStarted: Promise.resolve(null),
  onboarding: DICTATION_STEP,
  permissions: PERMISSION_ROWS,
  ...overrides,
});

const enabledArgument = (args: unknown) =>
  typeof args === "object" &&
  args !== null &&
  "enabled" in args &&
  args.enabled === true;

const argument = (args: unknown, name: string): unknown =>
  typeof args === "object" && args !== null
    ? Object.entries(args).find(([key]) => key === name)?.[1]
    : undefined;

/** Applies one dictation change the way the native side stores it. */
const changed = (
  dictation: DictationSnapshot,
  command: string,
  args: unknown,
): DictationSnapshot | null => {
  switch (command) {
    case "dictation_set_enabled":
      return { ...dictation, enabled: enabledArgument(args) };
    case "dictation_set_cleanup":
      return { ...dictation, cleanup: enabledArgument(args) };
    case "dictation_set_destination": {
      const destination = argument(args, "destination");
      if (destination === "cloud" && dictation.cloudAccess !== "available") {
        return panic("stella AI transcription is not available");
      }
      return destination === "cloud" || destination === "local"
        ? { ...dictation, destination, destinationChosen: true }
        : panic("unknown destination");
    }
    case "dictation_download_model":
      return {
        ...dictation,
        model: { received: 0, status: "downloading", total: 740_363_168 },
      };
    default:
      return null;
  }
};

export const installNativeSide = (native: NativeSide) => {
  mockIPC(
    async (command, args) => {
      native.calls.push({ args, command });
      const dictation = native.dictation;
      switch (command) {
        case "onboarding_get_snapshot":
        case "onboarding_advance":
          return native.onboarding;
        case "permissions_get_snapshot":
          return native.permissions;
        case "dictation_get_snapshot":
          if (native.dictationUnreadable) {
            panic("the dictation state cannot be read");
          }
          return dictation;
        case "dictation_get_cloud_models":
          return CLOUD_MODELS;
        case "dictation_get_microphones":
        case "dictation_set_microphone":
          return MICROPHONES;
        case "dictation_notice_get_state":
          return typeof native.dictationNotice === "function"
            ? native.dictationNotice(args)
            : native.dictationNotice;
        case "dictation_notice_respond":
          return null;
        case "dictation_test_microphone_start":
          return native.microphoneTestStarted;
        case "dictation_test_microphone_stop":
          return null;
        default: {
          if (!command.startsWith("dictation_")) {
            return null;
          }
          if (!("enabled" in dictation)) {
            return panic("dictation is not available on this computer");
          }
          const next = changed(dictation, command, args);
          if (next === null) {
            return null;
          }
          native.dictation = next;
          return next;
        }
      }
    },
    { shouldMockEvents: true },
  );
};

/** The commands the window sent, in order, without event plumbing. */
export const sentCommands = (native: NativeSide) =>
  native.calls
    .map(({ command }) => command)
    .filter((command) => !command.startsWith("plugin:"));

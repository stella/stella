import { DESKTOP_PLATFORM } from "./use-clipboard-shortcut";

/** The failures `dictation.rs` reports, each with a text of its own. */
const DICTATION_FAILURES = [
  "accessibility",
  "aiNotPermitted",
  "cloudTranscription",
  "focusChanged",
  "focusUnconfirmed",
  "microphone",
  "microphoneSilent",
  "modelMissing",
  "nothingHeard",
  "passwordField",
  "serverUpdate",
  "shortcutHeld",
  "transcription",
] as const;

export type DictationFailure = (typeof DICTATION_FAILURES)[number];

/**
 * The failure as setup can name it. The native side may report one this
 * window has no text for; setup then stays as it is and says nothing.
 */
export const namedDictationFailure = (
  failure: string | null,
): DictationFailure | null =>
  DICTATION_FAILURES.find((named) => named === failure) ?? null;

/** Where microphone access is given, in each system's own words. */
const MICROPHONE_FAILURE =
  DESKTOP_PLATFORM === "mac" ? "failure.microphoneMac" : "failure.microphonePc";

/** The text (`dictation.*`) that names a failure on this system. */
export const dictationFailureText = (failure: DictationFailure) => {
  switch (failure) {
    case "microphone":
      return MICROPHONE_FAILURE;
    case "microphoneSilent":
      return "microphone.noSound";
    default:
      return `failure.${failure}` as const;
  }
};

/**
 * The phrases that finish a hands-free dictation, as the native side
 * (`dictation_voice_commands.rs`) reports them: the built-in ones for the
 * speaker's languages, the speaker's own, or none. Each mode carries the
 * built-in phrases, so a window can offer them.
 */

import { panic } from "better-result";

export type StopPhrases =
  | { builtIn: string[]; mode: "builtIn" }
  | { builtIn: string[]; mode: "own"; phrases: string[] }
  | { builtIn: string[]; mode: "off" };

/** What `dictation_set_stop_phrases` takes. */
export type StopPhrasesChoice =
  { mode: "builtIn" } | { mode: "own"; phrases: string[] } | { mode: "off" };

const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

export const isStopPhrases = (value: unknown): value is StopPhrases => {
  if (typeof value !== "object" || value === null || !("mode" in value)) {
    return false;
  }
  const builtIn = "builtIn" in value ? value.builtIn : undefined;
  if (!isStrings(builtIn)) {
    return false;
  }
  switch (value.mode) {
    case "builtIn":
    case "off":
      return true;
    case "own":
      return "phrases" in value && isStrings(value.phrases);
    default:
      return false;
  }
};

/** The phrases a hands-free dictation listens for. */
export const listenedStopPhrases = (stopPhrases: StopPhrases): string[] => {
  switch (stopPhrases.mode) {
    case "builtIn":
      return stopPhrases.builtIn;
    case "own":
      return stopPhrases.phrases;
    case "off":
      return [];
    default:
      stopPhrases satisfies never;
      return panic("Unhandled stop phrases mode");
  }
};

/**
 * Phrases a speaker says to steer a dictation, as the native side
 * (`dictation_voice_commands.rs`) reports them for each command: the
 * built-in ones for the speaker's languages, the speaker's own, or none.
 * Each mode carries the built-in phrases, so a window can offer them.
 * `stop` phrases finish a hands-free dictation; after an `instruction`
 * phrase, the rest of a dictation is an instruction for AI cleanup.
 */

import { panic } from "better-result";

export type VoiceCommand = "instruction" | "stop";

export type VoicePhrases =
  | { builtIn: string[]; mode: "builtIn" }
  | { builtIn: string[]; mode: "own"; phrases: string[] }
  | { builtIn: string[]; mode: "off" };

/** What `dictation_set_stop_phrases` and
 *  `dictation_set_instruction_phrases` take. */
export type VoicePhrasesChoice =
  { mode: "builtIn" } | { mode: "own"; phrases: string[] } | { mode: "off" };

const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

export const isVoicePhrases = (value: unknown): value is VoicePhrases => {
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

/** The phrases a dictation listens for. */
export const listenedPhrases = (phrases: VoicePhrases): string[] => {
  switch (phrases.mode) {
    case "builtIn":
      return phrases.builtIn;
    case "own":
      return phrases.phrases;
    case "off":
      return [];
    default:
      phrases satisfies never;
      return panic("Unhandled voice phrases mode");
  }
};

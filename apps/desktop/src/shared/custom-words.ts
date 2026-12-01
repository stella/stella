/**
 * The speaker's custom words as the native side (`dictation_words.rs`)
 * reports them: each word with the forms it is misheard as.
 */

import type { DictationCustomWord } from "@stll/api-contract/dictation-vocabulary";

const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

const isCustomWord = (value: unknown): value is DictationCustomWord =>
  typeof value === "object" &&
  value !== null &&
  "word" in value &&
  typeof value.word === "string" &&
  "misheard" in value &&
  isStrings(value.misheard);

export const isCustomWords = (value: unknown): value is DictationCustomWord[] =>
  Array.isArray(value) && value.every(isCustomWord);

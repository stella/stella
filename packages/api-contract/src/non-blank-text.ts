import * as v from "valibot";

/**
 * Refuses a text of whitespace alone. It goes before `v.trim()`: a published
 * schema states the minimum length of the text as sent, which one space meets.
 * An empty text is left to that minimum length.
 */
export const NON_BLANK_TEXT_CHECK = v.check(
  (text: string) => text === "" || text.trim() !== "",
  "Expected text, not only spaces",
);

/** Checks that run only at parse; published schemas keep the plain bounds. */
export const NON_BLANK_TEXT_RUNTIME_ONLY_CHECKS = [
  NON_BLANK_TEXT_CHECK,
] as const;

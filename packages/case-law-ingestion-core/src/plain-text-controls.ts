export const PLAIN_TEXT_CONTROL_CHARACTER_REASON = "control-character";

// The plain-text boundary preserves the conventional line and tab controls.
const FIRST_C0 = 0;
const LAST_C0 = 0x1f;
const TAB = 0x09;
const LF = 0x0a;
const CR = 0x0d;

export const DISALLOWED_PLAIN_TEXT_CONTROL_CHARACTERS = Array.from(
  { length: LAST_C0 - FIRST_C0 + 1 },
  (_, code) => code + FIRST_C0,
)
  .filter((code) => code !== TAB && code !== LF && code !== CR)
  .map((code) => String.fromCodePoint(code))
  .join("");

const disallowed = new RegExp(
  `[${DISALLOWED_PLAIN_TEXT_CONTROL_CHARACTERS}]`,
  "u",
);

export const containsPlainTextControlCharacter = (text: string): boolean =>
  disallowed.test(text);

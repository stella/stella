// parser-output-unchanged: regExpEscape returns the same output as native RegExp.escape, which every moved call site used before.
/**
 * The one escaper for text that becomes part of a pattern.
 *
 * Every call site builds a regular expression around something a document or
 * a user wrote, so each needed the same escape and each had written it out.
 * Two spellings of this is one spelling too many: the character class is the
 * contract, and a call site that escapes one character fewer matches things
 * its author never meant it to.
 */
export const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const SYNTAX_CHARACTERS = new Set("^$\\.*+?()[]{}|/");
const CONTROL_ESCAPES = new Map([
  ["\t", "\\t"],
  ["\n", "\\n"],
  ["\v", "\\v"],
  ["\f", "\\f"],
  ["\r", "\\r"],
]);
// `\s` is the spec's WhiteSpace and LineTerminator; `\p{Cs}` is a lone
// surrogate. No astral code point is in either set, so every escape below
// encodes one UTF-16 unit.
const HEX_ESCAPED = /^[\s,\-=<>#&!%:;@~'`"\p{Cs}]$/u;
const LEADING_HEX_ESCAPED = /^[\dA-Za-z\s,\-=<>#&!%:;@~'`"\p{Cs}]$/u;

const escapeCodePoint = (character: string, hexEscaped: RegExp): string => {
  if (SYNTAX_CHARACTERS.has(character)) {
    return `\\${character}`;
  }
  const control = CONTROL_ESCAPES.get(character);
  if (control !== undefined) {
    return control;
  }
  const codePoint = character.codePointAt(0);
  if (codePoint === undefined || !hexEscaped.test(character)) {
    return character;
  }
  return codePoint <= 0xff
    ? `\\x${codePoint.toString(16).padStart(2, "0")}`
    : `\\u${codePoint.toString(16).padStart(4, "0")}`;
};

/**
 * The output of ES2025 `RegExp.escape`, without the native API.
 *
 * Native `RegExp.escape` needs Chromium 136, Firefox 134 or Safari 18.2; an
 * older engine throws when a module that calls it loads. Use this where the
 * pattern needs the native contract that `escapeRegExp` does not give: the
 * result is safe inside a character class, and it cannot join a preceding
 * `\x`, `\u` or back-reference.
 */
export const regExpEscape = (value: string): string =>
  Array.from(value, (character, index) =>
    escapeCodePoint(character, index === 0 ? LEADING_HEX_ESCAPED : HEX_ESCAPED),
  ).join("");

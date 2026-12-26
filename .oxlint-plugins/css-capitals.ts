// Tailwind's `uppercase` (and `[text-transform:uppercase]`) in a class string,
// and the CSS declaration behind it. Shared by the no-css-capitals oxlint rule
// and the landing's `.astro` check (which oxlint cannot parse), so the two
// cannot drift.

import { classBaseName, classTokens } from "./utils.ts";

const CAPITALS_UTILITY =
  /^!?(?:uppercase|\[text-transform:_*uppercase_*\])!?$/u;

// Letter spacing that opens capitals up. Negative tracking and `inherit` are
// not there for the capitals, so they stay.
const OPEN_TRACKING_UTILITY =
  /^!?tracking-(?:wide|wider|widest|\[\.?\d[^\]]*\])!?$/u;

const CAPITALS_DECLARATION = /text-transform\s*:\s*uppercase/iu;

// A string that names one of these beside `uppercase` is a class list, not a
// sentence about capital letters.
const TYPICAL_UTILITY =
  /^-?(?:text|font|tracking|leading|[pm][xytbse]?|gap|bg|border|rounded|flex|inline|items|justify|size|min|max|w|h)-[^\s]+$/u;
const CLASS_LIKE_TOKEN = /^[!@*[a-z-][^\s;"'<>]*$/u;

const capitalises = (token: string): boolean =>
  CAPITALS_UTILITY.test(classBaseName(token)) ||
  CAPITALS_UTILITY.test(token.slice(token.lastIndexOf(":[") + 1));

const variantsOf = (token: string): string =>
  token.slice(0, token.length - classBaseName(token).length);

/** Whether a string known to hold classes sets its text in capitals. */
export const hasCapitalsClass = (classes: string): boolean =>
  classTokens(classes).some(capitalises);

/** Whether CSS text (a style block or an inline style) sets capitals. */
export const hasCapitalsDeclaration = (css: string): boolean =>
  CAPITALS_DECLARATION.test(css);

/** Whether a string of unknown use reads as a list of utilities. */
export const looksLikeClasses = (value: string): boolean => {
  const tokens = value.split(/\s+/u).filter(Boolean);
  return (
    tokens.every((token) => CLASS_LIKE_TOKEN.test(token)) &&
    tokens.some((token) => TYPICAL_UTILITY.test(classBaseName(token)))
  );
};

/**
 * The classes without their capitals, and without the open letter spacing
 * under the same variants: that spacing was there for the capitals.
 */
export const withoutCapitals = (classes: string): string => {
  // Tokens at the even positions, the whitespace between them at the odd ones.
  const parts = classes.split(/(\s+)/u);
  const capitalVariants = new Set(
    parts.filter(capitalises).map((token) => variantsOf(token)),
  );
  const kept: string[] = [];
  for (let index = 0; index < parts.length; index += 2) {
    const token = parts[index] ?? "";
    const served =
      capitalises(token) ||
      (OPEN_TRACKING_UTILITY.test(classBaseName(token)) &&
        capitalVariants.has(variantsOf(token)));
    if (served) {
      continue;
    }
    if (kept.length > 0) {
      kept.push(parts[index - 1] ?? "");
    }
    kept.push(token);
  }
  return kept.join("");
};

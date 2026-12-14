/**
 * How `us-code-sections.ts` holds a title's sections in printed order, small
 * enough for a page in the browser. A section opens with how far its number
 * lies past the one before it (`2` for 1983 after 1981), or with `=` and the
 * number where it lies before it; what follows the number comes after that.
 * One on the same number is what follows alone (`a`, `e-2`), and `1~18` stands
 * for the next number and the 18 after it.
 */

import { panic } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";

/**
 * Stands between the two ends of a repealed run whose heading does not say
 * which sections it covers (`343a...343c-1`).
 */
export const UNCOUNTED_SECTIONS = "*";

const TOKEN =
  /^(?!$)(?:(?<gap>\d+)|=(?<number>\d+))?(?:~(?<more>\d+)|(?<rest>[a-zA-Z-].*)?)$/u;
const SECTION = /^(?<number>\d+)(?<rest>.*)$/u;

const wholeNumber = (digits: string | undefined): number =>
  digits === undefined
    ? 0
    : (parseIntegerToken(digits, { sign: "unsigned" }).unwrapOr(null) ??
      panic(`No number: ${digits}`));

/** The sections and uncounted runs of a title, as the module holds it. */
export const decodeSections = (held: string): string[] => {
  if (held === "") {
    return [];
  }
  let last = 0;
  return held.split(" ").flatMap((token) => {
    if (token === UNCOUNTED_SECTIONS) {
      return [token];
    }
    const {
      gap,
      number,
      more,
      rest = "",
    } = TOKEN.exec(token)?.groups ?? panic(`No section: ${token}`);
    const first =
      number === undefined ? last + wholeNumber(gap) : wholeNumber(number);
    const count = wholeNumber(more) + 1;
    last = first + count - 1;
    return Array.from(
      { length: count },
      (_, at) => `${String(first + at)}${rest}`,
    );
  });
};

/** The inverse of `decodeSections`. */
export const encodeSections = (sections: readonly string[]): string => {
  const tokens: { opening: string; rest: string; more: number }[] = [];
  let last = 0;
  for (const section of sections) {
    if (section === UNCOUNTED_SECTIONS) {
      tokens.push({ opening: section, rest: "", more: 0 });
      continue;
    }
    const { number: digits, rest = "" } =
      SECTION.exec(section)?.groups ?? panic(`No section: ${section}`);
    const number = wholeNumber(digits);
    const gap = number - last;
    const run = tokens.at(-1);
    last = number;
    if (
      gap === 1 &&
      rest === "" &&
      run !== undefined &&
      run.rest === "" &&
      run.opening !== UNCOUNTED_SECTIONS
    ) {
      run.more += 1;
      continue;
    }
    const opening = gap < 0 ? `=${String(number)}` : String(gap);
    tokens.push({
      opening: gap === 0 && rest !== "" ? "" : opening,
      rest,
      more: 0,
    });
  }
  return tokens
    .map(({ opening, rest, more }) =>
      more === 0 ? `${opening}${rest}` : `${opening}~${String(more)}`,
    )
    .join(" ");
};

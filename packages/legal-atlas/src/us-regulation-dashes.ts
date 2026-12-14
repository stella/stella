/**
 * What a dash after a section of the Code of Federal Regulations can be: part
 * of the section's own number (`31.205-41`) or the sign of a range whose far
 * end is printed by its last digits (`404.1545-46`). The publisher's list of
 * the sections in force tells the two apart where anything does.
 */

import { parseIntegerToken } from "@stll/agent-input/numeric-token";

import { decodeSections } from "./us-code-section-codec";
import { US_REGULATION_PARTS } from "./us-regulation-parts";
import { rangeEndAfterDash } from "./us-regulation-range-end";

/**
 * Whether a part has sections with a dash in their number: `never` where it
 * has sections in force and none of them does, `sometimes` where one or more
 * does, and `unlisted` where no section of the part is in force, so that
 * nothing is known of the ones it had.
 */
export type DashedSections = "never" | "sometimes" | "unlisted";

type TitleParts = {
  never: ReadonlySet<string>;
  sometimes: ReadonlySet<string>;
  /** The sections in force whose dash cannot be a range's, as printed. */
  certain: ReadonlySet<string>;
};

/** `1~14`: whole numbers one after another. */
const RUN = /^(?<first>\d+)~(?<last>\d+)$/u;

const wholeNumber = (digits: string | undefined): number | null =>
  parseIntegerToken(digits, { sign: "unsigned" }).unwrapOr(null);

const decodeTails = (held: string): string[] =>
  held.split(",").flatMap((tail) => {
    const run = RUN.exec(tail)?.groups;
    const first = wholeNumber(run?.["first"]);
    const last = wholeNumber(run?.["last"]);
    return first === null || last === null
      ? [tail]
      : Array.from({ length: last - first + 1 }, (_, at) => String(first + at));
  });

/** `31.205-1~14,41 31.206-2` as its sections. */
const decodeCertain = (held: string): string[] =>
  held.split(" ").flatMap((group) => {
    const dash = group.lastIndexOf("-");
    return decodeTails(group.slice(dash + 1)).map(
      (tail) => `${group.slice(0, dash)}-${tail}`,
    );
  });

const HELD = new Map<
  string,
  { never: string; sometimes: string; certain: string }
>(Object.entries(US_REGULATION_PARTS.titles));
const decoded = new Map<number, TitleParts>();

const titleParts = (title: number): TitleParts | null => {
  const known = decoded.get(title);
  if (known !== undefined) {
    return known;
  }
  const held = HELD.get(String(title));
  if (held === undefined) {
    return null;
  }
  const parts = {
    never: new Set(decodeSections(held.never)),
    sometimes: new Set(decodeSections(held.sometimes)),
    certain: new Set(decodeCertain(held.certain)),
  };
  decoded.set(title, parts);
  return parts;
};

export const dashedSectionsOfPart = (
  title: number,
  part: string,
): DashedSections => {
  const parts = titleParts(title);
  if (parts?.sometimes.has(part) === true) {
    return "sometimes";
  }
  return parts?.never.has(part) === true ? "never" : "unlisted";
};

type PrintedDash = {
  title: number;
  part: string;
  /** The number before the dash, without its part: `205`, `401(k)`. */
  near: string;
  /** The digits after the dash, and the letter after them. */
  tail: string;
};

/**
 * Whether a dash in a part with dashed sections can only be a section's own,
 * after a sign for several: no section lies where a range would end, because
 * the digits after the dash do not run past the ones they would replace
 * (`240.10b-5`), or because the list has this very section in force and none
 * where the range would end (`31.205-41`, beside no 31.241).
 */
export const isOwnDash = ({ title, part, near, tail }: PrintedDash): boolean =>
  rangeEndAfterDash(near, tail) === null ||
  titleParts(title)?.certain.has(`${part}.${near}-${tail}`) === true;

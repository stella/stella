/**
 * The sections of the United States Code in the order its publisher prints
 * them, for what a citation alone does not say: whether a dashed number is a
 * section, and which sections a range runs over.
 *
 * Apart from the reader (`us-code-citations.ts`) because of its size: a page
 * in the browser reads citations without it.
 */

import { parseIntegerToken } from "@stll/agent-input/numeric-token";

import type { UsCodeSectionList } from "./us-code-section-range";
import { US_CODE_SECTIONS } from "./us-code-sections";

/**
 * Stands between the two ends of a repealed run whose heading does not say
 * which sections it covers (`343a...343c-1`).
 */
const UNCOUNTED = "*";
/** `1331~1349`: whole numbers printed one after another. */
const NUMBERS = /^(?<first>\d+)~(?<last>\d+)$/u;

const wholeNumber = (digits: string | undefined): number | null =>
  parseIntegerToken(digits, { sign: "unsigned" }).unwrapOr(null);

type TitleSections = {
  order: readonly string[];
  places: ReadonlyMap<string, number>;
  /** The numbers dashed sections are inserted after. */
  insertedAfter: ReadonlySet<string>;
  /** The sections with letters before a dash, without them: `2000-5`. */
  unlettered: ReadonlySet<string>;
  /** How many uncounted runs open before each place. */
  uncounted: readonly number[];
};

const LETTERED_DASHED = /^(?<near>\d+)[a-z]+(?<tail>-.+)$/u;

const decode = (printed: string): TitleSections => {
  const order: string[] = [];
  const uncounted: number[] = [];
  let runs = 0;
  const add = (section: string): void => {
    order.push(section);
    uncounted.push(runs);
  };
  for (const token of printed.split(" ")) {
    const run = NUMBERS.exec(token)?.groups;
    const first = wholeNumber(run?.["first"]);
    const last = wholeNumber(run?.["last"]);
    if (first !== null && last !== null) {
      for (let number = first; number <= last; number += 1) {
        add(String(number));
      }
    } else if (token === UNCOUNTED) {
      runs += 1;
    } else {
      add(token);
    }
  }
  return {
    order,
    uncounted,
    places: new Map(order.map((section, place) => [section, place])),
    insertedAfter: new Set(
      order.flatMap((section) => {
        const dash = section.lastIndexOf("-");
        return dash === -1 ? [] : [section.slice(0, dash)];
      }),
    ),
    unlettered: new Set(
      order.flatMap((section) => {
        const { near, tail } = LETTERED_DASHED.exec(section)?.groups ?? {};
        return near === undefined || tail === undefined
          ? []
          : [`${near}${tail}`];
      }),
    ),
  };
};

const PRINTED = new Map<string, string>(
  Object.entries(US_CODE_SECTIONS.titles),
);
const decoded = new Map<number, TitleSections>();

const titleSections = (title: number): TitleSections | null => {
  const known = decoded.get(title);
  if (known !== undefined) {
    return known;
  }
  const printed = PRINTED.get(String(title));
  if (printed === undefined) {
    return null;
  }
  const sections = decode(printed);
  decoded.set(title, sections);
  return sections;
};

/** The publisher's list, as the citation reader asks it. */
export const US_CODE_SECTION_LIST: UsCodeSectionList = {
  names: (title, section) => titleSections(title)?.places.has(section) ?? false,
  insertsAfter: (title, base) =>
    titleSections(title)?.insertedAfter.has(base) ?? false,
  insertsLettered: (title, near, tail) =>
    titleSections(title)?.unlettered.has(`${near}-${tail}`) ?? false,
};

/** The release the list was derived from and the digest of what it lists. */
export const US_CODE_SECTION_LIST_RELEASE = US_CODE_SECTIONS.releasePoint;
export const US_CODE_SECTION_LIST_DIGEST = US_CODE_SECTIONS.digest;

type RangeOfSections = {
  title: number;
  from: string;
  to: string;
  /** Most sections, both ends included, a range may run over. */
  maxSections: number;
};

type SectionsOfRange =
  /** Every section from `from` to `to`, both included, in printed order. */
  | { type: "listed"; sections: readonly string[] }
  | { type: "wide" }
  /** An end the title does not list, or a run between them it does not count. */
  | { type: "unlisted" };

export const sectionsOfRange = ({
  title,
  from,
  to,
  maxSections,
}: RangeOfSections): SectionsOfRange => {
  const sections = titleSections(title);
  const first = sections?.places.get(from);
  const last = sections?.places.get(to);
  if (
    sections === null ||
    first === undefined ||
    last === undefined ||
    last < first
  ) {
    return { type: "unlisted" };
  }
  if (last - first + 1 > maxSections) {
    return { type: "wide" };
  }
  return sections.uncounted[first] === sections.uncounted[last]
    ? { type: "listed", sections: sections.order.slice(first, last + 1) }
    : { type: "unlisted" };
};

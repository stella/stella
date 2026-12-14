/**
 * The sections of the United States Code in the order its publisher prints
 * them, for what a citation alone does not say: whether a dashed number is a
 * section, and which sections a range runs over.
 */

import { decodeSections, UNCOUNTED_SECTIONS } from "./us-code-section-codec";
import { US_CODE_SECTIONS } from "./us-code-sections";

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

const decode = (held: string): TitleSections => {
  const order: string[] = [];
  const uncounted: number[] = [];
  let runs = 0;
  for (const section of decodeSections(held)) {
    if (section === UNCOUNTED_SECTIONS) {
      runs += 1;
    } else {
      order.push(section);
      uncounted.push(runs);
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

const HELD = new Map<string, string>(Object.entries(US_CODE_SECTIONS.titles));
const decoded = new Map<number, TitleSections>();

const titleSections = (title: number): TitleSections | null => {
  const known = decoded.get(title);
  if (known !== undefined) {
    return known;
  }
  const held = HELD.get(String(title));
  if (held === undefined) {
    return null;
  }
  const sections = decode(held);
  decoded.set(title, sections);
  return sections;
};

/** The publisher's list, as the citation reader asks it. */
export const US_CODE_SECTION_LIST = {
  /** Whether the title lists `section`, repealed or in force. */
  names: (title: number, section: string): boolean =>
    titleSections(title)?.places.has(section) ?? false,
  /** Whether the title lists dashed sections after `base` (`2000e-2`). */
  insertsAfter: (title: number, base: string): boolean =>
    titleSections(title)?.insertedAfter.has(base) ?? false,
  /**
   * Whether the title lists `near`, letters, a dash and `tail` as one section:
   * 2000e-5 for `2000` and `5`, which a print that lost the letter leaves.
   */
  insertsLettered: (title: number, near: string, tail: string): boolean =>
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

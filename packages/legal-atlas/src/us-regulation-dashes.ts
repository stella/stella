/**
 * Which dashes the Code of Federal Regulations prints inside a section's
 * number (`31.205-41`), from the publisher's list of the sections in force.
 */

import { panic } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";

import { decodeSections } from "./us-code-section-codec";
import { US_REGULATION_PARTS } from "./us-regulation-parts";

type TitleSections = {
  /** The parts with a section in force. */
  parts: ReadonlySet<string>;
  /** The sections in force with a dash, including any parenthesized labels. */
  dashed: ReadonlySet<string>;
  /** The ones among them that print like a range to another section in force. */
  ranges: ReadonlySet<string>;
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
export const decodeDashedSections = (held: string): string[] =>
  held === ""
    ? []
    : held.split(" ").flatMap((group) => {
        const dash = group.lastIndexOf("-");
        return decodeTails(group.slice(dash + 1)).map(
          (tail) => `${group.slice(0, dash)}-${tail}`,
        );
      });

const HELD = new Map<string, { parts: string; dashed: string; ranges: string }>(
  Object.entries(US_REGULATION_PARTS.titles),
);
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
  const sections = {
    parts: new Set(decodeSections(held.parts)),
    dashed: new Set(decodeDashedSections(held.dashed)),
    ranges: new Set(decodeDashedSections(held.ranges)),
  };
  decoded.set(title, sections);
  return sections;
};

/** Whether a part of the regulations has a section in force. */
export const isRegulationPart = (title: number, part: string): boolean =>
  titleSections(title)?.parts.has(part) === true;

/**
 * Whether the publisher's list has a section with a dash: `alone` where no
 * range could be meant by the same print, and `range` where the section a
 * range would end on is in force too (`31.201-3`, beside 31.203).
 */
export const dashedSectionInForce = (
  title: number,
  section: string,
): "alone" | "range" | "none" => {
  const sections = titleSections(title);
  if (sections?.dashed.has(section) !== true) {
    return "none";
  }
  return sections.ranges.has(section) ? "range" : "alone";
};

export const TEMPORARY_DESIGNATION = "(T)";

// Anchors and standalone references carry no title. Limit their lookups
// to the titles that actually print this designation.
const temporaryTitles = [...HELD].flatMap(([title, { dashed }]) =>
  dashed.includes(TEMPORARY_DESIGNATION)
    ? [wholeNumber(title) ?? panic(`Invalid CFR title ${title}`)]
    : [],
);

export const hasValidTemporaryDesignation = (
  section: string,
  title: number | null,
): boolean =>
  !section.endsWith(TEMPORARY_DESIGNATION) ||
  (title === null
    ? temporaryTitles.some(
        (candidate) => dashedSectionInForce(candidate, section) !== "none",
      )
    : dashedSectionInForce(title, section) !== "none");

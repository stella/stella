/**
 * Derives `src/us-regulation-parts.ts`: the parts of the Code of Federal
 * Regulations with a section in force, the sections printed with a dash
 * (`31.205-41`), and which of those print like a range.
 *
 * Download the structure of each title at one date from the publisher
 * (https://www.ecfr.gov/api/versioner/v1/structure/<date>/title-<n>.json) as
 * `title-<n>.json`, and run
 *
 *   bun scripts/us-regulation-parts.ts <date> <directory> [--fewer-sections]
 *
 * from this package. It fails where a title lost more than 2 % of the sections
 * the committed list holds; the flag accepts the loss after a look at it.
 * Nothing here runs in CI.
 */

import { panic } from "better-result";
import { readdirSync } from "node:fs";
import path from "node:path";

import { sha256Hex } from "@stll/sha256/node";

import { encodeSections } from "../src/us-code-section-codec";
import { US_REGULATION_PARTS } from "../src/us-regulation-parts";

const FILE = /^title-(?<title>[1-9]\d?)\.json$/u;
const DATE = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/u;
const FEWER_SECTIONS = "--fewer-sections";
const TITLES = 50;
/** The titles the Code of Federal Regulations leaves empty. */
const RESERVED_TITLES: readonly number[] = [35];

const SECTION = /^(?<part>\d+[a-zA-Z]?)\.(?<number>\d.*)$/u;
/** The form the reader takes: digits, letters, a dash, digits, a letter. */
const PLAIN_DASHED =
  /^(?<digits>\d+)(?<letters>[a-zA-Z]*)-(?<last>\d+)(?<letter>[a-zA-Z]?)$/u;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The sections in force under a node of the publisher's structure. */
export const sectionsOfStructure = (node: unknown): string[] => {
  if (!isRecord(node) || node["reserved"] === true) {
    return [];
  }
  const { type, identifier, children } = node;
  return [
    ...(type === "section" && typeof identifier === "string"
      ? [identifier]
      : []),
    ...(Array.isArray(children) ? children.flatMap(sectionsOfStructure) : []),
  ];
};

const inNumberOrder = (left: string, right: string): number =>
  Number.parseInt(left, 10) - Number.parseInt(right, 10) ||
  (left < right ? -1 : 1);

/** What follows the dash in one base's sections, in order: `1~14,41`. */
const encodeTails = (tails: readonly string[]): string => {
  const runs: { first: string; last: string }[] = [];
  for (const tail of tails.toSorted(inNumberOrder)) {
    const run = runs.at(-1);
    if (run !== undefined && String(Number(run.last) + 1) === tail) {
      run.last = tail;
    } else {
      runs.push({ first: tail, last: tail });
    }
  }
  return runs
    .map(({ first, last }) => (first === last ? first : `${first}~${last}`))
    .join(",");
};

const encodeParts = (parts: ReadonlySet<string>): string =>
  encodeSections([...parts].toSorted(inNumberOrder));

/** Sections with a dash as `31.205-1~14,41 31.206-2`. */
const encodeDashed = (sections: ReadonlySet<string>): string => {
  const tails = new Map<string, string[]>();
  for (const section of sections) {
    const dash = section.lastIndexOf("-");
    const base = section.slice(0, dash);
    tails.set(base, [...(tails.get(base) ?? []), section.slice(dash + 1)]);
  }
  return [...tails]
    .toSorted(([left], [right]) => inNumberOrder(left, right))
    .map(([base, held]) => `${base}-${encodeTails(held)}`)
    .join(" ");
};

/**
 * The number a range from `near` would end on if the digits after a dash stood
 * for its last ones: 46 after 1545 is 1546, and 12 after 9 is 12. Null where
 * they are lower than the ones they would replace, so that no range is printed
 * so. The last digits again (`340-340a`) can lead to a section beside it.
 */
const rangeEndAfterDash = (near: string, digits: string): string | null => {
  const replaced = near.slice(-digits.length);
  return digits.padStart(replaced.length, "0") <
    replaced.padStart(digits.length, "0")
    ? null
    : `${near.slice(0, -digits.length)}${digits}`;
};

export type TitleParts = {
  /** How many sections the structure has in force, of every form. */
  sections: number;
  /** The parts with a section in force. */
  parts: string;
  /** The sections in force with a dash, including parenthesized designators. */
  dashed: string;
  /**
   * The ones among them that print like a range to another section in force:
   * 31.201-3, where 31.203 is in force too.
   */
  ranges: string;
};

/** What the module holds of one title's sections in force. */
export const partsOfSections = (sections: readonly string[]): TitleParts => {
  const inForce = new Set(sections);
  const parts = new Set<string>();
  const dashed = new Set<string>();
  const ranges = new Set<string>();
  for (const section of inForce) {
    const { part, number } = SECTION.exec(section)?.groups ?? {};
    if (part === undefined || number === undefined) {
      continue;
    }
    parts.add(part);
    // A parenthesized designator cannot be a shortened numeric range.
    // Keep the entire publisher spelling, including a final (T).
    if (number.includes("(") && number.includes("-")) {
      dashed.add(section);
      continue;
    }
    const {
      digits,
      letters,
      last,
      letter = "",
    } = PLAIN_DASHED.exec(number)?.groups ?? {};
    if (digits === undefined || last === undefined) {
      continue;
    }
    dashed.add(section);
    // Digits after letters replace the whole number (`10a-10b`), if any.
    const lettered = Number(last) < Number(digits) ? null : last;
    const end = letters === "" ? rangeEndAfterDash(digits, last) : lettered;
    if (
      end !== null &&
      (inForce.has(`${part}.${end}`) || inForce.has(`${part}.${end}${letter}`))
    ) {
      ranges.add(section);
    }
  }
  return {
    sections: inForce.size,
    parts: encodeParts(parts),
    dashed: encodeDashed(dashed),
    ranges: encodeDashed(ranges),
  };
};

/** One section of every kind the rules above tell apart. */
const RULES_SAMPLE = {
  type: "title",
  children: [
    ...[
      "1.61-1",
      "1.61-2T",
      "1.71-2T",
      "1.72",
      "1.401(k)-1",
      "1a.5",
      "15.300",
      "15.300-8",
      "15.308",
      "31.205-41",
      "31.205-42",
      "86.1811-04",
      "240.10b-5",
      "240.13d-102",
      "240.15c2-11",
      "404.1545",
      "404.1546",
      "721.10-721.12",
    ].map((identifier) => ({ type: "section", identifier })),
    { type: "section", identifier: "405.1-2", reserved: true },
  ],
};

type TitlesParts = Readonly<Record<string, TitleParts>>;

/**
 * The digest the module records: of its titles as it holds them, and of what
 * the rules that derived them make of one sample. A changed rule thus needs
 * the list derived anew.
 */
export const digestOfParts = (
  titles: TitlesParts,
  rules: (sections: readonly string[]) => TitleParts = partsOfSections,
): string =>
  sha256Hex(
    JSON.stringify({
      rules: rules(sectionsOfStructure(RULES_SAMPLE)),
      titles: Object.entries(titles),
    }),
  );

/** The titles in order, or the reason the directory does not hold them all. */
export const titlesOfFiles = (
  names: readonly string[],
): { title: number; name: string }[] => {
  const files = names
    .flatMap((name) => {
      const title = FILE.exec(name)?.groups?.["title"];
      return title === undefined ? [] : [{ title: Number(title), name }];
    })
    .toSorted((left, right) => left.title - right.title);
  const held = new Set(files.map(({ title }) => title));
  const missing = Array.from({ length: TITLES }, (_, at) => at + 1).filter(
    (title) => !held.has(title) && !RESERVED_TITLES.includes(title),
  );
  return missing.length > 0
    ? panic(`No structure for title ${missing.join(", ")}`)
    : files;
};

/** The share of a title's sections that may go without a look at it. */
const LOSS_MAX = 0.02;

type CheckedTitle = {
  title: number;
  name: string;
  structure: unknown;
  /** The sections the committed list holds of the title, if it has it. */
  before: number | undefined;
  fewerSections: "accepted" | "refused";
};

/** A title's parts, or the reason its file is not the whole title. */
export const partsOfFile = ({
  title,
  name,
  structure,
  before = 0,
  fewerSections,
}: CheckedTitle): TitleParts => {
  if (!isRecord(structure) || structure["identifier"] !== String(title)) {
    return panic(`${name} is not the structure of title ${String(title)}`);
  }
  const parts = partsOfSections(sectionsOfStructure(structure));
  if (parts.sections === 0) {
    panic(`${name} has no section in force`);
  }
  if (fewerSections === "refused" && parts.sections < before * (1 - LOSS_MAX)) {
    panic(
      `${name} has ${String(parts.sections)} sections, the committed list ${String(before)}: check the file, then pass ${FEWER_SECTIONS}`,
    );
  }
  return parts;
};

type ModuleParts = { date: string; titles: TitlesParts };

/** A number as source code prints it: `23_423`. */
const numeral = (value: number): string =>
  value < 10_000
    ? String(value)
    : value.toLocaleString("en-US").replaceAll(",", "_");

const moduleOf = ({
  date,
  titles,
}: ModuleParts): string => `// Generated by scripts/us-regulation-parts.ts; do not edit by hand.

/**
 * The Code of Federal Regulations, by title, from the publisher's structure of
 * the date named here: how many sections are in force, the parts with one, the
 * sections printed with a dash, and the ones among these that print like a
 * range to another section. Parts are held as \`us-code-section-codec.ts\` says;
 * \`31.205-1~14,41\` is 31.205-1 to 31.205-14 and 31.205-41.
 * \`us-regulation-dashes.ts\` reads it.
 */
export const US_REGULATION_PARTS = {
  date: "${date}",
  digest: "${digestOfParts(titles)}",
  titles: {
${Object.entries(titles)
  .map(
    ([title, { sections, parts, dashed, ranges }]) =>
      `    ${title}: {\n      sections: ${numeral(sections)},\n      parts: "${parts}",\n      dashed: "${dashed}",\n      ranges: "${ranges}",\n    },`,
  )
  .join("\n")}
  },
} as const;
`;

if (import.meta.main) {
  const [date, directory, flag] = Bun.argv.slice(2);
  if (
    date === undefined ||
    directory === undefined ||
    !DATE.test(date) ||
    (flag !== undefined && flag !== FEWER_SECTIONS)
  ) {
    panic("Name the date (2026-12-01) and the directory of the structures");
  }
  const committed = new Map(Object.entries(US_REGULATION_PARTS.titles));
  const titles: [title: string, parts: TitleParts][] = [];
  for (const { title, name } of titlesOfFiles(readdirSync(directory))) {
    const structure: unknown = await Bun.file(
      path.join(directory, name),
    ).json();
    titles.push([
      String(title),
      partsOfFile({
        title,
        name,
        structure,
        before: committed.get(String(title))?.sections,
        fewerSections: flag === undefined ? "refused" : "accepted",
      }),
    ]);
  }
  await Bun.write(
    path.join(import.meta.dir, "../src/us-regulation-parts.ts"),
    moduleOf({ date, titles: Object.fromEntries(titles) }),
  );
}

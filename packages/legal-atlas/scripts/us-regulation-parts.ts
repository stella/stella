/**
 * Derives `src/us-regulation-parts.ts`: which parts of the Code of Federal
 * Regulations number sections with a dash (`31.205-41`), and which of those
 * sections no range could be taken for.
 *
 * Download the structure of each title at one date from the publisher
 * (https://www.ecfr.gov/api/versioner/v1/structure/<date>/title-<n>.json) as
 * `title-<n>.json`, and run
 *
 *   bun scripts/us-regulation-parts.ts <date> <directory>
 *
 * from this package. Nothing here runs in CI.
 */

import { panic } from "better-result";
import { readdirSync } from "node:fs";
import path from "node:path";

import { sha256Hex } from "@stll/sha256/node";

import { encodeSections } from "../src/us-code-section-codec";
import { rangeEndAfterDash } from "../src/us-regulation-range-end";

const FILE = /^title-(?<title>[1-9]\d?)\.json$/u;
const DATE = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/u;
const TITLES = 50;
/** The titles the Code of Federal Regulations leaves empty. */
const RESERVED_TITLES: readonly number[] = [35];

const SECTION = /^(?<part>\d+[a-zA-Z]?)\.(?<number>\d.*)$/u;
const DASHED = /^(?<near>.+)-(?<tail>\d+[a-zA-Z]?)$/u;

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

export type TitleParts = {
  /** The parts with sections in force and no dash in any. */
  never: string;
  /** The parts with a dash in one section in force or more. */
  sometimes: string;
  /**
   * The sections in force whose digits after the dash run past the ones they
   * would replace in a range, where no section is in force at the range's end.
   */
  certain: string;
};

/** What the module holds of one title's sections in force. */
export const partsOfSections = (sections: readonly string[]): TitleParts => {
  const inForce = new Set(sections);
  const never = new Set<string>();
  const sometimes = new Set<string>();
  const certain = new Map<string, string[]>();
  for (const section of sections) {
    const { part, number } = SECTION.exec(section)?.groups ?? {};
    if (part === undefined || number === undefined) {
      continue;
    }
    // `721.10-721.12`: one heading over several reserved or repealed sections.
    if (!number.includes("-") || number.includes(`-${part}.`)) {
      never.add(part);
      continue;
    }
    sometimes.add(part);
    const { near, tail } = DASHED.exec(number)?.groups ?? {};
    if (near === undefined || tail === undefined) {
      continue;
    }
    const end = rangeEndAfterDash(near, tail);
    if (
      end !== null &&
      !inForce.has(`${part}.${end}`) &&
      !inForce.has(`${part}.${end}${tail.replace(/^\d+/u, "")}`)
    ) {
      const base = `${part}.${near}`;
      certain.set(base, [...(certain.get(base) ?? []), tail]);
    }
  }
  return {
    never: encodeParts(never.difference(sometimes)),
    sometimes: encodeParts(sometimes),
    certain: [...certain]
      .toSorted(([left], [right]) => inNumberOrder(left, right))
      .map(([base, tails]) => `${base}-${encodeTails(tails)}`)
      .join(" "),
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

type ModuleParts = { date: string; titles: TitlesParts };

const moduleOf = ({
  date,
  titles,
}: ModuleParts): string => `// Generated by scripts/us-regulation-parts.ts; do not edit by hand.

/**
 * The parts of the Code of Federal Regulations, by title, from the publisher's
 * structure of the date named here: the ones that never number a section in
 * force with a dash, the ones that sometimes do, and the sections among these
 * that are certain to be no range. Parts are held as \`us-code-section-codec.ts\`
 * says; \`31.205-1~14,41\` is 31.205-1 to 31.205-14 and 31.205-41.
 * \`us-regulation-dashes.ts\` reads it.
 */
export const US_REGULATION_PARTS = {
  date: "${date}",
  digest: "${digestOfParts(titles)}",
  titles: {
${Object.entries(titles)
  .map(
    ([title, { never, sometimes, certain }]) =>
      `    ${title}: {\n      never: "${never}",\n      sometimes: "${sometimes}",\n      certain: "${certain}",\n    },`,
  )
  .join("\n")}
  },
} as const;
`;

if (import.meta.main) {
  const [date, directory] = Bun.argv.slice(2);
  if (date === undefined || directory === undefined || !DATE.test(date)) {
    panic("Name the date (2026-12-01) and the directory of the structures");
  }
  const titles: [title: string, parts: TitleParts][] = [];
  for (const { title, name } of titlesOfFiles(readdirSync(directory))) {
    const structure: unknown = await Bun.file(
      path.join(directory, name),
    ).json();
    const sections = sectionsOfStructure(structure);
    if (sections.length === 0) {
      panic(`${name} has no section in force`);
    }
    titles.push([String(title), partsOfSections(sections)]);
  }
  await Bun.write(
    path.join(import.meta.dir, "../src/us-regulation-parts.ts"),
    moduleOf({ date, titles: Object.fromEntries(titles) }),
  );
}

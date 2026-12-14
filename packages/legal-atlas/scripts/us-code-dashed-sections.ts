/**
 * Derives `src/us-code-dashed-sections.ts`: the sections the United States
 * Code prints with a dash that a range could be read into.
 *
 * Download a release point's XML from the publisher
 * (https://uscode.house.gov/download/download.shtml), unpack it, and run
 *
 *   bun scripts/us-code-dashed-sections.ts <directory of usc*.xml>
 *
 * from this package. The release point is recorded with the list, so a new
 * one shows as a diff. Nothing here runs in CI.
 */

import { panic } from "better-result";
import { readdirSync } from "node:fs";
import path from "node:path";

import { farEndOfRange } from "../src/us-code-section-range";

const DASHES = /[‐-—−]/gu;
const ADDRESS = /^\/us\/usc\/t(?<title>[1-9]\d?)\/s(?<section>[^/]+)$/u;
const SECTION_TAG = /<section\b[^>]*?\sidentifier="(?<addresses>[^"]+)"/gu;
const RELEASE_POINT =
  /<docPublicationName>[^<@]*@(?<point>[^<]+)<\/docPublicationName>/u;
const DASHED = /^(?<near>.+)-(?<tail>[^-]+)$/u;
const COUNTED = /^(?<head>.*-)(?<digits>\d+)(?<letters>[a-z]?)$/u;

const LETTERS = [..."abcdefghijklmnopqrstuvwxyz"];

const integersFrom = (first: number, last: number): number[] =>
  Array.from({ length: Math.max(0, last - first + 1) }, (_, at) => first + at);

/**
 * The dashed sections a grouped address stands for: `270-1...270-3`, a run of
 * repealed sections under one heading, is 270-1, 270-2 and 270-3. Only a run
 * of one number or one letter can be counted through; of any other run the
 * two ends are certain.
 */
const sectionsOfRun = (first: string, last: string): string[] => {
  const from = COUNTED.exec(first)?.groups;
  const to = COUNTED.exec(last)?.groups;
  if (from === undefined || to === undefined || from["head"] !== to["head"]) {
    return [first, last];
  }
  const head = from["head"] ?? "";
  const [start, end] = [from["digits"] ?? "", to["digits"] ?? ""];
  const [letter, lastLetter] = [from["letters"] ?? "", to["letters"] ?? ""];
  if (letter === "" && lastLetter === "") {
    return integersFrom(Number(start), Number(end)).map(
      (number) => `${head}${String(number)}`,
    );
  }
  return start === end && letter !== "" && lastLetter !== ""
    ? LETTERS.slice(
        LETTERS.indexOf(letter),
        LETTERS.indexOf(lastLetter) + 1,
      ).map((inserted) => `${head}${start}${inserted}`)
    : [first, last];
};

/** Whether `section` would be read as a range if its title did not print it. */
export const readsAsRange = (section: string): boolean => {
  const { near, tail } = DASHED.exec(section)?.groups ?? {};
  return (
    near !== undefined &&
    tail !== undefined &&
    farEndOfRange(near, tail) !== null
  );
};

/**
 * The lettered base of a dashed section (`2000e` of `2000e-17`) whose tail
 * would close a range from the bare number.
 */
export const letteredBaseOf = (section: string): string | null => {
  const { base, number, tail } =
    /^(?<base>(?<number>\d+)[a-z]+)-(?<tail>.+)$/u.exec(section)?.groups ?? {};
  return base !== undefined &&
    number !== undefined &&
    tail !== undefined &&
    farEndOfRange(number, tail) !== null
    ? base
    : null;
};

/** What one title's XML contributes: its release point and its sections. */
export const readDashedSections = (xml: string) => {
  const sections = [...xml.matchAll(SECTION_TAG)]
    .flatMap(({ groups }) => (groups?.["addresses"] ?? "").split(" "))
    .flatMap((address) => {
      const { title, section } = ADDRESS.exec(address)?.groups ?? {};
      if (title === undefined || section === undefined) {
        return [];
      }
      const [first = "", last] = section
        .replaceAll(DASHES, () => "-")
        .toLowerCase()
        .split("...");
      return (last === undefined ? [first] : sectionsOfRun(first, last)).map(
        (number) => ({
          title,
          section: number,
        }),
      );
    });
  return {
    releasePoint: RELEASE_POINT.exec(xml)?.groups?.["point"] ?? null,
    sections: sections.filter(({ section }) => readsAsRange(section)),
    letteredBases: sections.flatMap(({ title, section }) => {
      const base = letteredBaseOf(section);
      return base === null ? [] : [{ title, section: base }];
    }),
  };
};

const collator = new Intl.Collator("en", { numeric: true });

type SectionsByTitle = Map<string, Set<string>>;

const addTo = (
  byTitle: SectionsByTitle,
  sections: readonly { title: string; section: string }[],
): void => {
  for (const { title, section } of sections) {
    byTitle.set(title, (byTitle.get(title) ?? new Set()).add(section));
  }
};

const entriesOf = (byTitle: SectionsByTitle): string =>
  [...byTitle]
    .toSorted(([left], [right]) => collator.compare(left, right))
    .map(
      ([title, sections]) =>
        `    ${title}: [${[...sections]
          .toSorted(collator.compare)
          .map((section) => `"${section}"`)
          .join(", ")}],`,
    )
    .join("\n");

type ModuleParts = {
  releasePoint: string;
  sections: SectionsByTitle;
  letteredBases: SectionsByTitle;
};

const moduleOf = ({
  releasePoint,
  sections,
  letteredBases,
}: ModuleParts): string => `// Generated by scripts/us-code-dashed-sections.ts; do not edit by hand.

/**
 * The sections of the United States Code whose printed number could also be
 * read as a range: \`5714-21\` of title 42 is one section, where \`1331-32\` of
 * title 28 is sections 1331 to 1332. By title, from the section headings of
 * the Office of the Law Revision Counsel's XML at the release point named
 * here, with the repealed, omitted and transferred sections it still prints.
 */
export const DASHED_LIKE_A_RANGE = {
  releasePoint: "${releasePoint}",
  sections: {
${entriesOf(sections)}
  },
  /**
   * Lettered numbers with dashed sections after them, which a misprinted
   * \`2000(e)-17\` hides: the digits would close a range from the bare number.
   */
  letteredBases: {
${entriesOf(letteredBases)}
  },
} as const;
`;

if (import.meta.main) {
  const directory =
    Bun.argv[2] ?? panic("Name the directory of the release point's XML");
  const sections: SectionsByTitle = new Map();
  const letteredBases: SectionsByTitle = new Map();
  const releasePoints = new Set<string>();
  for (const name of readdirSync(directory).filter((file) =>
    /^usc\d\d\.xml$/u.test(file),
  )) {
    const read = readDashedSections(
      await Bun.file(path.join(directory, name)).text(),
    );
    releasePoints.add(
      read.releasePoint ?? panic(`${name} states no release point`),
    );
    addTo(sections, read.sections);
    addTo(letteredBases, read.letteredBases);
  }
  const [releasePoint] = releasePoints;
  if (releasePoint === undefined || releasePoints.size > 1) {
    throw panic(`One release point expected: ${[...releasePoints].join(", ")}`);
  }
  await Bun.write(
    path.join(import.meta.dir, "../src/us-code-dashed-sections.ts"),
    moduleOf({ releasePoint, sections, letteredBases }),
  );
}

/**
 * Derives `src/us-code-sections.ts`, every section number the United States
 * Code prints in its own order, and `src/us-code-dashed-sections.ts`, the few
 * of them a reader needs that cannot carry them all.
 *
 * Download a release point's XML from the publisher
 * (https://uscode.house.gov/download/download.shtml), unpack it, and run
 *
 *   bun scripts/us-code-sections.ts <directory of usc*.xml>
 *
 * from this package. The release point and a digest are recorded with the
 * list, so a new one shows as a diff. Nothing here runs in CI.
 */

import { panic } from "better-result";
import { readdirSync } from "node:fs";
import path from "node:path";

import { sha256Hex } from "@stll/sha256/node";

const DASHES = /[‐-—−]/gu;
const ADDRESS = /^\/us\/usc\/t(?<title>[1-9]\d?)\/s(?<section>[^/]+)$/u;
const SECTION_TAG = /<section\b[^>]*?\sidentifier="(?<addresses>[^"]+)"/gu;
const RELEASE_POINT =
  /<docPublicationName>[^<@]*@(?<point>[^<]+)<\/docPublicationName>/u;
/** The last number of a section and its letters: `3` and `b` of `270-3b`. */
const COUNTED = /(?<!\d)(?<digits>\d+)(?<letters>[a-z]*)$/u;
const FIRST_INSERTED = /^-(?<last>\d+)$/u;

/** Between the ends of a run that cannot be counted through. */
const UNCOUNTED = "*";
const LETTERS = "abcdefghijklmnopqrstuvwxyz";

const integersFrom = (first: number, last: number): number[] =>
  Array.from({ length: Math.max(0, last - first + 1) }, (_, at) => first + at);

/** `a` is 1, `z` 26, `aa` 27; no letters 0; null for letters not repeated. */
const placeOfLetters = (letters: string): number | null => {
  const [letter] = letters;
  if (letter === undefined) {
    return 0;
  }
  return letters === letter.repeat(letters.length)
    ? (letters.length - 1) * LETTERS.length + LETTERS.indexOf(letter) + 1
    : null;
};

const lettersAt = (place: number): string =>
  place === 0
    ? ""
    : LETTERS.charAt((place - 1) % LETTERS.length).repeat(
        Math.floor((place - 1) / LETTERS.length) + 1,
      );

/**
 * The sections a grouped address stands for. `270-1...270-3`, repealed
 * sections under one heading, is 270-1, 270-2 and 270-3. A run over numbers,
 * over letters or from a section to the last one inserted after it can be
 * counted; of any other the two ends are certain, with a mark between them.
 */
export const sectionsOfRun = (first: string, last: string): string[] => {
  const inserted = last.startsWith(first)
    ? FIRST_INSERTED.exec(last.slice(first.length))?.groups?.["last"]
    : undefined;
  if (inserted !== undefined) {
    return [
      first,
      ...integersFrom(1, Number(inserted)).map(
        (number) => `${first}-${String(number)}`,
      ),
    ];
  }
  const ends = [first, UNCOUNTED, last];
  const opening = COUNTED.exec(first);
  const closing = COUNTED.exec(last);
  const from = opening?.groups;
  const to = closing?.groups;
  const head = first.slice(0, opening?.index);
  if (
    from === undefined ||
    to === undefined ||
    head !== last.slice(0, closing?.index)
  ) {
    return ends;
  }
  const [start, end] = [Number(from["digits"]), Number(to["digits"])];
  const [letter, lastLetter] = [
    placeOfLetters(from["letters"] ?? ""),
    placeOfLetters(to["letters"] ?? ""),
  ];
  if (letter === 0 && lastLetter === 0 && start < end) {
    return integersFrom(start, end).map((number) => `${head}${String(number)}`);
  }
  return start === end &&
    letter !== null &&
    lastLetter !== null &&
    letter < lastLetter
    ? integersFrom(letter, lastLetter).map(
        (place) => `${head}${String(start)}${lettersAt(place)}`,
      )
    : ends;
};

type TitleRead = {
  /** The release point the file states. */
  releasePoint: string | null;
  title: string | null;
  /** In printed order, each once, with a mark inside an uncounted run. */
  sections: string[];
};

/** What one title's XML prints. A title's appendix has no sections of it. */
export const readTitleSections = (xml: string): TitleRead => {
  const releasePoint = RELEASE_POINT.exec(xml)?.groups?.["point"] ?? null;
  const addresses = [...xml.matchAll(SECTION_TAG)]
    .flatMap(({ groups }) => (groups?.["addresses"] ?? "").split(" "))
    .flatMap((address) => {
      const { title, section } = ADDRESS.exec(address)?.groups ?? {};
      return title === undefined || section === undefined
        ? []
        : [{ title, section }];
    });
  const title = addresses.at(0)?.title ?? null;
  const seen = new Set<string>();
  const sections = addresses
    .filter((address) => address.title === title)
    .flatMap(({ section }) => {
      const [first = "", last] = section
        .replaceAll(DASHES, () => "-")
        .toLowerCase()
        .split("...");
      return last === undefined ? [first] : sectionsOfRun(first, last);
    })
    .filter((section) => {
      const repeated = section !== UNCOUNTED && seen.has(section);
      seen.add(section);
      return !repeated;
    });
  return { releasePoint, title, sections };
};

/** Sections as the module holds them: numbers in a row as `1331~1349`. */
export const encodeSections = (sections: readonly string[]): string => {
  const runs: { first: string; last: string }[] = [];
  for (const section of sections) {
    const run = runs.at(-1);
    if (
      run !== undefined &&
      /^\d+$/u.test(section) &&
      /^\d+$/u.test(run.last) &&
      Number(section) === Number(run.last) + 1
    ) {
      run.last = section;
    } else {
      runs.push({ first: section, last: section });
    }
  }
  return runs
    .map(({ first, last }) => (first === last ? first : `${first}~${last}`))
    .join(" ");
};

/** The digest the module records: of its titles as it holds them. */
export const digestOfTitles = (
  titles: Readonly<Record<string, string>>,
): string => sha256Hex(JSON.stringify(Object.entries(titles)));

type ModuleParts = {
  releasePoint: string;
  titles: Readonly<Record<string, string>>;
};

const moduleOf = ({
  releasePoint,
  titles,
}: ModuleParts): string => `// Generated by scripts/us-code-sections.ts; do not edit by hand.

/**
 * Every section number the United States Code prints, by title and in its own
 * order: from the section headings of the Office of the Law Revision Counsel's
 * XML at the release point named here, with the repealed, omitted and
 * transferred sections it still prints. \`1331~1349\` stands for each number
 * from the first to the last, and \`*\` for sections a repealed run covers
 * without saying which. \`us-code-section-list.ts\` reads it.
 */
export const US_CODE_SECTIONS = {
  releasePoint: "${releasePoint}",
  digest: "${digestOfTitles(titles)}",
  titles: {
${Object.entries(titles)
  .map(([title, sections]) => `    ${title}: "${sections}",`)
  .join("\n")}
  },
} as const;
`;

/** The sections of one title as held whose number has a dash and no letters. */
const dashedNumbersOf = (encoded: string): string =>
  encoded
    .split(" ")
    .filter((token) => /^\d+-/u.test(token))
    .join(" ");

/** What the smaller module holds, by title, derived from the whole list. */
export const dashedTitlesOf = (
  titles: Readonly<Record<string, string>>,
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(titles).flatMap(([title, encoded]) => {
      const dashed = dashedNumbersOf(encoded);
      return dashed === "" ? [] : [[title, dashed]];
    }),
  );

const dashedModuleOf = (
  titles: Readonly<Record<string, string>>,
): string => `// Generated by scripts/us-code-sections.ts; do not edit by hand.

/**
 * The sections of \`us-code-sections.ts\` whose printed number is digits, a
 * dash and digits: \`1132-3\` of title 20 is one section, where \`1331-2\` of
 * title 28 is none.
 */
export const US_CODE_DASHED_SECTIONS = {
  titles: {
${Object.entries(dashedTitlesOf(titles))
  .map(([title, sections]) => `    ${title}: "${sections}",`)
  .join("\n")}
  },
} as const;
`;

if (import.meta.main) {
  const directory =
    Bun.argv[2] ?? panic("Name the directory of the release point's XML");
  const read = new Map<string, string>();
  const releasePoints = new Set<string>();
  for (const name of readdirSync(directory)
    .filter((entry) => /^usc\d\d\.xml$/u.test(entry))
    .toSorted()) {
    const file = readTitleSections(
      await Bun.file(path.join(directory, name)).text(),
    );
    releasePoints.add(
      file.releasePoint ?? panic(`${name} states no release point`),
    );
    if (file.title !== null) {
      read.set(file.title, encodeSections(file.sections));
    }
  }
  const [releasePoint] = releasePoints;
  if (releasePoint === undefined || releasePoints.size > 1) {
    panic(`One release point expected: ${[...releasePoints].join(", ")}`);
  }
  const titles = Object.fromEntries(read);
  await Bun.write(
    path.join(import.meta.dir, "../src/us-code-sections.ts"),
    moduleOf({ releasePoint, titles }),
  );
  await Bun.write(
    path.join(import.meta.dir, "../src/us-code-dashed-sections.ts"),
    dashedModuleOf(titles),
  );
}

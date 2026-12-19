/**
 * Derives `src/us-code-sections.ts`, every section number the United States
 * Code prints in its own order.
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

import {
  decodeSections,
  encodeSections,
  UNCOUNTED_SECTIONS,
} from "../src/us-code-section-codec";

const DASHES = /[‐-—−]/gu;
const ADDRESS = /^\/us\/usc\/t(?<title>[1-9]\d?)\/s(?<section>[^/]+)$/u;
const SECTION_TAG = /<section\b[^>]*?\sidentifier="(?<addresses>[^"]+)"/gu;
const RELEASE_POINT =
  /<docPublicationName>[^<@]*@(?<point>[^<]+)<\/docPublicationName>/u;
/** The last number of a section and its letters: `3` and `b` of `270-3b`. */
const COUNTED = /(?<!\d)(?<digits>\d+)(?<letters>[a-z]*)$/u;
const FIRST_INSERTED = /^-(?<last>\d+)$/u;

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
  const ends = [first, UNCOUNTED_SECTIONS, last];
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
      const repeated = section !== UNCOUNTED_SECTIONS && seen.has(section);
      seen.add(section);
      return !repeated;
    });
  return { releasePoint, title, sections };
};

/** The digest the module records: of its titles as it holds them. */
export const digestOfTitles = (
  titles: Readonly<Record<string, string>>,
): string => sha256Hex(JSON.stringify(Object.entries(titles)));

const FILE = /^usc(?<title>\d\d)\.xml$/u;
const TITLES = 54;
/** The titles the Code leaves empty. */
const RESERVED_TITLES: readonly number[] = [53];

/** The titles' files in order, or the reason the directory lacks one. */
export const titlesOfFiles = (
  names: readonly string[],
): { title: number; name: string }[] => {
  const files = names
    .flatMap((name) => {
      const title = Number(FILE.exec(name)?.groups?.["title"] ?? Number.NaN);
      return Number.isNaN(title) || RESERVED_TITLES.includes(title)
        ? []
        : [{ title, name }];
    })
    .toSorted((left, right) => left.title - right.title);
  const held = new Set(files.map(({ title }) => title));
  const missing = Array.from({ length: TITLES }, (_, at) => at + 1).filter(
    (title) => !held.has(title) && !RESERVED_TITLES.includes(title),
  );
  return missing.length > 0
    ? panic(`No file for title ${missing.join(", ")}`)
    : files;
};

/** What a file holds of its title, or the reason it is not that title's. */
export const titleOfFile = (
  { title, name }: { title: number; name: string },
  xml: string,
): { releasePoint: string; held: string } => {
  const file = readTitleSections(xml);
  const releasePoint =
    file.releasePoint ?? panic(`${name} states no release point`);
  if (file.title === null) {
    return panic(`${name} has no sections`);
  }
  if (file.title !== String(title)) {
    return panic(`${name} holds title ${file.title}`);
  }
  const held = encodeSections(file.sections);
  return decodeSections(held).join(" ") === file.sections.join(" ")
    ? { releasePoint, held }
    : panic(`${name} does not read back as it was held`);
};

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
 * transferred sections it still prints. \`us-code-section-codec.ts\` says how
 * they are held, and \`us-code-section-list.ts\` reads them.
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

if (import.meta.main) {
  const directory =
    Bun.argv[2] ?? panic("Name the directory of the release point's XML");
  const read = new Map<string, string>();
  const releasePoints = new Set<string>();
  for (const file of titlesOfFiles(readdirSync(directory))) {
    const { releasePoint: point, held } = titleOfFile(
      file,
      await Bun.file(path.join(directory, file.name)).text(),
    );
    releasePoints.add(point);
    read.set(String(file.title), held);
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
}

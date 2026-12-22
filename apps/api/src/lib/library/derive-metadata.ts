import { panic, Result } from "better-result";
import { inflateRawSync } from "node:zlib";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { compareCodeUnit } from "@stll/collation";
import { maxOf } from "@stll/collections";
import { locateEuInstrumentReferences } from "@stll/legal-atlas/eu-provision-citations";
import { locateGazetteCitations } from "@stll/legal-atlas/provision-citation-grammars";
import { slugify } from "@stll/text-normalize";

import type { LibraryDerivedMetadataSnapshot } from "@/api/db/schema";
import { normalizeLibraryEli } from "@/api/lib/library/act-address";
import type {
  CommentedAct,
  FrontMatterProblem,
  LawDay,
} from "@/api/lib/library/book-front-matter";
import type { MarkdownBook } from "@/api/lib/library/markdown-book";
import { OPENING_TEXT_MAX_CHARS } from "@/api/lib/library/opening-text-length";
import type { LibrarySourceFormat } from "@/api/lib/library/source-upload";

type MetadataSource =
  | "docx_properties"
  | "epub_opf"
  | "pdf_info"
  | "front_matter"
  | "title_page"
  | "citation_scan"
  | "filename";

type MetadataConfidence = "high" | "medium" | "low";

type DerivedField<T> = {
  value: T;
  source: MetadataSource;
  confidence: MetadataConfidence;
};

export type DerivedLibraryFileMetadata = {
  filename: string;
  format: LibrarySourceFormat;
  sha256Hex: string;
  byteSize: number;
  title: DerivedField<string> | null;
  authors: DerivedField<string[]> | null;
  editionLabel: DerivedField<string> | null;
  publicationYear: DerivedField<number> | null;
  publisher: DerivedField<string> | null;
  isbn: DerivedField<string> | null;
  language: DerivedField<string> | null;
  jurisdiction: DerivedField<string> | null;
  primaryActEli: DerivedField<string> | null;
  /** What the file says of the act it comments on. */
  commentsOn: CommentedAct;
  /** The day of the law the file says it describes. */
  lawAsOf: LawDay;
  frontMatterProblems: FrontMatterProblem[];
  partLabel: DerivedField<string> | null;
  volumeLabel: DerivedField<string> | null;
  sequenceNumber: number | null;
  commonStem: string;
};

export type ExistingWorkCandidate = {
  workId: string;
  title: string;
  authors: string[];
  primaryActEli: string | null;
  editions: {
    editionId: string;
    editionLabel: string | null;
    isbn: string | null;
    sourceSha256Hex: string;
  }[];
};

type LibraryImportGroupingMode =
  "one_book" | "separate_books" | "attach_existing_edition";

type LibraryImportPartWarning =
  | { kind: "duplicate_number"; number: number; message: string }
  | { kind: "duplicate_file"; existingWorkTitle: string; message: string }
  | { kind: "missing_number"; number: number; message: string };

type LibraryImportPlannedPart = {
  fileIndex: number;
  logicalPartId: string;
  ordinal: number;
  filename: string;
  partLabel: string;
  volumeLabel: string | null;
  sequenceNumber: number | null;
  warnings: LibraryImportPartWarning[];
};

type LibraryImportSuggestedTarget =
  | { kind: "new_work" }
  | {
      kind: "new_edition";
      workId: string;
      workTitle: string;
      reason: string;
      confidence: MetadataConfidence;
    }
  | {
      kind: "append_parts";
      workId: string;
      workTitle: string;
      editionId: string;
      editionLabel: string | null;
      reason: string;
      confidence: MetadataConfidence;
    };

type LibraryImportGroupProposal = {
  groupId: string;
  suggestedTitle: string;
  titleSource: MetadataSource;
  authors: string[];
  /** Null when no file states one. */
  editionLabel: string | null;
  publicationYear: number | null;
  publisher: string | null;
  isbn: string | null;
  language: string | null;
  jurisdiction: string | null;
  primaryActEli: string | null;
  /** The day of the law the book says it describes. */
  editorialCutoffDate: string | null;
  suggestedTarget: LibraryImportSuggestedTarget;
  parts: LibraryImportPlannedPart[];
  warnings: LibraryImportPartWarning[];
};

export type LibraryImportPlan = {
  recommendedMode: LibraryImportGroupingMode;
  totalFiles: number;
  groups: LibraryImportGroupProposal[];
};

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

const PUBLISHER_LABEL_PATTERN =
  /(?:^|\n)[ \t]{0,8}(?:Publisher|Vydavatel|Nakladatelství|Vydalo|Verlag|Éditeur|Editorial)[ \t]{0,4}:[ \t]{0,4}([^\n]{2,100})/iu;

const ROMAN_NUMERALS: ReadonlyMap<string, number> = new Map([
  ["I", 1],
  ["II", 2],
  ["III", 3],
  ["IV", 4],
  ["V", 5],
  ["VI", 6],
  ["VII", 7],
  ["VIII", 8],
  ["IX", 9],
  ["X", 10],
  ["XI", 11],
  ["XII", 12],
]);

const ISBN_CANDIDATE_PATTERN =
  /\b(?:ISBN(?:-1[03])?:?[ \t]{0,4})?([0-9][0-9 -]{8,16}[0-9Xx])\b/gu;

const EDITION_PATTERN =
  /\b(\d{1,2})\.[ \t]{0,4}(?:vydání|vyd\.|Auflage|Aufl\.)|\b(\d{1,2})(?:st|nd|rd|th)[ \t]{1,4}(?:edition|ed\.)/iu;

const YEAR_PATTERN = /\b(19\d{2}|20[0-3]\d)\b/u;

/** `12/2034`, `12-2034`: the year an act, a docket or an issue is numbered in. */
const NUMBERED_YEAR_PATTERN =
  /(?<!\d)\d+[ \t]{0,2}[/-][ \t]{0,2}(?:19|20)\d{2}\b/gu;

/**
 * The same in a file name, which holds no slash: any mark may stand for it,
 * so a year straight after a number may be an act's.
 */
const FILENAME_NUMBERED_YEAR_PATTERN =
  /(?<!\d)\d+[\s_/-]{1,3}(?:19|20)\d{2}(?!\d)/gu;

/** An EPUB date said to be the file's own (`creation`, `modification`). */
const OPF_OTHER_DATE_PATTERN =
  /<(?:dc:)?date\s[^<>]*event=["'](?!publication)[^"']*["'][^<>]*>[^<]*<\/(?:dc:)?date>/giu;

const VOLUME_PATTERN =
  /\b(Svazek|Sv\.|Díl|Vol\.?|Volume|Band|Bd\.?|Tome|Part)[ \t]{1,4}([IVX]{1,4}|\d{1,3})\b/iu;

const CHAPTER_NUMBER_PATTERN =
  /(?:^|[\s._-])(?:(?:kapitola|kap|chapter|ch|cast|part|par|§)[\s._-]?)?(\d{1,4})(?:[\s._-]|$)/iu;

const SECTION_RANGE_PATTERN =
  /§{1,2}[ \t]{0,2}\d{1,5}[a-z]?(?:[ \t]{0,2}[-–][ \t]{0,2}\d{1,5}[a-z]?)?/iu;

const ROOTFILE_PATH_PATTERN = /full-path=["']([^"']+)["']/iu;

const normalizeWhitespace = (value: string): string =>
  value.replaceAll(/\s+/gu, " ").trim();

const stripExtension = (filename: string): string =>
  filename.replace(/\.(?:docx|pdf|epub|md|markdown)$/iu, "");

const XML_ENTITIES: ReadonlyMap<string, string> = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
]);

export const decodeXmlEntities = (value: string): string =>
  value.replaceAll(
    /&(amp|lt|gt|quot|apos);/gu,
    (entity, name: string) => XML_ENTITIES.get(name) ?? entity,
  );

const readXmlTagValues = (xml: string, localName: string): string[] => {
  const lower = xml.toLowerCase();
  const target = localName.toLowerCase();
  const values: string[] = [];
  let cursor = 0;
  while (cursor < xml.length) {
    const lt = lower.indexOf("<", cursor);
    if (lt === -1) {
      break;
    }
    const gt = lower.indexOf(">", lt + 1);
    if (gt === -1) {
      break;
    }
    const openTag = lower.slice(lt + 1, gt).trim();
    if (openTag.startsWith("/") || openTag.endsWith("/")) {
      cursor = gt + 1;
      continue;
    }
    const tagToken = openTag.split(/\s/u)[0] ?? "";
    const colonIdx = tagToken.indexOf(":");
    const tagLocal = colonIdx === -1 ? tagToken : tagToken.slice(colonIdx + 1);
    if (tagLocal !== target) {
      cursor = gt + 1;
      continue;
    }
    const closeToken = `</${tagToken}>`;
    const closeIdx = lower.indexOf(closeToken, gt + 1);
    if (closeIdx === -1) {
      cursor = gt + 1;
      continue;
    }
    const raw = xml.slice(gt + 1, closeIdx);
    const cleaned = normalizeWhitespace(
      decodeXmlEntities(raw.replaceAll(/<[^<>]+>/gu, " ")),
    );
    if (cleaned.length > 0) {
      values.push(cleaned);
    }
    cursor = closeIdx + closeToken.length;
  }
  return values;
};

const asciiDigit = (str: string, idx: number): number =>
  (str.codePointAt(idx) ?? 48) - 48;

export const validateIsbnChecksum = (raw: string): string | null => {
  const digits = raw.replaceAll(/[-\s]/gu, "").toUpperCase();
  if (digits.length === 13 && /^\d{13}$/u.test(digits)) {
    let sum = 0;
    for (let index = 0; index < 12; index += 1) {
      const digit = asciiDigit(digits, index);
      sum += index % 2 === 0 ? digit : digit * 3;
    }
    const check = (10 - (sum % 10)) % 10;
    return check === asciiDigit(digits, 12) ? digits : null;
  }
  if (digits.length === 10 && /^\d{9}[\dX]$/u.test(digits)) {
    let sum = 0;
    for (let index = 0; index < 9; index += 1) {
      sum += asciiDigit(digits, index) * (10 - index);
    }
    const last = digits[9] === "X" ? 10 : asciiDigit(digits, 9);
    return (sum + last) % 11 === 0 ? digits : null;
  }
  return null;
};

const extractFirstValidIsbn = (text: string): string | null => {
  for (const match of text.matchAll(ISBN_CANDIDATE_PATTERN)) {
    const candidate = match[1];
    if (!candidate) {
      continue;
    }
    const validated = validateIsbnChecksum(candidate);
    if (validated !== null) {
      return validated;
    }
  }
  return null;
};

const extractPublisher = (text: string): string | null => {
  const match = PUBLISHER_LABEL_PATTERN.exec(text);
  if (!match?.[1]) {
    return null;
  }
  const value = normalizeWhitespace(match[1]);
  return value.length > 0 ? value.slice(0, 160) : null;
};

type NamedEdition = { number: number; label: string };

const editionsNamedIn = (text: string): NamedEdition[] =>
  [...text.matchAll(new RegExp(EDITION_PATTERN, "giu"))].flatMap((match) =>
    parseIntegerToken(match[1] ?? match[2], { sign: "unsigned" })
      .map((number) => [{ number, label: normalizeWhitespace(match[0]) }])
      .unwrapOr([]),
  );

/**
 * The edition a book is. Opening pages may list its earlier editions too:
 * then only a file name that names one of them tells which this is.
 */
const detectEdition = (
  openingText: string,
  filename: string,
): { edition: NamedEdition; source: "filename" | "title_page" } | null => {
  const printed = editionsNamedIn(openingText);
  const [named] = editionsNamedIn(filename);
  const [first] = printed;
  if (first === undefined) {
    return named === undefined ? null : { edition: named, source: "filename" };
  }
  const edition = printed.every(({ number }) => number === first.number)
    ? first
    : printed.find(({ number }) => number === named?.number);
  return edition === undefined ? null : { edition, source: "title_page" };
};

const extractYear = (text: string): number | null => {
  const match = YEAR_PATTERN.exec(text);
  if (!match?.[1]) {
    return null;
  }
  return parseIntegerToken(match[1], {
    sign: "unsigned",
    min: 1900,
    max: 2099,
  }).unwrapOr(null);
};

type StatedYear =
  | { type: "year"; year: number }
  | { type: "not_stated" }
  /** Years stand beside several editions and none is known to be this one's. */
  | { type: "unclear" };

/**
 * The year the opening pages state for the edition: beside the edition label
 * or the copyright sign, or alone on its line. Any other year there may be an
 * act's, an event's or an earlier edition's.
 */
const extractStatedYear = (
  text: string,
  edition: NamedEdition | null,
): StatedYear => {
  const lines = text.split("\n").map(normalizeWhitespace);
  const yearsOf = (line: string): number[] =>
    [
      ...line
        .replaceAll(NUMBERED_YEAR_PATTERN, " ")
        .matchAll(new RegExp(YEAR_PATTERN, "gu")),
    ].flatMap(([year]) =>
      parseIntegerToken(year, { sign: "unsigned" })
        .map((value) => [value])
        .unwrapOr([]),
    );
  const beside = (states: (line: string) => boolean): number[] =>
    lines.filter(states).flatMap(yearsOf);

  const numbers = new Set(editionsNamedIn(text).map(({ number }) => number));
  // A line that lists several editions says of none of them which year is its.
  const [editionYear, otherEditionYear] = new Set(
    beside((line) => {
      const named = editionsNamedIn(line);
      return (
        named.length > 0 &&
        named.every(({ number }) => number === edition?.number)
      );
    }),
  );
  if (editionYear !== undefined && otherEditionYear === undefined) {
    return { type: "year", year: editionYear };
  }
  if (numbers.size > 1 || otherEditionYear !== undefined) {
    return { type: "unclear" };
  }
  // A notice lists the years of earlier editions; the last is this one's.
  const copyright = beside((line) => line.includes("\u00A9"));
  if (copyright.length > 0) {
    return { type: "year", year: maxOf(copyright) };
  }
  const [alone, another] = new Set(
    beside((line) => /^(?:19|20)\d{2}$/u.test(line)),
  );
  return alone === undefined || another !== undefined
    ? { type: "not_stated" }
    : { type: "year", year: alone };
};

const extractDominantActEli = (
  text: string,
): { eli: string; jurisdiction: string } | null => {
  const sample = text.slice(0, 8000);
  const hits = [
    ...locateGazetteCitations(sample),
    ...locateEuInstrumentReferences(sample).map(({ act }) => ({
      eli: act.eli,
      jurisdiction: "EU",
    })),
  ];
  const counts = new Map<string, number>();
  let best = null;
  let bestCount = 0;
  for (const hit of hits) {
    const eli = normalizeLibraryEli(hit.eli);
    const count = (counts.get(eli) ?? 0) + 1;
    counts.set(eli, count);
    if (count === bestCount) {
      best = null;
    } else if (count > bestCount) {
      best = { eli, jurisdiction: hit.jurisdiction };
      bestCount = count;
    }
  }
  return best;
};

const extractFilenameSignals = (filename: string) => {
  const stem = stripExtension(filename);
  const readable = normalizeWhitespace(
    stem.includes(" ")
      ? stem.replaceAll(/_+/gu, " ")
      : stem.replaceAll(/[_-]+/gu, " "),
  );

  const volumeMatch = VOLUME_PATTERN.exec(readable);
  const volWord = volumeMatch?.[1];
  const volNum = volumeMatch?.[2];
  const volumeLabel =
    volWord !== undefined && volNum !== undefined
      ? normalizeWhitespace(`${volWord} ${volNum}`)
      : null;

  let sequenceNumber: number | null = null;
  if (volNum !== undefined) {
    const roman = ROMAN_NUMERALS.get(volNum.toUpperCase());
    sequenceNumber =
      roman ?? parseIntegerToken(volNum, { sign: "unsigned" }).unwrapOr(null);
  }

  if (sequenceNumber === null) {
    const chapterMatch = CHAPTER_NUMBER_PATTERN.exec(stem);
    if (chapterMatch?.[1]) {
      sequenceNumber = parseIntegerToken(chapterMatch[1], {
        sign: "unsigned",
      }).unwrapOr(null);
    }
  }

  const sectionMatch = SECTION_RANGE_PATTERN.exec(readable);
  const partLabel =
    sectionMatch !== null
      ? normalizeWhitespace(sectionMatch[0])
      : (volumeLabel ?? readable);

  const stripped = normalizeWhitespace(
    readable
      .replace(VOLUME_PATTERN, "")
      .replace(SECTION_RANGE_PATTERN, "")
      .replace(
        /(?:^| )(?:(?:kapitola|kap|chapter|ch|part|par|§) )?\d{1,4}\b/giu,
        "",
      ),
  ).replaceAll(/[–—-](?: [–—-])+/gu, "–");
  const isEdgePunctuation = (ch: string | undefined): boolean =>
    ch === "-" ||
    ch === "–" ||
    ch === "—" ||
    ch === "," ||
    ch === ";" ||
    ch === ":" ||
    ch === " ";
  let start = 0;
  let end = stripped.length;
  while (start < end && isEdgePunctuation(stripped[start])) {
    start += 1;
  }
  while (end > start && isEdgePunctuation(stripped[end - 1])) {
    end -= 1;
  }
  const commonStem = normalizeWhitespace(stripped.slice(start, end));

  return {
    readable,
    commonStem: commonStem.length > 0 ? commonStem : readable,
    volumeLabel,
    partLabel,
    sequenceNumber,
    // Read from the name as written: `readable` has lost what joins a number
    // to its year.
    year: extractYear(
      stem.replaceAll(FILENAME_NUMBERED_YEAR_PATTERN, " ").replaceAll("_", " "),
    ),
  };
};

const decodeUtf8Safe = (bytes: Uint8Array): string | null =>
  Result.try(() => UTF8_DECODER.decode(bytes)).unwrapOr(null);

const ZIP_EOCD_SIG = 0x06_05_4b_50;
const ZIP_CD_SIG = 0x02_01_4b_50;
const ZIP_LOCAL_SIG = 0x04_03_4b_50;
const MAX_METADATA_UNZIP_BYTES = 2 * 1024 * 1024;

const unzipSafe = (bytes: Uint8Array): Record<string, Uint8Array> | null =>
  Result.try(() => {
    if (bytes.byteLength < 22) {
      return null;
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let eocdOffset = -1;
    const minSearch = Math.max(0, bytes.byteLength - 65_557);
    for (let offset = bytes.byteLength - 22; offset >= minSearch; offset -= 1) {
      if (view.getUint32(offset, true) === ZIP_EOCD_SIG) {
        eocdOffset = offset;
        break;
      }
    }
    if (eocdOffset === -1) {
      return null;
    }
    const entryCount = view.getUint16(eocdOffset + 10, true);
    let cdOffset = view.getUint32(eocdOffset + 16, true);
    const entries = new Map<string, Uint8Array>();
    for (
      let i = 0;
      i < entryCount && cdOffset + 46 <= bytes.byteLength;
      i += 1
    ) {
      if (view.getUint32(cdOffset, true) !== ZIP_CD_SIG) {
        break;
      }
      const method = view.getUint16(cdOffset + 10, true);
      const compSize = view.getUint32(cdOffset + 20, true);
      const uncompSize = view.getUint32(cdOffset + 24, true);
      const nameLen = view.getUint16(cdOffset + 28, true);
      const extraLen = view.getUint16(cdOffset + 30, true);
      const commentLen = view.getUint16(cdOffset + 32, true);
      const localOffset = view.getUint32(cdOffset + 42, true);
      const name = UTF8_DECODER.decode(
        bytes.subarray(cdOffset + 46, cdOffset + 46 + nameLen),
      );
      cdOffset += 46 + nameLen + extraLen + commentLen;
      if (
        uncompSize > MAX_METADATA_UNZIP_BYTES ||
        localOffset + 30 > bytes.byteLength ||
        view.getUint32(localOffset, true) !== ZIP_LOCAL_SIG
      ) {
        continue;
      }
      const localNameLen = view.getUint16(localOffset + 26, true);
      const localExtraLen = view.getUint16(localOffset + 28, true);
      const dataStart = localOffset + 30 + localNameLen + localExtraLen;
      const slice = bytes.subarray(dataStart, dataStart + compSize);
      if (method === 0) {
        entries.set(name, slice);
      } else if (method === 8) {
        entries.set(
          name,
          inflateRawSync(slice, {
            maxOutputLength: Math.max(1, uncompSize),
          }),
        );
      }
    }
    return Object.fromEntries(entries);
  }).unwrapOr(null);

type FormatSpecificMetadata = {
  title: DerivedField<string> | null;
  authors: DerivedField<string[]> | null;
  publisher: DerivedField<string> | null;
  isbn: DerivedField<string> | null;
  language: DerivedField<string> | null;
  publicationYear: DerivedField<number> | null;
  editionLabel: DerivedField<string> | null;
  commentsOn: CommentedAct;
  lawAsOf: LawDay;
  problems: FrontMatterProblem[];
};

const emptyFormatMetadata = (): FormatSpecificMetadata => ({
  title: null,
  authors: null,
  publisher: null,
  isbn: null,
  language: null,
  publicationYear: null,
  editionLabel: null,
  commentsOn: { type: "not_stated" },
  lawAsOf: { type: "not_stated" },
  problems: [],
});

const extractDocxCoreMetadata = (bytes: Uint8Array): FormatSpecificMetadata => {
  const result = emptyFormatMetadata();
  const archive = unzipSafe(bytes);
  const coreBytes = archive?.["docProps/core.xml"];
  const xml = coreBytes ? decodeUtf8Safe(coreBytes) : null;
  if (!xml) {
    return result;
  }
  const rawTitle = readXmlTagValues(xml, "title").at(0);
  if (rawTitle) {
    result.title = {
      value: rawTitle,
      source: "docx_properties",
      confidence: "high",
    };
  }
  const rawCreator = readXmlTagValues(xml, "creator").at(0);
  if (rawCreator) {
    const authors = rawCreator
      .split(/[;,]/u)
      .map((item) => normalizeWhitespace(item))
      .filter((item) => item.length > 0);
    if (authors.length > 0) {
      result.authors = {
        value: authors,
        source: "docx_properties",
        confidence: "medium",
      };
    }
  }
  const rawLang = readXmlTagValues(xml, "language").at(0);
  if (rawLang) {
    result.language = {
      value: rawLang.slice(0, 12),
      source: "docx_properties",
      confidence: "high",
    };
  }
  return result;
};

const extractEpubOpfMetadata = (bytes: Uint8Array): FormatSpecificMetadata => {
  const result = emptyFormatMetadata();
  const archive = unzipSafe(bytes);
  if (!archive) {
    return result;
  }

  let opfPath: string | null = null;
  const containerBytes = archive["META-INF/container.xml"];
  if (containerBytes) {
    const containerXml = decodeUtf8Safe(containerBytes);
    const match = containerXml
      ? ROOTFILE_PATH_PATTERN.exec(containerXml)
      : null;
    opfPath = match?.[1] ?? null;
  }
  opfPath ??=
    Object.keys(archive).find((key) => key.toLowerCase().endsWith(".opf")) ??
    null;

  const opfBytes = opfPath ? archive[opfPath] : undefined;
  const opfXml = opfBytes ? decodeUtf8Safe(opfBytes) : null;
  if (!opfXml) {
    return result;
  }

  const rawTitle = readXmlTagValues(opfXml, "title").at(0);
  if (rawTitle) {
    result.title = { value: rawTitle, source: "epub_opf", confidence: "high" };
  }
  const authors = readXmlTagValues(opfXml, "creator");
  if (authors.length > 0) {
    result.authors = { value: authors, source: "epub_opf", confidence: "high" };
  }
  const rawPublisher = readXmlTagValues(opfXml, "publisher").at(0);
  if (rawPublisher) {
    result.publisher = {
      value: rawPublisher,
      source: "epub_opf",
      confidence: "high",
    };
  }
  const rawLang = readXmlTagValues(opfXml, "language").at(0);
  if (rawLang) {
    result.language = {
      value: rawLang.slice(0, 12),
      source: "epub_opf",
      confidence: "high",
    };
  }
  const rawDate = readXmlTagValues(
    opfXml.replaceAll(OPF_OTHER_DATE_PATTERN, ""),
    "date",
  ).at(0);
  const year = rawDate ? extractYear(rawDate) : null;
  if (year !== null) {
    result.publicationYear = {
      value: year,
      source: "epub_opf",
      confidence: "high",
    };
  }
  for (const idVal of readXmlTagValues(opfXml, "identifier")) {
    const validated = extractFirstValidIsbn(idVal);
    if (validated !== null) {
      result.isbn = {
        value: validated,
        source: "epub_opf",
        confidence: "high",
      };
      break;
    }
  }
  return result;
};

const extractPdfInfoMetadata = (pdfInfo?: {
  title?: string;
  author?: string;
}): FormatSpecificMetadata => {
  const result = emptyFormatMetadata();
  if (!pdfInfo) {
    return result;
  }
  const pdfTitle = pdfInfo.title ? normalizeWhitespace(pdfInfo.title) : "";
  if (pdfTitle.length > 0) {
    result.title = {
      value: pdfTitle,
      source: "pdf_info",
      confidence: "medium",
    };
  }
  const pdfAuthor = pdfInfo.author ? normalizeWhitespace(pdfInfo.author) : "";
  if (pdfAuthor.length > 0) {
    const authors = pdfAuthor
      .split(/[;,]/u)
      .map((item) => normalizeWhitespace(item))
      .filter((item) => item.length > 0);
    if (authors.length > 0) {
      result.authors = {
        value: authors,
        source: "pdf_info",
        confidence: "medium",
      };
    }
  }
  return result;
};

const MARKDOWN_TITLE = /^#[ \t](?<title>.+)$/mu;

/** A heading's words, without the marks that may close it (`# Title #`). */
const headingWords = (heading: string): string | null => {
  const words = normalizeWhitespace(heading).split(" ");
  if (/^#+$/u.test(words.at(-1) ?? "")) {
    words.pop();
  }
  return words.join(" ") || null;
};

/** A book its reader has read, or null for one it could not. */
type MarkdownDescription = Pick<MarkdownBook, "description" | "openingText">;

/** What the author states in front matter, else the first heading as title. */
const describeMarkdownBook = ({
  description,
  openingText,
}: MarkdownDescription): FormatSpecificMetadata => {
  const stated = <T>(value: T | null): DerivedField<T> | null =>
    value === null
      ? null
      : { value, source: "front_matter", confidence: "high" };
  const printed = MARKDOWN_TITLE.exec(openingText);
  const heading = headingWords(printed?.groups?.["title"] ?? "");
  return {
    title:
      stated(description.title) ??
      (heading === null
        ? null
        : { value: heading, source: "title_page", confidence: "medium" }),
    authors: stated(
      description.authors.length > 0 ? description.authors : null,
    ),
    publisher: stated(description.publisher),
    isbn: stated(
      description.isbn === null
        ? null
        : extractFirstValidIsbn(description.isbn),
    ),
    language: stated(description.language?.slice(0, 12) ?? null),
    publicationYear: stated(description.publicationYear),
    editionLabel: stated(description.editionLabel),
    commentsOn: description.commentsOn,
    lawAsOf: description.lawAsOf,
    problems: description.problems,
  };
};

export type DeriveLibraryFileMetadataOptions = {
  filename: string;
  format: LibrarySourceFormat;
  sha256Hex: string;
  byteSize: number;
  bytes: Uint8Array;
  /** What the file prints on its opening pages, or "" where it prints nothing. */
  openingText: string;
  pdfInfo?: {
    title?: string;
    author?: string;
  };
  /** For Markdown, what its reader read; absent where the reader refused it. */
  markdown?: MarkdownDescription;
};

const readFormatMetadata = ({
  format,
  bytes,
  pdfInfo,
  markdown,
}: Pick<
  DeriveLibraryFileMetadataOptions,
  "bytes" | "format" | "markdown" | "pdfInfo"
>): FormatSpecificMetadata => {
  switch (format) {
    case "docx":
      return extractDocxCoreMetadata(bytes);
    case "epub":
      return extractEpubOpfMetadata(bytes);
    case "markdown":
      return markdown === undefined
        ? emptyFormatMetadata()
        : describeMarkdownBook(markdown);
    case "pdf":
      return extractPdfInfoMetadata(pdfInfo);
    default:
      format satisfies never;
      return panic("Unhandled library source format");
  }
};

type ActOfFile = Omit<DerivedField<never>, "value"> & {
  act: { eli: string; jurisdiction: string } | null;
};

/** The act a file states, or the one it cites most where it states none. */
const commentedActOf = (stated: CommentedAct, text: string): ActOfFile => {
  switch (stated.type) {
    case "act":
      return { act: stated, source: "front_matter", confidence: "high" };
    case "unreadable":
      return { act: null, source: "front_matter", confidence: "high" };
    case "not_stated":
      return {
        act: extractDominantActEli(text),
        source: "citation_scan",
        confidence: "medium",
      };
    default:
      stated satisfies never;
      return panic("Unhandled commented act");
  }
};

export const deriveLibraryFileMetadata = ({
  filename,
  format,
  sha256Hex,
  byteSize,
  bytes,
  openingText: printedOpening,
  pdfInfo,
  markdown,
}: DeriveLibraryFileMetadataOptions): DerivedLibraryFileMetadata => {
  const fnSignals = extractFilenameSignals(filename);
  const openingText = printedOpening.slice(0, OPENING_TEXT_MAX_CHARS);
  const sampleText = `${fnSignals.readable}\n${openingText}`;

  const formatMeta = readFormatMetadata({ format, bytes, pdfInfo, markdown });

  const textIsbn = extractFirstValidIsbn(sampleText);
  const isbn =
    formatMeta.isbn ??
    (textIsbn !== null
      ? {
          value: textIsbn,
          source: "title_page" as const,
          confidence: "high" as const,
        }
      : null);

  const textPublisher = extractPublisher(sampleText);
  const publisher =
    formatMeta.publisher ??
    (textPublisher !== null
      ? {
          value: textPublisher,
          source: "title_page" as const,
          confidence: "medium" as const,
        }
      : null);

  const detected = detectEdition(openingText, fnSignals.readable);
  const editionLabel: DerivedField<string> | null =
    formatMeta.editionLabel ??
    (detected === null
      ? null
      : {
          value: detected.edition.label,
          source: detected.source,
          confidence: detected.source === "filename" ? "low" : "medium",
        });

  const stated = extractStatedYear(openingText, detected?.edition ?? null);
  let publicationYear = formatMeta.publicationYear;
  if (publicationYear === null && stated.type === "year") {
    publicationYear = {
      value: stated.year,
      source: "title_page",
      confidence: "medium",
    };
  } else if (
    publicationYear === null &&
    stated.type === "not_stated" &&
    fnSignals.year !== null
  ) {
    publicationYear = {
      value: fnSignals.year,
      source: "filename",
      confidence: "low",
    };
  }

  const title: DerivedField<string> = formatMeta.title ?? {
    value: fnSignals.readable,
    source: "filename",
    confidence: "low",
  };

  const { act, ...actOrigin } = commentedActOf(
    formatMeta.commentsOn,
    formatMeta.title && formatMeta.title.value !== fnSignals.readable
      ? `${formatMeta.title.value}\n${sampleText}`
      : sampleText,
  );
  const primaryActEli: DerivedField<string> | null = act
    ? { value: act.eli, ...actOrigin }
    : null;
  const jurisdiction: DerivedField<string> | null = act
    ? { value: act.jurisdiction, ...actOrigin }
    : null;

  return {
    filename,
    format,
    sha256Hex,
    byteSize,
    title,
    authors: formatMeta.authors,
    editionLabel,
    publicationYear,
    publisher,
    isbn,
    language: formatMeta.language,
    jurisdiction,
    primaryActEli,
    commentsOn: formatMeta.commentsOn,
    lawAsOf: formatMeta.lawAsOf,
    frontMatterProblems: formatMeta.problems,
    partLabel: {
      value: fnSignals.partLabel,
      source: "filename",
      confidence: fnSignals.sequenceNumber !== null ? "high" : "low",
    },
    volumeLabel: fnSignals.volumeLabel
      ? {
          value: fnSignals.volumeLabel,
          source: "filename",
          confidence: "high",
        }
      : null,
    sequenceNumber: fnSignals.sequenceNumber,
    commonStem: fnSignals.commonStem,
  };
};

export const toDerivedMetadataSnapshot = (
  derived: DerivedLibraryFileMetadata,
): LibraryDerivedMetadataSnapshot => ({
  title: derived.title?.value ?? null,
  authors: derived.authors ? [...derived.authors.value] : [],
  editionLabel: derived.editionLabel?.value ?? null,
  publicationYear: derived.publicationYear?.value ?? null,
  publisher: derived.publisher?.value ?? null,
  isbn: derived.isbn?.value ?? null,
  language: derived.language?.value ?? null,
  jurisdiction: derived.jurisdiction?.value ?? null,
  primaryActEli: derived.primaryActEli?.value ?? null,
  partLabel: derived.partLabel?.value ?? null,
  volumeLabel: derived.volumeLabel?.value ?? null,
});

const normalizeTitleForMatch = (title: string): string =>
  slugify(title, {
    charset: "ascii",
    separator: "-",
    maxLength: 160,
    fallback: "",
  });

const findBestExistingMatch = ({
  title,
  isbn,
  primaryActEli,
  existingWorks,
}: {
  title: string;
  isbn: string | null;
  primaryActEli: string | null;
  existingWorks: readonly ExistingWorkCandidate[];
}): LibraryImportSuggestedTarget => {
  if (isbn !== null) {
    for (const work of existingWorks) {
      for (const edition of work.editions) {
        if (edition.isbn && validateIsbnChecksum(edition.isbn) === isbn) {
          return {
            kind: "append_parts",
            workId: work.workId,
            workTitle: work.title,
            editionId: edition.editionId,
            editionLabel: edition.editionLabel,
            reason: `Matched ISBN ${isbn}`,
            confidence: "high",
          };
        }
      }
    }
  }

  const normalized = normalizeTitleForMatch(title);
  if (normalized.length >= 4) {
    for (const work of existingWorks) {
      const workNorm = normalizeTitleForMatch(work.title);
      if (
        work.editions.length > 0 &&
        (workNorm === normalized ||
          (primaryActEli !== null &&
            work.primaryActEli === primaryActEli &&
            (workNorm.includes(normalized) || normalized.includes(workNorm))))
      ) {
        return {
          kind: "new_edition",
          workId: work.workId,
          workTitle: work.title,
          reason: `Matched existing work "${work.title}"`,
          confidence: "medium",
        };
      }
    }
  }

  return { kind: "new_work" };
};

const shouldGroupAsOneBook = (
  files: readonly DerivedLibraryFileMetadata[],
): boolean => {
  if (files.length <= 1) {
    return true;
  }

  const isbns = new Set(
    files.map((f) => f.isbn?.value).filter((v): v is string => v !== undefined),
  );
  if (isbns.size > 1) {
    return false;
  }
  if (isbns.size === 1) {
    return true;
  }

  const numberedCount = files.filter((f) => f.sequenceNumber !== null).length;
  if (numberedCount >= Math.ceil(files.length * 0.6)) {
    return true;
  }

  const stems = new Set(files.map((f) => normalizeTitleForMatch(f.commonStem)));
  return stems.size === 1;
};

type IndexedDerivedFile = {
  fileIndex: number;
  meta: DerivedLibraryFileMetadata;
};

const compareIndexedFiles = (
  a: IndexedDerivedFile,
  b: IndexedDerivedFile,
): number => {
  const seqA = a.meta.sequenceNumber;
  const seqB = b.meta.sequenceNumber;
  if (seqA !== null && seqB !== null && seqA !== seqB) {
    return seqA - seqB;
  }
  if (seqA !== null && seqB === null) {
    return -1;
  }
  if (seqA === null && seqB !== null) {
    return 1;
  }
  return compareCodeUnit(a.meta.filename, b.meta.filename);
};

const detectSequenceGaps = (
  seenNumbers: ReadonlyMap<number, number>,
): LibraryImportPartWarning[] => {
  const sortedNumbers = [...seenNumbers.keys()].toSorted((a, b) => a - b);
  if (sortedNumbers.length < 2) {
    return [];
  }
  const min = sortedNumbers[0] ?? 1;
  const max = sortedNumbers.at(-1) ?? min;
  if (max - min > 200) {
    return [];
  }
  const warnings: LibraryImportPartWarning[] = [];
  for (let expected = min + 1; expected < max; expected += 1) {
    if (!seenNumbers.has(expected)) {
      warnings.push({
        kind: "missing_number",
        number: expected,
        message: `Missing part number ${String(expected)} in sequence`,
      });
    }
  }
  return warnings;
};

const firstPresent = <T>(
  items: readonly IndexedDerivedFile[],
  read: (meta: DerivedLibraryFileMetadata) => T | null | undefined,
): T | null => {
  for (const item of items) {
    const val = read(item.meta);
    if (val !== null && val !== undefined) {
      return val;
    }
  }
  return null;
};

/** The act files state they comment on, where one of them states it readably. */
export const statedActOfFiles = (
  files: readonly Pick<DerivedLibraryFileMetadata, "commentsOn">[],
): Extract<CommentedAct, { type: "act" }> | null => {
  for (const { commentsOn } of files) {
    if (commentsOn.type === "act") {
      return commentsOn;
    }
  }
  return null;
};

/** The act of a book: a stated one, else a cited one unless one was stated. */
const actOfFiles = (
  files: readonly DerivedLibraryFileMetadata[],
): { primaryActEli: string | null; jurisdiction: string | null } => {
  const stated = statedActOfFiles(files);
  if (stated !== null) {
    return { primaryActEli: stated.eli, jurisdiction: stated.jurisdiction };
  }
  const cited = files.some(({ commentsOn }) => commentsOn.type === "unreadable")
    ? undefined
    : files.find(({ primaryActEli }) => primaryActEli !== null);
  return {
    primaryActEli: cited?.primaryActEli?.value ?? null,
    jurisdiction: cited?.jurisdiction?.value ?? null,
  };
};

const extractGroupBibliography = (sorted: readonly IndexedDerivedFile[]) => {
  const first = sorted.at(0)?.meta;
  const bestTitleField =
    firstPresent(sorted, (m) =>
      m.title?.confidence === "high" ? m.title : null,
    ) ??
    first?.title ??
    null;

  const suggestedTitle =
    sorted.length > 1 && bestTitleField?.source === "filename"
      ? first?.commonStem || bestTitleField.value
      : (bestTitleField?.value ?? "Untitled work");

  const foundAuthors = firstPresent(sorted, (m) =>
    m.authors && m.authors.value.length > 0 ? m.authors.value : null,
  );
  const authors = foundAuthors ? [...foundAuthors] : [];
  const publicationYear = firstPresent(
    sorted,
    (m) => m.publicationYear?.value ?? null,
  );
  const publisher = firstPresent(sorted, (m) => m.publisher?.value ?? null);
  const isbn = firstPresent(sorted, (m) => m.isbn?.value ?? null);
  const language = firstPresent(sorted, (m) => m.language?.value ?? null);
  const { primaryActEli, jurisdiction } = actOfFiles(
    sorted.map(({ meta }) => meta),
  );
  const editionLabel = firstPresent(
    sorted,
    (m) => m.editionLabel?.value ?? null,
  );

  return {
    suggestedTitle,
    titleSource: bestTitleField?.source ?? ("filename" as const),
    authors,
    editionLabel,
    publicationYear,
    publisher,
    isbn,
    language,
    jurisdiction,
    primaryActEli,
    editorialCutoffDate: firstPresent(sorted, ({ lawAsOf }) =>
      lawAsOf.type === "day" ? lawAsOf.day : null,
    ),
  };
};

const buildGroupProposal = ({
  groupId,
  indexedFiles,
  existingWorks,
  existingShaIndex,
}: {
  groupId: string;
  indexedFiles: readonly IndexedDerivedFile[];
  existingWorks: readonly ExistingWorkCandidate[];
  existingShaIndex: ReadonlyMap<string, string>;
}): LibraryImportGroupProposal => {
  const sorted = indexedFiles.toSorted(compareIndexedFiles);
  const bib = extractGroupBibliography(sorted);

  const seenNumbers = new Map<number, number>();
  for (const item of sorted) {
    if (item.meta.sequenceNumber !== null) {
      seenNumbers.set(
        item.meta.sequenceNumber,
        (seenNumbers.get(item.meta.sequenceNumber) ?? 0) + 1,
      );
    }
  }

  const groupWarnings = detectSequenceGaps(seenNumbers);

  const parts: LibraryImportPlannedPart[] = sorted.map((item, ordinal) => {
    const partWarnings: LibraryImportPartWarning[] = [];
    const seq = item.meta.sequenceNumber;
    if (seq !== null && (seenNumbers.get(seq) ?? 0) > 1) {
      partWarnings.push({
        kind: "duplicate_number",
        number: seq,
        message: `Duplicate part number ${String(seq)}`,
      });
    }
    const dupWorkTitle = existingShaIndex.get(item.meta.sha256Hex);
    if (dupWorkTitle !== undefined) {
      partWarnings.push({
        kind: "duplicate_file",
        existingWorkTitle: dupWorkTitle,
        message: `Identical file already exists in "${dupWorkTitle}"`,
      });
    }
    return {
      fileIndex: item.fileIndex,
      logicalPartId: `part-${String(ordinal + 1).padStart(3, "0")}`,
      ordinal,
      filename: item.meta.filename,
      partLabel:
        item.meta.partLabel?.value ?? stripExtension(item.meta.filename),
      volumeLabel: item.meta.volumeLabel?.value ?? null,
      sequenceNumber: seq,
      warnings: partWarnings,
    };
  });

  const suggestedTarget = findBestExistingMatch({
    title: bib.suggestedTitle,
    isbn: bib.isbn,
    primaryActEli: bib.primaryActEli,
    existingWorks,
  });

  return {
    groupId,
    ...bib,
    suggestedTarget,
    parts,
    warnings: groupWarnings,
  };
};

export const planLibraryImport = ({
  files,
  existingWorks,
}: {
  files: readonly DerivedLibraryFileMetadata[];
  existingWorks: readonly ExistingWorkCandidate[];
}): LibraryImportPlan => {
  const existingShaIndex = new Map<string, string>();
  for (const work of existingWorks) {
    for (const edition of work.editions) {
      existingShaIndex.set(edition.sourceSha256Hex, work.title);
    }
  }

  const indexed = files.map((meta, fileIndex) => ({ fileIndex, meta }));
  if (shouldGroupAsOneBook(files)) {
    const group = buildGroupProposal({
      groupId: "group-1",
      indexedFiles: indexed,
      existingWorks,
      existingShaIndex,
    });
    const recommendedMode: LibraryImportGroupingMode =
      group.suggestedTarget.kind === "append_parts"
        ? "attach_existing_edition"
        : "one_book";
    return {
      recommendedMode,
      totalFiles: files.length,
      groups: [group],
    };
  }

  const groups = indexed.map((item, index) =>
    buildGroupProposal({
      groupId: `group-${String(index + 1)}`,
      indexedFiles: [item],
      existingWorks,
      existingShaIndex,
    }),
  );

  return {
    recommendedMode: "separate_books",
    totalFiles: files.length,
    groups,
  };
};

import { panic } from "better-result";

import { normalizeUnicode } from "@stll/text-normalize";

import { MAX_TRANSCRIPTION_VOCABULARY_TERM_LENGTH } from "./transcription";

/**
 * The organization's dictation words: names and terms every member's
 * dictation should spell the organization's way. Administrators keep one
 * list for the whole organization; the API picks the few that matter for
 * each dictation, so the list may be long.
 */

/** How many words one organization's list holds. */
export const MAX_ORGANIZATION_DICTATION_TERMS = 10_000;
/** A word's length in UTF-16 code units, the transcription limit. */
export const MAX_DICTATION_TERM_LENGTH =
  MAX_TRANSCRIPTION_VOCABULARY_TERM_LENGTH;
/** How many words one add, check or delete request carries; a longer
 *  import goes in several requests. */
export const MAX_DICTATION_TERMS_PER_REQUEST = 2000;

// Controls other than whitespace (which becomes a space), and the
// bidirectional controls and marks, which would reorder or hide text.
const REFUSED_CHARACTERS = /[\p{Cc}\p{Bidi_Control}]/u;
const WHITESPACE_RUN = /\s+/gu;

export type DictationTermReading =
  | { type: "term"; term: string; key: string }
  | { type: "blank" }
  | { type: "too-long" }
  | { type: "invalid" };

/** The key two spellings of one word share: lowercase, NFC. Diacritics stay,
 *  so "Novák" and "Novak" are two words. */
export const dictationTermKey = (term: string): string =>
  normalizeUnicode(term, "NFC").toLowerCase();

/**
 * One word as the list stores it: NFC, each run of whitespace one space,
 * trimmed. A blank line is nothing; a word longer than transcription
 * accepts, or one holding a control character, is refused.
 */
export const readDictationTerm = (raw: string): DictationTermReading => {
  const spaced = normalizeUnicode(raw, "NFC")
    .replaceAll(WHITESPACE_RUN, " ")
    .trim();
  if (spaced.length === 0) {
    return { type: "blank" };
  }
  if (REFUSED_CHARACTERS.test(spaced)) {
    return { type: "invalid" };
  }
  if (spaced.length > MAX_DICTATION_TERM_LENGTH) {
    return { type: "too-long" };
  }
  return { type: "term", term: spaced, key: dictationTermKey(spaced) };
};

/** A stored word as a request schema checks it. */
export const isStoredDictationTerm = (raw: string): boolean => {
  const reading = readDictationTerm(raw);
  return reading.type === "term" && reading.term === raw;
};

export type DictationTermImport = {
  /** Each new word once, in the order it came. */
  terms: { term: string; key: string }[];
  /** Lines that repeat a word already in the import. */
  repeated: number;
  tooLong: number;
  invalid: number;
};

/** Words an import names, each once by its key; blank lines are skipped. */
export const readDictationTermImport = (
  lines: readonly string[],
): DictationTermImport => {
  const seen = new Map<string, string>();
  let repeated = 0;
  let tooLong = 0;
  let invalid = 0;
  for (const line of lines) {
    const reading = readDictationTerm(line);
    switch (reading.type) {
      case "blank":
        break;
      case "too-long":
        tooLong += 1;
        break;
      case "invalid":
        invalid += 1;
        break;
      case "term":
        if (seen.has(reading.key)) {
          repeated += 1;
        } else {
          seen.set(reading.key, reading.term);
        }
        break;
      default:
        reading satisfies never;
        return panic("Unknown dictation word reading");
    }
  }
  return {
    terms: [...seen].map(([key, term]) => ({ term, key })),
    repeated,
    tooLong,
    invalid,
  };
};

/**
 * The lines of a pasted list or an imported file. A CSV file gives the
 * first cell of each record (quotes allowed, so a word may hold a comma);
 * anything else gives one word per line.
 */
export const dictationImportLines = (
  text: string,
  format: "lines" | "csv",
): string[] => {
  const body = text.replace(/^\uFEFF/u, "");
  return format === "csv" ? csvFirstCells(body) : body.split(/\r\n|\r|\n/u);
};

const isCsvSeparator = (character: string): boolean =>
  character === "," || character === ";" || character === "\t";

/**
 * The first cell of each CSV record. A quoted cell in any column may hold
 * separators and line breaks, so records are found across the whole text,
 * never by splitting it into lines first.
 */
const csvFirstCells = (text: string): string[] => {
  const cells: string[] = [];
  let cell = "";
  let column = 0;
  // `start`: nothing but spaces read in this cell yet; `quoted`: inside
  // quotes; `closed`: after a closing quote; `plain`: an unquoted cell.
  let state: "start" | "quoted" | "closed" | "plain" = "start";
  for (let index = 0; index < text.length; index += 1) {
    const character = text.charAt(index);
    if (state === "quoted") {
      if (character !== '"') {
        cell += column === 0 ? character : "";
      } else if (text.charAt(index + 1) === '"') {
        cell += column === 0 ? '"' : "";
        index += 1;
      } else {
        state = "closed";
      }
      continue;
    }
    if (character === "\r" || character === "\n") {
      if (character === "\r" && text.charAt(index + 1) === "\n") {
        index += 1;
      }
      cells.push(cell);
      cell = "";
      column = 0;
      state = "start";
      continue;
    }
    if (isCsvSeparator(character)) {
      column += 1;
      state = "start";
      continue;
    }
    if (state === "start" && character === '"') {
      if (column === 0) {
        cell = "";
      }
      state = "quoted";
      continue;
    }
    if (state === "closed") {
      continue;
    }
    if (state === "start" && character.trim() !== "") {
      state = "plain";
    }
    cell += column === 0 ? character : "";
  }
  cells.push(cell);
  return cells;
};

/** How a list of words is kept in a file: one word per line, or a CSV
 *  with a `term` column. */
export const DICTATION_TERM_FILE_FORMATS = ["text", "csv"] as const;

export type DictationTermFileFormat =
  (typeof DICTATION_TERM_FILE_FORMATS)[number];

/** The header of the one column an export writes and an import skips. */
const CSV_TERM_HEADER = "term";
const BYTE_ORDER_MARK = "﻿";
/** A cell a spreadsheet would run as a formula, after any guard quotes an
 *  export put in front of it. */
const FORMULA_START = /^'*[=+\-@]/u;
const CSV_NEEDS_QUOTES = /[",;\t\r\n']/u;

/**
 * A file's format: its extension when it names one, else its content. A
 * file whose first line is the `term` header, or starts with a quote, is a
 * CSV; anything else holds one word per line.
 */
export const dictationTermFileFormat = (
  fileName: string,
  text: string,
): DictationTermFileFormat => {
  const name = fileName.toLowerCase();
  if (name.endsWith(".csv") || name.endsWith(".tsv")) {
    return "csv";
  }
  if (name.endsWith(".txt")) {
    return "text";
  }
  const first =
    dictationImportLines(text, "lines")
      .find((line) => line.trim() !== "")
      ?.trim() ?? "";
  return first.startsWith('"') || first.toLowerCase() === CSV_TERM_HEADER
    ? "csv"
    : "text";
};

/**
 * The words a file holds, one per line as `readDictationTermImport` reads
 * them: a CSV gives the first cell of each record without its `term`
 * header, and a cell an export guarded against formulas loses its guard.
 */
export const dictationTermFileLines = (
  text: string,
  format: DictationTermFileFormat,
): string[] => {
  switch (format) {
    case "text":
      return dictationImportLines(text, "lines");
    case "csv": {
      const cells = dictationImportLines(text, "csv").map((cell) =>
        cell.startsWith("'") && FORMULA_START.test(cell.slice(1))
          ? cell.slice(1)
          : cell,
      );
      const header = cells.findIndex((cell) => cell.trim() !== "");
      return header !== -1 &&
        cells[header]?.trim().toLowerCase() === CSV_TERM_HEADER
        ? cells.slice(header + 1)
        : cells;
    }
    default:
      format satisfies never;
      return panic("Unknown dictation word file format");
  }
};

const csvCell = (term: string): string => {
  // A spreadsheet opening the file must not run a word as a formula.
  const guarded = FORMULA_START.test(term) ? `'${term}` : term;
  return CSV_NEEDS_QUOTES.test(guarded)
    ? `"${guarded.replaceAll('"', '""')}"`
    : guarded;
};

/**
 * A list of words as a file: one per line, or a CSV with a `term` header
 * and a byte order mark, so a spreadsheet reads its UTF-8. Reading it back
 * with `dictationTermFileLines` gives the same words.
 */
export const dictationTermFileText = (
  terms: readonly string[],
  format: DictationTermFileFormat,
): string => {
  switch (format) {
    case "text":
      return terms.map((term) => `${term}\n`).join("");
    case "csv":
      return `${BYTE_ORDER_MARK}${[CSV_TERM_HEADER, ...terms.map(csvCell)]
        .map((row) => `${row}\r\n`)
        .join("")}`;
    default:
      format satisfies never;
      return panic("Unknown dictation word file format");
  }
};

/** Whether imported words join the list or take its place. */
export const DICTATION_TERM_IMPORT_MODES = ["merge", "replace"] as const;

export type DictationTermImportMode =
  (typeof DICTATION_TERM_IMPORT_MODES)[number];

export type DictationTermImportPlan = {
  /** The list as it will be stored, in order. */
  terms: string[];
  /** Words the list did not hold. */
  added: number;
  /** Words of the file the list already held: kept, not added again. */
  listed: number;
  /** Lines that repeat a word earlier in the file. */
  repeated: number;
  tooLong: number;
  invalid: number;
  /** New words past the list's limit, left out. */
  overLimit: number;
  /** Words of the list a replacement does not keep. */
  removed: number;
};

type PlanDictationTermImportOptions = {
  current: readonly string[];
  imported: DictationTermImport;
  mode: DictationTermImportMode;
  /** How many words the list holds. */
  limit: number;
};

/** What confirming an import stores, and what it leaves out and why. */
export const planDictationTermImport = ({
  current,
  imported,
  mode,
  limit,
}: PlanDictationTermImportOptions): DictationTermImportPlan => {
  const currentKeys = new Set(current.map(dictationTermKey));
  const kept = mode === "merge" ? [...current] : [];
  const keys = new Set(kept.map(dictationTermKey));
  let listed = 0;
  let added = 0;
  let overLimit = 0;
  for (const { term, key } of imported.terms) {
    const known = currentKeys.has(key);
    if (known) {
      listed += 1;
    }
    if (keys.has(key)) {
      continue;
    }
    if (kept.length >= limit) {
      overLimit += 1;
      continue;
    }
    kept.push(term);
    keys.add(key);
    if (!known) {
      added += 1;
    }
  }
  return {
    terms: kept,
    added,
    listed,
    repeated: imported.repeated,
    tooLong: imported.tooLong,
    invalid: imported.invalid,
    overLimit,
    removed: current.filter((term) => !keys.has(dictationTermKey(term))).length,
  };
};

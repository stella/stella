import { panic } from "better-result";

import { pushEach } from "@stll/collections";
import { normalizeUnicode } from "@stll/text-normalize";

import customWordsContract from "./dictation-custom-words.json";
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
 *  so "Prvák" and "Prvak" are two words. */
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

/**
 * A member's custom word on the desktop, with the forms it is misheard as:
 * what a transcript may hold in its place, written as the word. The forms
 * stay on that computer; an organization's words have none.
 */
export type DictationCustomWord = {
  word: string;
  misheard: string[];
};

/** How many forms one custom word may be misheard as; the desktop's native
 *  side reads the same file. */
export const MAX_DICTATION_MISHEARD_FORMS =
  customWordsContract.maxMisheardForms;

/** Separates a word's misheard forms in a CSV cell, so a form cannot hold
 *  it. */
const DICTATION_MISHEARD_SEPARATOR = "|";

/** A misheard form as a custom word holds it: read as a word is, but
 *  refused for any control character, a tab included, before whitespace
 *  is made spaces, for the separator of the CSV cell its forms share, and
 *  without a letter or digit: a form is matched by its words. */
export const readDictationMisheardForm = (
  raw: string,
): DictationTermReading => {
  if (REFUSED_CHARACTERS.test(raw.trim())) {
    return { type: "invalid" };
  }
  const reading = readDictationTerm(raw);
  return reading.type === "term" &&
    (reading.term.includes(DICTATION_MISHEARD_SEPARATOR) ||
      !/[\p{L}\p{N}]/u.test(reading.term))
    ? { type: "invalid" }
    : reading;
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
  return format === "csv"
    ? csvRecords(body).map((cells) => cells.at(0) ?? "")
    : body.split(/\r\n|\r|\n/u);
};

const isCsvSeparator = (character: string): boolean =>
  character === "," || character === ";" || character === "\t";

/**
 * The cells of each CSV record. A quoted cell may hold separators and line
 * breaks, so records are found across the whole text, never by splitting
 * it into lines first.
 */
const csvRecords = (text: string): string[][] => {
  const records: string[][] = [];
  let record: string[] = [];
  let cell = "";
  // `start`: nothing but spaces read in this cell yet; `quoted`: inside
  // quotes; `closed`: after a closing quote; `plain`: an unquoted cell.
  let state: "start" | "quoted" | "closed" | "plain" = "start";
  const endCell = () => {
    record.push(cell);
    cell = "";
    state = "start";
  };
  for (let index = 0; index < text.length; index += 1) {
    const character = text.charAt(index);
    if (state === "quoted") {
      if (character !== '"') {
        cell += character;
      } else if (text.charAt(index + 1) === '"') {
        cell += '"';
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
      endCell();
      records.push(record);
      record = [];
      continue;
    }
    if (isCsvSeparator(character)) {
      endCell();
      continue;
    }
    if (state === "start" && character === '"') {
      cell = "";
      state = "quoted";
      continue;
    }
    if (state === "closed") {
      continue;
    }
    if (state === "start" && character.trim() !== "") {
      state = "plain";
    }
    cell += character;
  }
  endCell();
  records.push(record);
  return records;
};

/** How a list of words is kept in a file: one word per line, its misheard
 *  forms after it apart by tabs, or a CSV with a `term` column and a
 *  `misheard` column of forms apart by `|`. */
export const DICTATION_TERM_FILE_FORMATS = ["text", "csv"] as const;

export type DictationTermFileFormat =
  (typeof DICTATION_TERM_FILE_FORMATS)[number];

/** The headers of the columns an export writes and an import skips. */
const CSV_TERM_HEADER = "term";
const CSV_MISHEARD_HEADER = "misheard";
/** Separates a word from its misheard forms in a text file. */
const TEXT_FORM_SEPARATOR = "\t";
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
  const firstCell = first.split(/[,;]/u).at(0)?.trim().toLowerCase();
  return first.startsWith('"') || firstCell === CSV_TERM_HEADER
    ? "csv"
    : "text";
};

/** A cell as written before an export guarded it against formulas. */
const unguarded = (cell: string): string =>
  cell.startsWith("'") && FORMULA_START.test(cell.slice(1))
    ? cell.slice(1)
    : cell;

/**
 * The words a file holds with their misheard forms, as written: a line
 * gives a word and the forms after it apart by tabs; a CSV gives the
 * first cell of each record without its `term` header, and the forms in
 * its `misheard` column when the header names one. A cell an export
 * guarded against formulas loses its guard. Read each word with
 * `readDictationTermImport`, each form with `readDictationMisheardForm`.
 */
export const dictationTermFileRows = (
  text: string,
  format: DictationTermFileFormat,
): DictationCustomWord[] => {
  switch (format) {
    case "text":
      return dictationImportLines(text, "lines").map((line) => {
        const [word = "", ...misheard] = line.split(TEXT_FORM_SEPARATOR);
        return { word, misheard };
      });
    case "csv": {
      const records = csvRecords(text.replace(/^﻿/u, "")).map((cells) =>
        cells.map(unguarded),
      );
      const headerAt = records.findIndex(
        (cells) => (cells.at(0) ?? "").trim() !== "",
      );
      const header = records.at(headerAt);
      const named =
        header !== undefined &&
        header.at(0)?.trim().toLowerCase() === CSV_TERM_HEADER;
      const formsAt = named
        ? header.findIndex(
            (cell) => cell.trim().toLowerCase() === CSV_MISHEARD_HEADER,
          )
        : -1;
      return (named ? records.slice(headerAt + 1) : records).map((cells) => {
        const forms = formsAt > 0 ? (cells.at(formsAt) ?? "") : "";
        return {
          word: cells.at(0) ?? "",
          misheard:
            forms === "" ? [] : forms.split(DICTATION_MISHEARD_SEPARATOR),
        };
      });
    }
    default:
      format satisfies never;
      return panic("Unknown dictation word file format");
  }
};

/**
 * The words a file holds, one per line as `readDictationTermImport` reads
 * them, without their misheard forms: an organization's words have none.
 */
export const dictationTermFileLines = (
  text: string,
  format: DictationTermFileFormat,
): string[] => dictationTermFileRows(text, format).map(({ word }) => word);

const csvCell = (term: string): string => {
  // A spreadsheet opening the file must not run a word as a formula.
  const guarded = FORMULA_START.test(term) ? `'${term}` : term;
  return CSV_NEEDS_QUOTES.test(guarded)
    ? `"${guarded.replaceAll('"', '""')}"`
    : guarded;
};

/**
 * A list of words as a file: one per line with its misheard forms after
 * it apart by tabs, or a CSV with a `term` header and a byte order mark,
 * so a spreadsheet reads its UTF-8, and a `misheard` column when a word
 * has forms. Reading it back with `dictationTermFileRows` gives the same
 * words and forms.
 */
export const dictationTermFileText = (
  words: readonly DictationCustomWord[],
  format: DictationTermFileFormat,
): string => {
  switch (format) {
    case "text":
      return words
        .map(
          ({ word, misheard }) =>
            `${[word, ...misheard].join(TEXT_FORM_SEPARATOR)}\n`,
        )
        .join("");
    case "csv": {
      const withForms = words.some(({ misheard }) => misheard.length > 0);
      const header = withForms
        ? `${CSV_TERM_HEADER},${CSV_MISHEARD_HEADER}`
        : CSV_TERM_HEADER;
      const rows = words.map(({ word, misheard }) => {
        if (!withForms) {
          return csvCell(word);
        }
        const forms =
          misheard.length === 0
            ? ""
            : csvCell(misheard.join(DICTATION_MISHEARD_SEPARATOR));
        return `${csvCell(word)},${forms}`;
      });
      return `${BYTE_ORDER_MARK}${[header, ...rows]
        .map((row) => `${row}\r\n`)
        .join("")}`;
    }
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
  /** The list as it will be stored, in order, with each word's forms. */
  words: DictationCustomWord[];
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
  /** Misheard forms of the file left out: refused, past a word's limit,
   *  another listed word, or a form another word holds. */
  misheardLeftOut: number;
};

type PlanDictationTermImportOptions = {
  current: readonly DictationCustomWord[];
  /** The file's words and forms, as `dictationTermFileRows` reads them. */
  rows: readonly DictationCustomWord[];
  mode: DictationTermImportMode;
  /** How many words the list holds. */
  limit: number;
};

/**
 * What confirming an import stores, and what it leaves out and why. A word
 * the list keeps gains the file's forms after its own, up to its limit.
 */
export const planDictationTermImport = ({
  current,
  rows,
  mode,
  limit,
}: PlanDictationTermImportOptions): DictationTermImportPlan => {
  const imported = readDictationTermImport(rows.map(({ word }) => word));
  const fileForms = new Map<string, string[]>();
  for (const { word, misheard } of rows) {
    const reading = readDictationTerm(word);
    if (reading.type !== "term") {
      continue;
    }
    const forms = fileForms.get(reading.key);
    if (forms === undefined) {
      fileForms.set(reading.key, [...misheard]);
    } else {
      pushEach(forms, misheard);
    }
  }
  const currentKeys = new Set(
    current.map(({ word }) => dictationTermKey(word)),
  );
  const kept = (mode === "merge" ? current : []).map(({ word, misheard }) => ({
    word,
    own: misheard,
    incoming: fileForms.get(dictationTermKey(word)) ?? [],
  }));
  const keys = new Set(kept.map(({ word }) => dictationTermKey(word)));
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
    kept.push({ word: term, own: [], incoming: fileForms.get(key) ?? [] });
    keys.add(key);
    if (!known) {
      added += 1;
    }
  }
  let misheardLeftOut = 0;
  // Each form on one word only, as the editor and the native side keep it:
  // every word's own forms first, so a file's form never takes one a word
  // already holds, then the file's forms in order, the first word that
  // lists one keeping it.
  const taken = new Set<string>();
  const words = kept.map(({ word }) => {
    const misheard: string[] = [];
    return { word, misheard };
  });
  // A repeat, or the word itself, is no form left out; only the file's
  // forms are counted.
  const take = (at: number, raw: string, counted: boolean) => {
    const target = words.at(at);
    const reading = readDictationMisheardForm(raw);
    if (target === undefined || reading.type === "blank") {
      return;
    }
    if (
      reading.type === "term" &&
      (target.misheard.some((form) => dictationTermKey(form) === reading.key) ||
        reading.key === dictationTermKey(target.word))
    ) {
      return;
    }
    if (
      reading.type !== "term" ||
      keys.has(reading.key) ||
      taken.has(reading.key) ||
      target.misheard.length >= MAX_DICTATION_MISHEARD_FORMS
    ) {
      misheardLeftOut += counted ? 1 : 0;
      return;
    }
    taken.add(reading.key);
    target.misheard.push(reading.term);
  };
  for (const [at, { own }] of kept.entries()) {
    for (const form of own) {
      take(at, form, false);
    }
  }
  for (const [at, { incoming }] of kept.entries()) {
    for (const form of incoming) {
      take(at, form, true);
    }
  }
  return {
    words,
    added,
    listed,
    repeated: imported.repeated,
    tooLong: imported.tooLong,
    invalid: imported.invalid,
    overLimit,
    removed: current.filter(({ word }) => !keys.has(dictationTermKey(word)))
      .length,
    misheardLeftOut,
  };
};

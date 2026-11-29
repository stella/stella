import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  DICTATION_TERM_FILE_FORMATS,
  dictationTermFileFormat,
  dictationTermFileLines,
  dictationTermFileText,
  MAX_DICTATION_TERM_LENGTH,
  planDictationTermImport,
  readDictationTermImport,
} from "./dictation-vocabulary";

/** The words a file of `format` named `name` holds, as an import reads them. */
const imported = (text: string, name: string) =>
  readDictationTermImport(
    dictationTermFileLines(text, dictationTermFileFormat(name, text)),
  );

const terms = (text: string, name: string) =>
  imported(text, name).terms.map(({ term }) => term);

/** Words a list may hold: what an import of `raw` keeps. */
const listable = (raw: readonly string[]) =>
  readDictationTermImport(raw).terms.map(({ term }) => term);

const AWKWARD = [
  "Novák",
  "Hogan, Lovells",
  'Say "hi"',
  "=SUM(A1)",
  "'=already guarded",
  "''+twice",
  "+420 777",
  "-ová",
  "@firm",
  "x;y",
  "tab\there",
  "Ďurišová & spol.",
  "term",
  "Term",
  "'quoted start",
  " spaced ",
  "عبد الله",
  "x".repeat(MAX_DICTATION_TERM_LENGTH),
] as const;

describe("a list of words in a file", () => {
  test("reads back as the same words in either format, however awkward", () => {
    assertProperty(
      "export then import yields the same words in the same order",
      fc.property(
        fc.array(
          fc.oneof(
            fc.constantFrom(...AWKWARD),
            fc.string({ unit: "grapheme", maxLength: 40 }),
            fc.string({ unit: "binary", maxLength: 20 }),
          ),
          { maxLength: 60 },
        ),
        fc.constantFrom(...DICTATION_TERM_FILE_FORMATS),
        (raw, format) => {
          const words = listable(raw);
          const name = format === "csv" ? "words.csv" : "words.txt";
          const text = dictationTermFileText(words, format);
          const read = imported(text, name);
          expect(read.terms.map(({ term }) => term)).toEqual(words);
          expect([read.repeated, read.tooLong, read.invalid]).toEqual([
            0, 0, 0,
          ]);
        },
      ),
    );
  });

  test("a CSV export starts with a byte order mark and a term header, and keeps formulas inert", () => {
    const text = dictationTermFileText(["=SUM(A1)", "Hogan, Lovells"], "csv");
    expect(text).toBe('﻿term\r\n"\'=SUM(A1)"\r\n"Hogan, Lovells"\r\n');
    expect(terms(text, "words.csv")).toEqual(["=SUM(A1)", "Hogan, Lovells"]);
  });

  test("the format follows the extension, else the content", () => {
    expect(dictationTermFileFormat("Words.CSV", "Novák")).toBe("csv");
    expect(dictationTermFileFormat("words.tsv", "Novák")).toBe("csv");
    expect(dictationTermFileFormat("words.txt", "term\nNovák")).toBe("text");
    expect(dictationTermFileFormat("words", "﻿\r\n Term \r\nNovák")).toBe(
      "csv",
    );
    expect(dictationTermFileFormat("words", '"Smith, Jones",x')).toBe("csv");
    expect(dictationTermFileFormat("words", "Novák\nKPMG")).toBe("text");
  });

  test("a hand-made file: BOM, CRLF, blanks, quotes, duplicates and refusals", () => {
    const csv = [
      "﻿Term,misheard as",
      '"Smith, Jones & Co",smith jones',
      "",
      "Novák;client",
      "NOVÁK",
      "Novak",
      '"Say ""hi""",x',
      `${"x".repeat(MAX_DICTATION_TERM_LENGTH + 1)},too long`,
      "bell\u0007,refused",
      "",
    ].join("\r\n");
    expect(imported(csv, "export.csv")).toEqual({
      terms: [
        { term: "Smith, Jones & Co", key: "smith, jones & co" },
        { term: "Novák", key: "novák" },
        // Diacritics make another word.
        { term: "Novak", key: "novak" },
        { term: 'Say "hi"', key: 'say "hi"' },
      ],
      repeated: 1,
      tooLong: 1,
      invalid: 1,
    });
    const text = "﻿Novák\r\n\r\n  KPMG  \r\nkpmg\rDeloitte";
    expect(terms(text, "words.txt")).toEqual(["Novák", "KPMG", "Deloitte"]);
  });
});

describe("planning an import", () => {
  const read = (words: readonly string[]) => readDictationTermImport(words);

  test("merging adds new words after the list, up to its limit", () => {
    expect(
      planDictationTermImport({
        current: ["Novák", "KPMG"],
        imported: read(["kpmg", "Deloitte", "Deloitte", "EY", "PwC"]),
        mode: "merge",
        limit: 4,
      }),
    ).toEqual({
      terms: ["Novák", "KPMG", "Deloitte", "EY"],
      added: 2,
      listed: 1,
      repeated: 1,
      tooLong: 0,
      invalid: 0,
      overLimit: 1,
      removed: 0,
    });
  });

  test("replacing keeps only the file's words and counts what goes", () => {
    expect(
      planDictationTermImport({
        current: ["Novák", "KPMG", "EY"],
        imported: read(["kpmg", "Deloitte"]),
        mode: "replace",
        limit: 100,
      }),
    ).toEqual({
      terms: ["kpmg", "Deloitte"],
      added: 1,
      listed: 1,
      repeated: 0,
      tooLong: 0,
      invalid: 0,
      overLimit: 0,
      removed: 2,
    });
  });

  test("never stores more than the limit or a word twice", () => {
    assertProperty(
      "a planned list is within its limit and keyed once",
      fc.property(
        fc.array(fc.string({ maxLength: 8 }), { maxLength: 30 }),
        fc.array(fc.string({ maxLength: 8 }), { maxLength: 30 }),
        fc.constantFrom("merge", "replace"),
        fc.integer({ min: 0, max: 20 }),
        (current, file, mode, limit) => {
          const list = listable(current).slice(0, limit);
          const plan = planDictationTermImport({
            current: list,
            imported: read(file),
            mode,
            limit,
          });
          expect(plan.terms.length).toBeLessThanOrEqual(limit);
          expect(listable(plan.terms)).toEqual(plan.terms);
          if (mode === "merge") {
            expect(plan.terms.slice(0, list.length)).toEqual(list);
            expect(plan.terms.length).toBe(list.length + plan.added);
            expect(plan.removed).toBe(0);
          } else {
            expect(plan.terms).toEqual(listable(file).slice(0, limit));
          }
        },
      ),
    );
  });
});

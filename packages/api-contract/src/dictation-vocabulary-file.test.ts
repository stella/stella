import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  DICTATION_TERM_FILE_FORMATS,
  type DictationCustomWord,
  dictationTermFileFormat,
  dictationTermFileLines,
  dictationTermFileRows,
  dictationTermFileText,
  dictationTermKey,
  MAX_DICTATION_MISHEARD_FORMS,
  MAX_DICTATION_TERM_LENGTH,
  planDictationTermImport,
  readDictationMisheardForm,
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

const awkwardText = fc.oneof(
  fc.constantFrom(...AWKWARD),
  fc.string({ unit: "grapheme", maxLength: 40 }),
  fc.string({ unit: "binary", maxLength: 20 }),
);

/** Forms a word may hold: what reading `raw` keeps, each once. */
const listableForms = (raw: readonly string[]) => {
  const seen = new Set<string>();
  return raw
    .flatMap((form) => {
      const reading = readDictationMisheardForm(form);
      if (reading.type !== "term" || seen.has(reading.key)) {
        return [];
      }
      seen.add(reading.key);
      return [reading.term];
    })
    .slice(0, MAX_DICTATION_MISHEARD_FORMS);
};

const withoutForms = (words: readonly string[]): DictationCustomWord[] =>
  words.map((word) => ({ word, misheard: [] }));

/** The rows of a file that hold a word. */
const rowsOf = (text: string, name: string) =>
  dictationTermFileRows(text, dictationTermFileFormat(name, text)).filter(
    ({ word }) => word.trim() !== "",
  );

describe("a list of words in a file", () => {
  test("export then import yields the same words in the same order", () => {
    assertProperty(
      "export then import yields the same words in the same order",
      fc.property(
        fc.array(awkwardText, { maxLength: 60 }),
        fc.constantFrom(...DICTATION_TERM_FILE_FORMATS),
        (raw, format) => {
          const words = listable(raw);
          const name = format === "csv" ? "words.csv" : "words.txt";
          const text = dictationTermFileText(withoutForms(words), format);
          const read = imported(text, name);
          expect(read.terms.map(({ term }) => term)).toEqual(words);
          expect([read.repeated, read.tooLong, read.invalid]).toEqual([
            0, 0, 0,
          ]);
        },
      ),
    );
  });

  test("export then import yields the same words and misheard forms", () => {
    assertProperty(
      "export then import yields the same words and misheard forms",
      fc.property(
        fc.array(
          fc.tuple(awkwardText, fc.array(awkwardText, { maxLength: 7 })),
          { maxLength: 30 },
        ),
        fc.constantFrom(...DICTATION_TERM_FILE_FORMATS),
        (raw, format) => {
          const words = listable(raw.map(([word]) => word)).map(
            (word, index) => ({
              word,
              misheard: listableForms(raw.at(index)?.[1] ?? []),
            }),
          );
          const name = format === "csv" ? "words.csv" : "words.txt";
          const text = dictationTermFileText(words, format);
          expect(rowsOf(text, name)).toEqual(words);
          // An organization's import reads the same file's words alone.
          expect(terms(text, name)).toEqual(words.map(({ word }) => word));
        },
      ),
    );
  });

  test("a CSV export starts with a byte order mark and a term header, and keeps formulas inert", () => {
    const text = dictationTermFileText(
      withoutForms(["=SUM(A1)", "Hogan, Lovells"]),
      "csv",
    );
    expect(text).toBe('﻿term\r\n"\'=SUM(A1)"\r\n"Hogan, Lovells"\r\n');
    expect(terms(text, "words.csv")).toEqual(["=SUM(A1)", "Hogan, Lovells"]);
  });

  test("misheard forms follow a word on its line, or fill a misheard column of a CSV", () => {
    const words = [
      { word: "Dvořák", misheard: ["vorzak", "=dvorschak"] },
      { word: "KPMG", misheard: [] },
    ];
    expect(dictationTermFileText(words, "text")).toBe(
      "Dvořák\tvorzak\t=dvorschak\nKPMG\n",
    );
    const csv = dictationTermFileText(words, "csv");
    expect(csv).toBe("﻿term,misheard\r\nDvořák,vorzak|=dvorschak\r\nKPMG,\r\n");
    // Without an extension, the header still says it is a CSV.
    expect(rowsOf(csv, "words")).toEqual(words);
  });

  test("the format follows the extension, else the content", () => {
    expect(dictationTermFileFormat("Words.CSV", "Novák")).toBe("csv");
    expect(dictationTermFileFormat("words.tsv", "Novák")).toBe("csv");
    expect(dictationTermFileFormat("words.txt", "term\nNovák")).toBe("text");
    expect(dictationTermFileFormat("words", "﻿\r\n Term \r\nNovák")).toBe(
      "csv",
    );
    expect(dictationTermFileFormat("words", "Term;misheard\nNovák")).toBe(
      "csv",
    );
    expect(dictationTermFileFormat("words", '"Smith, Jones",x')).toBe("csv");
    expect(dictationTermFileFormat("words", "Novák\nKPMG")).toBe("text");
    expect(dictationTermFileFormat("words", "Novák\tnovak\nKPMG")).toBe("text");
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
    // No column is named "misheard": the other columns hold no forms.
    expect(
      rowsOf(csv, "export.csv").every(({ misheard }) => misheard.length === 0),
    ).toBe(true);
    const text = "﻿Novák\r\n\r\n  KPMG  \r\nkpmg\rDeloitte";
    expect(terms(text, "words.txt")).toEqual(["Novák", "KPMG", "Deloitte"]);
  });

  test("a misheard form cannot hold the separator of its CSV cell", () => {
    expect(readDictationMisheardForm(" vorzak ")).toEqual({
      type: "term",
      term: "vorzak",
      key: "vorzak",
    });
    expect(readDictationMisheardForm("vor|zak")).toEqual({ type: "invalid" });
    // A tab is refused, not made a space.
    expect(readDictationMisheardForm("vor\tzak")).toEqual({ type: "invalid" });
    // A form is matched by its words: one needs a letter or a digit.
    expect(readDictationMisheardForm("...")).toEqual({ type: "invalid" });
    expect(readDictationMisheardForm("C++").type).toBe("term");
    expect(readDictationMisheardForm("  ")).toEqual({ type: "blank" });
  });
});

describe("planning an import", () => {
  const rows = (words: readonly string[]) => withoutForms(words);

  test("merging adds new words after the list, up to its limit", () => {
    expect(
      planDictationTermImport({
        current: withoutForms(["Novák", "KPMG"]),
        rows: rows(["kpmg", "Deloitte", "Deloitte", "EY", "PwC"]),
        mode: "merge",
        limit: 4,
      }),
    ).toEqual({
      words: withoutForms(["Novák", "KPMG", "Deloitte", "EY"]),
      added: 2,
      listed: 1,
      repeated: 1,
      tooLong: 0,
      invalid: 0,
      overLimit: 1,
      removed: 0,
      misheardLeftOut: 0,
    });
  });

  test("replacing keeps only the file's words and counts what goes", () => {
    expect(
      planDictationTermImport({
        current: withoutForms(["Novák", "KPMG", "EY"]),
        rows: rows(["kpmg", "Deloitte"]),
        mode: "replace",
        limit: 100,
      }),
    ).toEqual({
      words: withoutForms(["kpmg", "Deloitte"]),
      added: 1,
      listed: 1,
      repeated: 0,
      tooLong: 0,
      invalid: 0,
      overLimit: 0,
      removed: 2,
      misheardLeftOut: 0,
    });
  });

  test("a merged word gains the file's misheard forms after its own, up to its limit", () => {
    const plan = planDictationTermImport({
      current: [
        { word: "Dvořák", misheard: ["vorzak", "a", "b"] },
        { word: "KPMG", misheard: [] },
      ],
      rows: [
        { word: "dvořák", misheard: ["VORZAK", "c", "kpmg", "d|e", "f", "g"] },
        { word: "Novák", misheard: ["nowak", "", "Novák", "C"] },
      ],
      mode: "merge",
      limit: 10,
    });
    expect(plan.words).toEqual([
      { word: "Dvořák", misheard: ["vorzak", "a", "b", "c", "f"] },
      { word: "KPMG", misheard: [] },
      { word: "Novák", misheard: ["nowak"] },
    ]);
    // "kpmg" is a listed word, "d|e" is refused, "g" is past the limit,
    // "C" is a form of another word.
    expect(plan.misheardLeftOut).toBe(4);
  });

  test("a word's own misheard form is never taken by a form of the file", () => {
    const plan = planDictationTermImport({
      current: [
        { word: "Alpha", misheard: [] },
        { word: "Beta", misheard: ["bee"] },
      ],
      rows: [{ word: "Alpha", misheard: ["BEE", "alfah"] }],
      mode: "merge",
      limit: 10,
    });
    expect(plan.words).toEqual([
      { word: "Alpha", misheard: ["alfah"] },
      { word: "Beta", misheard: ["bee"] },
    ]);
    expect(plan.misheardLeftOut).toBe(1);
  });

  test("a planned list is within its limit and keyed once", () => {
    assertProperty(
      "a planned list is within its limit and keyed once",
      fc.property(
        fc.array(fc.string({ maxLength: 8 }), { maxLength: 30 }),
        fc.array(
          fc.tuple(
            fc.string({ maxLength: 8 }),
            fc.array(fc.string({ maxLength: 6 }), { maxLength: 8 }),
          ),
          { maxLength: 30 },
        ),
        fc.constantFrom("merge", "replace"),
        fc.integer({ min: 0, max: 20 }),
        (current, file, mode, limit) => {
          const list = listable(current).slice(0, limit);
          const plan = planDictationTermImport({
            current: withoutForms(list),
            rows: file.map(([word, misheard]) => ({ word, misheard })),
            mode,
            limit,
          });
          const planned = plan.words.map(({ word }) => word);
          expect(planned.length).toBeLessThanOrEqual(limit);
          expect(listable(planned)).toEqual(planned);
          const keys = new Set(planned.map((word) => word.toLowerCase()));
          for (const { misheard } of plan.words) {
            expect(misheard.length).toBeLessThanOrEqual(
              MAX_DICTATION_MISHEARD_FORMS,
            );
            expect(listableForms(misheard)).toEqual(misheard);
            expect(misheard.some((form) => keys.has(form.toLowerCase()))).toBe(
              false,
            );
          }
          const formKeys = plan.words.flatMap(({ misheard }) =>
            misheard.map(dictationTermKey),
          );
          expect(new Set(formKeys).size).toBe(formKeys.length);
          if (mode === "merge") {
            expect(planned.slice(0, list.length)).toEqual(list);
            expect(planned.length).toBe(list.length + plan.added);
            expect(plan.removed).toBe(0);
          } else {
            expect(planned).toEqual(
              listable(file.map(([word]) => word)).slice(0, limit),
            );
          }
        },
      ),
    );
  });
});

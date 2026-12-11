import { describe, expect, test } from "bun:test";

import {
  dictationImportLines,
  dictationTermKey,
  isStoredDictationTerm,
  MAX_DICTATION_TERM_LENGTH,
  readDictationTerm,
  readDictationTermImport,
} from "./dictation-vocabulary";

describe("a dictation word as the list stores it", () => {
  test("is NFC, single-spaced and trimmed, and keyed without case", () => {
    expect(readDictationTerm("  Harbor \t  Lights ")).toEqual({
      type: "term",
      term: "Harbor Lights",
      key: "harbor lights",
    });
    // "Prvák" with a combining acute composes to the same word.
    expect(readDictationTerm("Prvák")).toEqual({
      type: "term",
      term: "Prvák",
      key: "prvák",
    });
    // Diacritics stay: these are two words.
    expect(dictationTermKey("Prvák")).not.toBe(dictationTermKey("Prvak"));
  });

  test("a blank, a too long word and a control character are told apart", () => {
    expect(readDictationTerm(" \t ")).toEqual({ type: "blank" });
    expect(
      readDictationTerm("x".repeat(MAX_DICTATION_TERM_LENGTH)),
    ).toMatchObject({ type: "term" });
    expect(
      readDictationTerm("x".repeat(MAX_DICTATION_TERM_LENGTH + 1)),
    ).toEqual({ type: "too-long" });
    expect(readDictationTerm("bell\u0007")).toEqual({ type: "invalid" });
    expect(
      readDictationTerm(`left${String.fromCodePoint(0x20_2e)}right`),
    ).toEqual({ type: "invalid" });
  });

  test("a stored word is one that reads back unchanged", () => {
    expect(isStoredDictationTerm("Harbor Lights")).toBe(true);
    expect(isStoredDictationTerm(" Harbor Lights")).toBe(false);
    expect(isStoredDictationTerm("Harbor  Lights")).toBe(false);
    expect(isStoredDictationTerm("Prvák")).toBe(false);
    expect(isStoredDictationTerm("")).toBe(false);
  });
});

describe("an import", () => {
  test("names each word once and counts what it leaves out", () => {
    expect(
      readDictationTermImport([
        "Prvák",
        "",
        "prvák",
        "PRVÁK ",
        "x".repeat(MAX_DICTATION_TERM_LENGTH + 1),
        "a\u0000b",
        "Escrow",
      ]),
    ).toEqual({
      terms: [
        { term: "Prvák", key: "prvák" },
        { term: "Escrow", key: "escrow" },
      ],
      repeated: 2,
      tooLong: 1,
      invalid: 1,
    });
  });

  test("reads one word per line, or the first cell of each CSV row", () => {
    expect(dictationImportLines("﻿Prvák\r\nEscrow\rIBAN\n", "lines")).toEqual([
      "Prvák",
      "Escrow",
      "IBAN",
      "",
    ]);
    expect(
      dictationImportLines(
        'Prvák,client\n"Rent, deposit & fees";firm\n"Say ""hi""",x\nIBAN',
        "csv",
      ),
    ).toEqual(["Prvák", "Rent, deposit & fees", 'Say "hi"', "IBAN"]);
  });

  test("a quoted line break in a later CSV column stays inside its record", () => {
    expect(
      dictationImportLines(
        'Prvák,"client\r\ninternal note"\r\nIBAN,firm\n"Lot\nLtd",x',
        "csv",
      ),
    ).toEqual(["Prvák", "IBAN", "Lot\nLtd"]);
  });

  test("a CSV cell with spaces before its quote reads as quoted", () => {
    expect(
      dictationImportLines('  "Rent, deposit",x\n  Prvák ,y', "csv"),
    ).toEqual(["Rent, deposit", "  Prvák "]);
  });
});

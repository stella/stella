import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import type { SanitizedFileName } from "./sanitize-filename";
import {
  DOCX_EXT_RE,
  docxFileName,
  fileNameWithExtension,
  sanitizeFilename,
  sanitizeFilenamePreservingExtension,
  stripInvisibleFormatting,
} from "./sanitize-filename";

describe("sanitizeFilename", () => {
  test("replaces control and header-unsafe characters", () => {
    expect<string>(sanitizeFilename('evil\r\n"name?.pdf')).toBe(
      "evil___name_.pdf",
    );
  });

  test("neutralizes path traversal segments", () => {
    expect<string>(sanitizeFilename("../contracts/../../secret.docx")).toBe(
      "___contracts_______secret.docx",
    );
  });

  test("replaces leading and trailing dots after sanitization", () => {
    expect<string>(sanitizeFilename("...draft...")).toBe("__.draft___");
  });

  test("does not double-count a single dot filename", () => {
    expect<string>(sanitizeFilename(".")).toBe("_");
  });

  test("returns a SanitizedFileName branded type", () => {
    const result = sanitizeFilename("normal.pdf");
    // Compile-time check: result is assignable to SanitizedFileName
    const _branded: SanitizedFileName = result;
    expect(typeof _branded).toBe("string");
  });

  test("truncates at Unicode code-point boundaries", () => {
    const result = sanitizeFilename(`${"a".repeat(253)}😀z`);

    expect(result).toHaveLength(255);
    expect(result.endsWith("😀")).toBe(true);
    expect(() => encodeURIComponent(result)).not.toThrow();
  });

  test("bounds astral filenames by UTF-16 length", () => {
    const result = sanitizeFilename("😀".repeat(255));

    expect(result).toHaveLength(254);
    expect(Array.from(result)).toHaveLength(127);
    expect(() => encodeURIComponent(result)).not.toThrow();
  });

  test("replaces an existing unpaired surrogate", () => {
    const result = sanitizeFilename(`${"a".repeat(254)}\uD83Dx`);

    expect(result.endsWith("�")).toBe(true);
    expect(() => encodeURIComponent(result)).not.toThrow();
  });

  test("preserves the DOCX extension when truncating a long name", () => {
    const fileName = sanitizeFilenamePreservingExtension(
      `${"a".repeat(256)}.docx`,
    );

    expect(fileName).toHaveLength(255);
    expect(fileName.endsWith(".docx")).toBe(true);
  });

  test("keeps the extension of a long name cut right after a dot", () => {
    expect<string>(
      sanitizeFilenamePreservingExtension(`${"a".repeat(249)}.yyyy.docx`),
    ).toBe(`${"a".repeat(249)}.docx`);
  });

  test("removes format characters and keeps letters", () => {
    expect<string>(sanitizeFilename("a\u202Etxt.pdf")).toBe("atxt.pdf");
    expect<string>(
      sanitizeFilename("\u200E\u200F\u2066a\u2069\u00AD\u200B.pdf"),
    ).toBe("a.pdf");
    expect<string>(sanitizeFilename("Příloha č. 1.docx")).toBe(
      "Příloha č. 1.docx",
    );
    expect<string>(sanitizeFilename("شلום.pdf")).toBe("شلום.pdf");
  });

  test("checks traversal after format characters are gone", () => {
    expect<string>(sanitizeFilename("a.\u202E./b")).toBe("a___b");
  });

  test.each([
    ["Alfa s.r.o..docx", "Alfa s.r.o.docx"],
    ["Smlouva č. 5..pdf", "Smlouva č. 5.pdf"],
    ["Report .docx", "Report.docx"],
    ["Alfa s.r.o.\u200B.pdf", "Alfa s.r.o.pdf"],
    ["../..pdf", "___.pdf"],
    ["..docx", "_.docx"],
    [`${"a".repeat(249)}.yyyy.docx`, `${"a".repeat(249)}.docx`],
    [`${"a".repeat(249)}😀.docx`, `${"a".repeat(249)}.docx`],
  ])("keeps the extension of %s whole", (name, fileName) => {
    expect<string>(sanitizeFilename(name)).toBe(fileName);
    expect<string>(sanitizeFilenamePreservingExtension(name)).toBe(fileName);
  });

  test.each([
    ["Smlouva č. 5", "Smlouva č. 5"],
    ["Dodatek 2.1", "Dodatek 2.1"],
    ["Dodatek 2 .1", "Dodatek 2 .1"],
    ["verze 1. 2", "verze 1. 2"],
    ["Alfa s.r.o", "Alfa s.r.o"],
    ["Alfa s.r.o.", "Alfa s.r.o_"],
    ["archive.tar.gz", "archive.tar.gz"],
    [".gitignore", "_gitignore"],
  ])("reads no other extension into %s", (name, fileName) => {
    expect<string>(sanitizeFilename(name)).toBe(fileName);
  });

  test.each([
    ["A .b.1", "A .b.1"],
    [`${"a".repeat(250)} .b-x.1`, `${"a".repeat(250)} .b.1`],
    [".docx", "file.docx"],
  ])(
    "the extension-preserving form shortens only the base of %s",
    (name, fileName) => {
      expect<string>(sanitizeFilenamePreservingExtension(name)).toBe(fileName);
      expect<string>(sanitizeFilenamePreservingExtension(fileName)).toBe(
        fileName,
      );
    },
  );

  test("falls back when only format characters remain", () => {
    expect<string>(sanitizeFilename("\u202E\u200F")).toBe("file");
  });

  test("the extension-preserving form treats the extension the same way", () => {
    expect<string>(
      sanitizeFilenamePreservingExtension("a\u202E.t\u202Ext"),
    ).toBe("a.txt");
    expect<string>(
      sanitizeFilenamePreservingExtension(
        `${"a".repeat(260)}.d\u200Bo\u200Bc\u200Bx`,
      ),
    ).toBe(`${"a".repeat(250)}.docx`);
  });

  test("no format character but a joiner survives either form", async () => {
    await assertProperty(
      "no format character but a joiner survives either form",
      fc.property(fc.string({ unit: "binary" }), (name) => {
        for (const sanitized of [
          sanitizeFilename(name),
          sanitizeFilenamePreservingExtension(name),
        ]) {
          expect(sanitized.replaceAll(/[\u200C\u200D]/gu, "")).not.toMatch(
            /\p{Cf}/u,
          );
        }
      }),
    );
  });
});

describe("fileNameWithExtension", () => {
  test.each([
    { name: "Alfa s.r.o.", fileName: "Alfa s.r.o.xlsx" },
    { name: "Alfa a.s.", fileName: "Alfa a.s.xlsx" },
    { name: "A .b", fileName: "A .b.xlsx" },
    { name: "Alfa spol. s r.o.", fileName: "Alfa spol. s r.o.xlsx" },
    { name: " Alfa s.r.o. ", fileName: "Alfa s.r.o.xlsx" },
    { name: "Alfa s.r.o.\u200B", fileName: "Alfa s.r.o.xlsx" },
    { name: "...", fileName: "file.xlsx" },
    { name: "", fileName: "file.xlsx" },
    { name: "../Q1/2027", fileName: "___Q1_2027.xlsx" },
    {
      name: `${"a".repeat(249)}.bc`,
      fileName: `${"a".repeat(249)}.xlsx`,
    },
    {
      name: `${"a".repeat(249)}😀`,
      fileName: `${"a".repeat(249)}.xlsx`,
    },
  ])("names a file after $name", ({ name, fileName }) => {
    expect<string>(fileNameWithExtension({ name, extension: ".xlsx" })).toBe(
      fileName,
    );
  });

  test("keeps an extension of two parts", () => {
    expect<string>(
      fileNameWithExtension({ name: "Alfa s.r.o.", extension: ".tar.gz" }),
    ).toBe("Alfa s.r.o.tar.gz");
  });

  test("the extension stays whole behind any name", async () => {
    await assertProperty(
      "the extension stays whole behind any name",
      fc.property(
        fc.array(fc.constantFrom(".", " ", "a", "/", "😀", "\u202E"), {
          maxLength: 12,
        }),
        fc.nat({ max: 260 }),
        fc.constantFrom(".pdf" as const, ".xlsx" as const),
        (end, letters, extension) => {
          const fileName = fileNameWithExtension({
            name: "a".repeat(letters) + end.join(""),
            extension,
          });
          expect(fileName.length).toBeLessThanOrEqual(255);
          expect(fileName.endsWith(extension)).toBe(true);
          expect(fileName.slice(0, -extension.length)).toMatch(/[^.\s]$/u);
        },
      ),
    );
  });
});

describe("docxFileName", () => {
  test.each([
    ["Lease", "Lease.docx"],
    [".docx", "file.docx"],
    ["Lease.DOCX ", "Lease.DOCX"],
    ["Alfa s.r.o.", "Alfa s.r.o.docx"],
    ["Alfa s.r.o..docx", "Alfa s.r.o.docx"],
    ["a".repeat(255), `${"a".repeat(250)}.docx`],
  ])("names a Word document after %s", (name, fileName) => {
    expect<string>(docxFileName(name)).toBe(fileName);
    expect<string>(docxFileName(fileName)).toBe(fileName);
  });
});

describe("stripInvisibleFormatting", () => {
  test.each([
    "\u00AD",
    "\u061C",
    "\u200B",
    "\u200E",
    "\u200F",
    "\u202A",
    "\u202B",
    "\u202C",
    "\u202D",
    "\u202E",
    "\u2060",
    "\u2066",
    "\u2067",
    "\u2068",
    "\u2069",
    "\uFEFF",
  ])("removes format character %#", (character) => {
    expect(character).toMatch(/\p{Cf}/u);
    expect(stripInvisibleFormatting(`a${character}b.txt`)).toBe("ab.txt");
  });

  test("removes tag characters outside the basic plane", () => {
    expect(stripInvisibleFormatting("a\u{E0041}b")).toBe("ab");
  });

  test.each([
    "Smlouva o dílo č. 12 – příloha.docx",
    "ژاله-قرارداد.pdf",
    "שלום עולם.docx",
    "عقد الإيجار.pdf",
    "می\u200Cخواهم.docx",
    "क्\u200Dष.pdf",
    "👨\u200D👩\u200D👧.txt",
  ])("keeps %s unchanged", (name) => {
    expect(stripInvisibleFormatting(name)).toBe(name);
  });
});

describe("DOCX_EXT_RE", () => {
  test("matches trailing docx extension case-insensitively", () => {
    expect(DOCX_EXT_RE.test("template.DOCX")).toBe(true);
    expect(DOCX_EXT_RE.test("template.doc")).toBe(false);
  });
});

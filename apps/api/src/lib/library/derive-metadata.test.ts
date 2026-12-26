import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { libraryImportPlanSchema } from "@stll/api-contract/library-import-plan";

import {
  cutoffOfNewEdition,
  deriveLibraryFileMetadata,
  groupLibraryImport,
  planLibraryImport,
} from "@/api/lib/library/derive-metadata";
import { validateIsbnChecksum } from "@/api/lib/library/isbn";

const buildStoredZip = (entries: Record<string, string>): Uint8Array => {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const [name, content] of Object.entries(entries)) {
    const nameBytes = encoder.encode(name);
    const dataBytes = encoder.encode(content);

    const local = new Uint8Array(30 + nameBytes.length + dataBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04_03_4b_50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, 0, true);
    lv.setUint32(18, dataBytes.length, true);
    lv.setUint32(22, dataBytes.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(dataBytes, 30 + nameBytes.length);
    localParts.push(local);

    const cd = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02_01_4b_50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, 0, true);
    cv.setUint32(20, dataBytes.length, true);
    cv.setUint32(24, dataBytes.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);
    cdParts.push(cd);

    offset += local.length;
  }

  const cdSize = cdParts.reduce((acc, part) => acc + part.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06_05_4b_50, true);
  ev.setUint16(8, cdParts.length, true);
  ev.setUint16(10, cdParts.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const total = new Uint8Array(offset + cdSize + eocd.length);
  let pos = 0;
  for (const part of [...localParts, ...cdParts, eocd]) {
    total.set(part, pos);
    pos += part.length;
  }
  return total;
};

describe("deriveLibraryFileMetadata & planLibraryImport", () => {
  test("validates ISBN-13 and ISBN-10 checksums and rejects invalid digits", () => {
    expect(validateIsbnChecksum("978-0-306-40615-7")).toBe("9780306406157");
    expect(validateIsbnChecksum("978-0-306-40615-8")).toBeNull();
    expect(validateIsbnChecksum("0-306-40615-2")).toBe("0306406152");
    expect(validateIsbnChecksum("0-306-40615-3")).toBeNull();
  });

  test("extracts DOCX core properties, ISBN, edition, publisher, and dominant statute ELI", () => {
    const docxBytes = buildStoredZip({
      "docProps/core.xml": `<?xml version="1.0" encoding="UTF-8"?>
        <cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">
          <dc:title>Občanský zákoník: Komentář</dc:title>
          <dc:creator>Karel Dvořák; Eva Králová</dc:creator>
          <dc:language>cs</dc:language>
        </cp:coreProperties>`,
    });

    const derived = deriveLibraryFileMetadata({
      filename: "oz_komentar_svazek_IV_2024.docx",
      format: "docx",
      sha256Hex: "a".repeat(64),
      byteSize: docxBytes.byteLength,
      bytes: docxBytes,
      openingText:
        "2. vydání, 2024\nNakladatelství: Právní nakladatelství Praha\nISBN 978-0-306-40615-7\nKomentář k zákonu č. 89/2012 Sb., § 1729 odst. 1.",
    });

    expect(derived.title?.value).toBe("Občanský zákoník: Komentář");
    expect(derived.title?.source).toBe("docx_properties");
    expect(derived.authors?.value).toEqual(["Karel Dvořák", "Eva Králová"]);
    expect(derived.editionLabel?.value).toBe("2. vydání");
    expect(derived.publicationYear?.value).toBe(2024);
    expect(derived.publisher?.value).toBe("Právní nakladatelství Praha");
    expect(derived.isbn?.value).toBe("9780306406157");
    expect(derived.primaryActEli?.value).toBe("eli/cz/sb/2012/89");
    expect(derived.jurisdiction?.value).toBe("CZE");
    expect(derived.volumeLabel?.value).toBe("svazek IV");
    expect(derived.sequenceNumber).toBe(4);
  });

  test("groups multi-file chapter drops into one book, sorts naturally, and flags gaps & duplicates", async () => {
    const emptyBytes = new Uint8Array(0);
    const files = [
      deriveLibraryFileMetadata({
        filename: "03_Kapitola_3.docx",
        format: "docx",
        sha256Hex: "c".repeat(64),
        byteSize: 100,
        bytes: emptyBytes,
        openingText: "",
      }),
      deriveLibraryFileMetadata({
        filename: "01_Kapitola_1.docx",
        format: "docx",
        sha256Hex: "a".repeat(64),
        byteSize: 100,
        bytes: emptyBytes,
        openingText: "",
      }),
      deriveLibraryFileMetadata({
        filename: "01_Kapitola_1_dup.docx",
        format: "docx",
        sha256Hex: "d".repeat(64),
        byteSize: 100,
        bytes: emptyBytes,
        openingText: "",
      }),
    ];

    const plan = planLibraryImport(groupLibraryImport(files), {
      suggestedTargets: [{ kind: "new_work" }],
      workTitleBySha256: new Map([["a".repeat(64), "Existing Book"]]),
    });

    const payload: unknown = await Response.json(plan).json();
    expect(v.parse(libraryImportPlanSchema, payload)).toStrictEqual(plan);
    expect(plan.recommendedMode).toBe("one_book");
    expect(plan.groups).toHaveLength(1);
    const group = plan.groups[0]!;
    expect(group.parts.map((p) => p.sequenceNumber)).toEqual([1, 1, 3]);
    expect(
      group.warnings.some((w) => w.kind === "missing_number" && w.number === 2),
    ).toBe(true);
    expect(
      group.parts[0]?.warnings.some((w) => w.kind === "duplicate_number"),
    ).toBe(true);
    const dupFilePart = group.parts.find(
      (p) => p.filename === "01_Kapitola_1.docx",
    );
    expect(dupFilePart?.warnings.some((w) => w.kind === "duplicate_file")).toBe(
      true,
    );
  });

  test("strips section ranges and volume suffixes cleanly when deriving a group title", () => {
    const derived = deriveLibraryFileMetadata({
      filename:
        "Civil Code §§ 655–975 – Commentary on Family Law, Svazek II.docx",
      format: "docx",
      bytes: new Uint8Array(),
      sha256Hex: "0".repeat(64),
      byteSize: 0,
      openingText: "",
    });
    expect(derived.commonStem).toBe("Civil Code – Commentary on Family Law");
    expect(derived.partLabel?.value).toBe("§§ 655–975");
    expect(derived.volumeLabel?.value).toBe("Svazek II");
    expect(derived.sequenceNumber).toBe(2);
  });
});

test("prefers an identifiable EU instrument and leaves tied instruments for review", () => {
  const derive = (openingText: string) =>
    deriveLibraryFileMetadata({
      filename: "Book.docx",
      format: "docx",
      sha256Hex: "a".repeat(64),
      byteSize: 0,
      bytes: new Uint8Array(),
      openingText,
    });
  const act = "Regulation (EU) 2022/2065";
  expect(derive(act).primaryActEli?.value).toBe("eli/reg/2022/2065/oj");
  expect(derive(act).jurisdiction?.value).toBe("EU");
  const tied = `${act}; Directive 95/46/EC`;
  expect(derive(tied).primaryActEli).toBeNull();
  expect(derive(`${tied}; ${act}`).primaryActEli?.value).toBe(
    "eli/reg/2022/2065/oj",
  );
});

test("states only the year and edition the book states", () => {
  const derive = (
    filename: string,
    openingText = "",
    bytes: Uint8Array = new Uint8Array(),
  ) => {
    const file = deriveLibraryFileMetadata({
      filename,
      format: filename.endsWith(".epub") ? "epub" : "docx",
      sha256Hex: "a".repeat(64),
      byteSize: bytes.byteLength,
      bytes,
      openingText,
    });
    const [group] = planLibraryImport(groupLibraryImport([file]), {
      suggestedTargets: [{ kind: "new_work" }],
      workTitleBySha256: new Map(),
    }).groups;
    return {
      year: group?.publicationYear,
      edition: group?.editionLabel,
    };
  };
  const unknown = { year: null, edition: null };
  const created = buildStoredZip({
    "docProps/core.xml":
      '<cp:coreProperties><dcterms:created xsi:type="dcterms:W3CDTF">2031-05-06T07:08:09Z</dcterms:created></cp:coreProperties>',
  });
  expect(derive("Book.docx", "", created)).toEqual(unknown);
  expect(derive("Book.docx", "Komentář k zákonu č. 12/2034 Sb.")).toEqual(
    unknown,
  );
  // An act's number and year in a file name, however the two are joined.
  for (const joint of ["-", "_", " - ", " "]) {
    for (const gap of [" ", "-", "_"]) {
      expect(derive(`12${joint}2034${gap}komentář.docx`)).toEqual(unknown);
      expect(derive(`komentář${gap}12${joint}2034.docx`)).toEqual(unknown);
      expect(
        derive(`Louky${gap}2031${gap}zákon${gap}12${joint}2034.docx`),
      ).toEqual({ year: 2031, edition: null });
    }
  }
  expect(derive("Book.docx", "Since 2003 the law has changed.")).toEqual(
    unknown,
  );
  expect(derive("Book.docx", "1987\n1993")).toEqual(unknown);
  expect(derive("Book.docx", "3rd edition, Exampletown 2029")).toEqual({
    year: 2029,
    edition: "3rd edition",
  });
  const history = "1st edition 2018\n2nd edition 2025";
  expect(derive("Book.docx", history)).toEqual(unknown);
  expect(derive("Book 2031.docx", history)).toEqual(unknown);
  expect(derive("Book, 2nd edition.docx", history)).toEqual({
    year: 2025,
    edition: "2nd edition",
  });
  expect(
    derive("Book, 2nd edition.docx", "1st edition 2018\n2nd edition"),
  ).toEqual({ year: null, edition: "2nd edition" });
  expect(
    derive("Book, 2nd edition.docx", "1st edition 2018, 2nd edition 2025"),
  ).toEqual({ year: null, edition: "2nd edition" });
  expect(derive("Book.docx", "\u00A9 Example Author, 2019, 2027")).toEqual({
    year: 2027,
    edition: null,
  });
  expect(derive("Book.docx", "Exampletown\n2026")).toEqual({
    year: 2026,
    edition: null,
  });

  const epub = (date: string) =>
    buildStoredZip({
      "META-INF/container.xml":
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      "book.opf": `<package><metadata>${date}</metadata></package>`,
    });
  expect(
    derive(
      "Book.epub",
      "",
      epub('<dc:date opf:event="modification">2030-01-01</dc:date>'),
    ),
  ).toEqual(unknown);
  expect(
    derive("Book.epub", "", epub("<dc:date>2028-01-01</dc:date>")),
  ).toEqual({
    year: 2028,
    edition: null,
  });
});

describe("the day of the law of a new edition", () => {
  const files = [
    { lawAsOf: { type: "not_stated" as const } },
    { lawAsOf: { type: "day" as const, day: "2091-01-01" } },
    { lawAsOf: { type: "day" as const, day: "2092-01-01" } },
  ];

  test("is the one asked for, and none where the person leaves it open", () => {
    expect(cutoffOfNewEdition("2090-01-01", files)).toBe("2090-01-01");
    expect(cutoffOfNewEdition(null, files)).toBeNull();
  });

  test("is otherwise the first its files state", () => {
    expect(cutoffOfNewEdition(undefined, files)).toBe("2091-01-01");
    expect(cutoffOfNewEdition(undefined, files.slice(0, 1))).toBeNull();
  });
});

test("the authors a file states are proposed as they would be stored", () => {
  const { authors } = deriveLibraryFileMetadata({
    filename: "Book.pdf",
    format: "pdf",
    sha256Hex: "a".repeat(64),
    byteSize: 0,
    bytes: new Uint8Array(),
    openingText: "",
    pdfInfo: { author: "Jana \u202EVymyšlená\u202C; \u2066\u2069" },
  });
  expect(authors?.value).toEqual(["Jana Vymyšlená"]);
});

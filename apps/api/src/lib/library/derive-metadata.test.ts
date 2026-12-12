import { describe, expect, test } from "bun:test";
import { strToU8, zipSync } from "fflate";

import {
  deriveLibraryFileMetadata,
  planLibraryImport,
  validateIsbnChecksum,
} from "@/api/lib/library/derive-metadata";

describe("deriveLibraryFileMetadata & planLibraryImport", () => {
  test("validates ISBN-13 and ISBN-10 checksums and rejects invalid digits", () => {
    expect(validateIsbnChecksum("978-0-306-40615-7")).toBe("9780306406157");
    expect(validateIsbnChecksum("978-0-306-40615-8")).toBeNull();
    expect(validateIsbnChecksum("0-306-40615-2")).toBe("0306406152");
    expect(validateIsbnChecksum("0-306-40615-3")).toBeNull();
  });

  test("extracts DOCX core properties, ISBN, edition, publisher, and dominant statute ELI", () => {
    const docxBytes = zipSync({
      "docProps/core.xml": strToU8(
        `<?xml version="1.0" encoding="UTF-8"?>
        <cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">
          <dc:title>Občanský zákoník: Komentář</dc:title>
          <dc:creator>Jan Novák; Petr Svoboda</dc:creator>
          <dc:language>cs</dc:language>
        </cp:coreProperties>`,
      ),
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
    expect(derived.authors?.value).toEqual(["Jan Novák", "Petr Svoboda"]);
    expect(derived.editionLabel?.value).toBe("2. vydání");
    expect(derived.publicationYear?.value).toBe(2024);
    expect(derived.publisher?.value).toBe("Právní nakladatelství Praha");
    expect(derived.isbn?.value).toBe("9780306406157");
    expect(derived.primaryActEli?.value).toBe("eli/cz/sb/2012/89");
    expect(derived.jurisdiction?.value).toBe("CZE");
    expect(derived.volumeLabel?.value).toBe("svazek IV");
    expect(derived.sequenceNumber).toBe(4);
  });

  test("groups multi-file chapter drops into one book, sorts naturally, and flags gaps & duplicates", () => {
    const emptyBytes = new Uint8Array(0);
    const files = [
      deriveLibraryFileMetadata({
        filename: "03_Kapitola_3.docx",
        format: "docx",
        sha256Hex: "c".repeat(64),
        byteSize: 100,
        bytes: emptyBytes,
      }),
      deriveLibraryFileMetadata({
        filename: "01_Kapitola_1.docx",
        format: "docx",
        sha256Hex: "a".repeat(64),
        byteSize: 100,
        bytes: emptyBytes,
      }),
      deriveLibraryFileMetadata({
        filename: "01_Kapitola_1_dup.docx",
        format: "docx",
        sha256Hex: "d".repeat(64),
        byteSize: 100,
        bytes: emptyBytes,
      }),
    ];

    const plan = planLibraryImport({
      files,
      existingWorks: [
        {
          workId: "w-1",
          title: "Existing Book",
          authors: [],
          primaryActEli: null,
          editions: [
            {
              editionId: "e-1",
              editionLabel: "1st edition",
              isbn: null,
              sourceSha256Hex: "a".repeat(64),
            },
          ],
        },
      ],
    });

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
});

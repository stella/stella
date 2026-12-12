import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";
import {
  createDocx,
  createEmptyDocument,
  createStellaStyleDocumentPreset,
} from "@stll/folio-core/server";

import {
  extractStyleSetFile,
  normalizeStyleSetName,
  styleSetExportFileName,
  validateStyleSource,
} from "@/api/lib/style-sets";

describe("style set source extraction", () => {
  test("normalizes names and rejects whitespace-only input", () => {
    const normalized = normalizeStyleSetName("  Firm Style  ");
    expect(Result.isOk(normalized)).toBe(true);
    if (Result.isOk(normalized)) {
      expect(normalized.value).toBe("Firm Style");
    }
    expect(Result.isError(normalizeStyleSetName("   "))).toBe(true);
  });

  test("rejects a source that is not a DOCX", () => {
    const source = new File(["not a document"], "styles.pdf", {
      type: "application/pdf",
    });

    expect(Result.isError(validateStyleSource(source))).toBe(true);
  });

  test("preserves the DOCX extension for long export names", () => {
    const fileName = styleSetExportFileName("a".repeat(256));

    expect(fileName).toHaveLength(255);
    expect(fileName.endsWith(".docx")).toBe(true);
  });

  test("refuses a source the security scan rejects before parsing it", async () => {
    // Declared as DOCX but not a ZIP package: the scan rejects it, so the
    // style extractor never sees the bytes.
    const source = new File(["not a zip package"], "firm-styles.docx", {
      type: DOCX_MIME_TYPE,
    });

    const result = await extractStyleSetFile(source, "Firm Style");
    expect(Result.isError(result) ? result.error.status : null).toBe(422);
    expect(Result.isError(result) ? result.error.issues : null).toEqual([
      expect.objectContaining({ code: "corrupt-zip" }),
    ]);
  });

  test("stores formatting without source document content", async () => {
    const sourceText = "PRIVATE SOURCE AGREEMENT";
    const sourceBytes = await createDocx(
      createEmptyDocument({
        initialText: sourceText,
        preset: createStellaStyleDocumentPreset(),
      }),
    );
    const source = new File([sourceBytes], "firm-styles.docx", {
      type: DOCX_MIME_TYPE,
    });

    const result = await extractStyleSetFile(source, "Firm Style");
    expect(Result.isOk(result)).toBe(true);
    if (Result.isError(result)) {
      return;
    }

    const zip = await ZipArchive.read(result.value.bytes);
    const documentXml = await zip.entry("word/document.xml")?.text();
    const stylesXml = await zip.entry("word/styles.xml")?.text();
    expect(documentXml).not.toContain(sourceText);
    expect(stylesXml).toContain('w:styleId="BodyText"');
  });
});

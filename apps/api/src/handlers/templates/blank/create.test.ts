import { describe, expect, test } from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";
import {
  createDocx,
  createEmptyDocument,
  createStellaStyleDocumentPreset,
} from "@stll/folio-core/server";

import { createTemplateBuffer } from "@/api/lib/docx-authoring/create-template-buffer";
import { deriveManifest } from "@/api/lib/docx/derived-manifest";
import { discoverTemplate } from "@/api/lib/docx/discover-template";
import {
  testDocxFile,
  testScannedFile,
} from "@/api/tests/helpers/scanned-file";

// The blank-create handler's only logic on top of the shared
// `createStoredTemplate` recipe is generating the source buffer from a
// Folio-native empty document. These tests pin that contract: the buffer is a
// valid DOCX the discovery pipeline accepts as a zero-field template.
// `createStoredTemplate` (DB + S3) is exercised by the REST
// create path; here we only guard the blank buffer it consumes.
describe("blank template buffer", () => {
  test("the default is a non-empty, openable stella style DOCX", async () => {
    const buffer = await createTemplateBuffer({ type: "stella" });

    expect(buffer.byteLength).toBeGreaterThan(0);

    const zip = await ZipArchive.read(buffer);
    expect(zip.entry("word/document.xml")).toBeDefined();
    expect(zip.entry("[Content_Types].xml")).toBeDefined();
    const styles = await zip.entry("word/styles.xml")?.text();
    expect(styles).toContain('w:styleId="BodyText"');
    expect(styles).toContain('w:styleId="ClauseHeading1"');
    expect(styles).toContain('w:ascii="Arial"');
  });

  test("discovers zero fields, so the manifest it declares is empty", async () => {
    const buffer = await createTemplateBuffer({ type: "stella" });

    const discovered = await discoverTemplate(testDocxFile(buffer));

    expect(discovered.fields).toHaveLength(0);
    expect(discovered.placeholders).toHaveLength(0);
    expect(deriveManifest(discovered).fields).toEqual([]);
  });

  test("keeps extracted styles but never source document content", async () => {
    const sourceText = "CONFIDENTIAL SOURCE CONTENT";
    const source = Buffer.from(
      new Uint8Array(
        await createDocx(
          createEmptyDocument({
            initialText: sourceText,
            preset: createStellaStyleDocumentPreset(),
          }),
        ),
      ),
    );

    const buffer = await createTemplateBuffer({
      type: "style-source",
      file: testScannedFile({
        bytes: new Uint8Array(source).buffer,
        mimeType: DOCX_MIME_TYPE,
      }),
      name: "Imported styles",
    });
    const zip = await ZipArchive.read(buffer);
    const documentXml = await zip.entry("word/document.xml")?.text();
    const stylesXml = await zip.entry("word/styles.xml")?.text();

    expect(documentXml).not.toContain(sourceText);
    expect(stylesXml).toContain('w:styleId="BodyText"');
    expect(stylesXml).toContain('w:styleId="ClauseParagraph1"');
    expect(stylesXml).toContain('w:styleId="ClauseParagraph2"');
  });
});

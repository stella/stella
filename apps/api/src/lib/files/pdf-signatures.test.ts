import { describe, expect, test } from "bun:test";

import { pdfObjects } from "@stll/pdf-engine/test-fixture";

import {
  blankPagePdf,
  openPdfEditor,
  openSigningEditor,
  readDarklineProperties,
} from "@/api/lib/files/darkline-page-editor";
import {
  createEncryptedPdf,
  readSignatureIntegrity,
  signedPdfFixture,
} from "@/api/tests/helpers/signed-pdf";

const latin1 = (bytes: Uint8Array) => Buffer.from(bytes).toString("latin1");

describe("signed PDF detection", () => {
  test.each([
    ["scan", undefined],
    ["certify-1", 1],
    ["certify-2", 2],
    ["certify-3", 3],
    ["double", undefined],
    ["drop-sig-flags", undefined],
    ["inherit-signature-value", undefined],
    ["remove-signature-field", undefined],
  ] as const)("detects %s", async (fixture, permission) => {
    const source = await signedPdfFixture(fixture);
    const integrity = await readSignatureIntegrity(source);
    expect(integrity).toHaveLength(fixture === "double" ? 2 : 1);
    expect(integrity.every(({ digestMatches }) => digestMatches)).toBe(true);
    using pdf = await openSigningEditor(source);
    expect(pdf.certification()).toBe(permission);
    const result = await openPdfEditor(source);
    expect(result.isErr() && result.error).toBe("signed");
  });

  test("detects a signature whose names are spelled with #xx escapes", async () => {
    const hidden = latin1(await signedPdfFixture("remove-signature-field"));
    // Keep xref offsets stable by consuming adjacent whitespace.
    const source = Buffer.from(
      hidden.replace(/\/ByteRange( \[0 \d+) {2}/u, "/Byte#52ange$1"),
      "latin1",
    );
    expect(latin1(source)).not.toContain("/ByteRange");
    expect(latin1(source)).toContain("/Byte#52ange");
    const result = await openPdfEditor(source);
    expect(result.isErr() && result.error).toBe("signed");
  });

  test("leaves an unsigned PDF unflagged", async () => {
    using pdf = (await openPdfEditor(await blankPagePdf(300, 400))).unwrap();
    expect(pdf.protected).toBe(false);
  });

  test("treats a SignaturesExist flag as signed even without a signature", async () => {
    const source = pdfObjects([
      "<< /Type /Catalog /Pages 2 0 R /AcroForm << /SigFlags 1 /Fields [] >> >>",
      "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] >>",
    ]);
    expect(latin1(source)).not.toContain("/ByteRange");
    const result = await openPdfEditor(source);
    expect(result.isErr() && result.error).toBe("signed");
  });
});

describe("PDF rewrites", () => {
  test("fully rewrites an unsigned PDF so replaced values leave the file", async () => {
    const source = pdfObjects(
      [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] >>",
        "<< /Author (Jana Autorka) >>",
      ],
      "/Info 4 0 R",
    );
    using original = await readDarklineProperties(source);
    expect(original.author).toBe("Jana Autorka");
    using editor = (await openPdfEditor(source)).unwrap();
    const bytes = editor.scrub("2026-09-30T08:00:00Z");
    expect(latin1(bytes)).not.toContain("Jana Autorka");
    using reloaded = await readDarklineProperties(bytes);
    expect(reloaded.author).toBeFalsy();
  });

  test("refuses to rewrite an encrypted PDF", async () => {
    const result = await openPdfEditor(await createEncryptedPdf());
    expect(result.isErr() && result.error).toBe("encrypted");
  });

  test("a repaired cross-reference cannot be appended to", async () => {
    const signed = await signedPdfFixture("scan");
    using intact = await openSigningEditor(signed);
    expect(intact.canAppend()).toBe(true);
    const damaged = Buffer.from(
      latin1(signed).replace(
        /startxref\s+\d+(?=\s+%%EOF\s*$)/u,
        "startxref\n999999",
      ),
      "latin1",
    );
    expect(damaged).not.toEqual(signed);
    using repaired = await openSigningEditor(damaged);
    expect(repaired.canAppend()).toBe(false);
  });
});

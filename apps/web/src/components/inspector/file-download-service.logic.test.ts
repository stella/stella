import { describe, expect, test } from "bun:test";

import { DOCUMENT_PROPERTIES_MAX_BYTES } from "@stll/api-contract";
import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import {
  canDownloadScrubbed,
  getDownloadRenditions,
  getDownloadVariant,
  getPdfDownloadFileName,
  getPrimaryDownloadVariant,
} from "@/components/inspector/file-download-service.logic";

const NOTHING_AVAILABLE = {
  canScrub: false,
  currentVersionReference: null,
  encrypted: false,
  hasPdfConversion: false,
  mimeType: DOCX_MIME_TYPE,
};
const METADATA_OPTIONS = ["keep", "strip"] as const;
const REFERENCE_OPTIONS = ["omit", "include"] as const;

describe("download renditions", () => {
  test("maps independent options to every downloadable copy", () => {
    expect(
      METADATA_OPTIONS.flatMap((metadata) =>
        REFERENCE_OPTIONS.map((reference) =>
          getDownloadVariant({ metadata, primary: "original", reference }),
        ),
      ),
    ).toEqual(["original", "reference", "scrubbed", "reference-scrubbed"]);
  });

  test("hands over the plain Download when no option is chosen", () => {
    expect(
      getDownloadVariant({
        metadata: "keep",
        primary: "marked",
        reference: "omit",
      }),
    ).toBe("marked");
  });

  test("downloads a readable PDF with its marks and offers the upload beside it", () => {
    const renditions = getDownloadRenditions({
      ...NOTHING_AVAILABLE,
      mimeType: PDF_MIME_TYPE,
    });
    expect(renditions).toEqual(["original", "withComments"]);
    expect(getPrimaryDownloadVariant(renditions)).toBe("marked");
  });

  test("downloads the upload itself where the server cannot add marks", () => {
    for (const file of [
      { encrypted: true, mimeType: PDF_MIME_TYPE },
      { encrypted: undefined, mimeType: PDF_MIME_TYPE },
      { encrypted: false, mimeType: DOCX_MIME_TYPE },
    ]) {
      const renditions = getDownloadRenditions({
        ...NOTHING_AVAILABLE,
        ...file,
      });
      expect(renditions).not.toContain("original");
      expect(renditions).not.toContain("withComments");
      expect(getPrimaryDownloadVariant(renditions)).toBe("original");
    }
  });

  test("offers the reference copy of a readable DOCX whose version is referenced", () => {
    expect(
      getDownloadRenditions({
        ...NOTHING_AVAILABLE,
        currentVersionReference: "2026/001/015.v3",
      }),
    ).toEqual(["reference"]);
  });

  // The matter's own reference is not the signal: a version created before
  // the matter got one is stamped null, and the server refuses to build a
  // reference copy of it.
  test("offers no reference copy when the version carries none or none is resolved yet", () => {
    for (const currentVersionReference of [null, undefined, ""]) {
      expect(
        getDownloadRenditions({
          ...NOTHING_AVAILABLE,
          currentVersionReference,
        }),
      ).toEqual([]);
    }
  });

  test("offers no reference copy for formats that cannot carry one", () => {
    for (const mimeType of [PDF_MIME_TYPE, "text/plain", undefined]) {
      expect(
        getDownloadRenditions({
          ...NOTHING_AVAILABLE,
          currentVersionReference: "2026/001/015.v3",
          mimeType,
        }),
      ).not.toContain("reference");
    }
  });

  test("offers no reference copy when the bytes are encrypted or unresolved", () => {
    for (const encrypted of [true, undefined]) {
      expect(
        getDownloadRenditions({
          ...NOTHING_AVAILABLE,
          currentVersionReference: "2026/001/015.v3",
          encrypted,
        }),
      ).toEqual([]);
    }
  });

  test("lists every available rendition in one fixed order", () => {
    expect(
      getDownloadRenditions({
        canScrub: true,
        currentVersionReference: "2026/001/015.v3",
        encrypted: false,
        hasPdfConversion: true,
        mimeType: DOCX_MIME_TYPE,
      }),
    ).toEqual(["reference", "pdf", "scrubbed"]);
  });

  test("offers the renditions a non-referenceable file still has", () => {
    expect(
      getDownloadRenditions({
        ...NOTHING_AVAILABLE,
        canScrub: true,
        hasPdfConversion: true,
        mimeType: "image/png",
      }),
    ).toEqual(["pdf", "scrubbed"]);
  });
});

describe("scrubbed download eligibility", () => {
  test("rejects files the server cannot scrub", () => {
    expect(
      canDownloadScrubbed({
        encrypted: false,
        mimeType: "application/pdf",
        sizeBytes: DOCUMENT_PROPERTIES_MAX_BYTES,
      }),
    ).toBe(true);
    expect(
      canDownloadScrubbed({
        encrypted: true,
        mimeType: "application/pdf",
        sizeBytes: 1,
      }),
    ).toBe(false);
    expect(
      canDownloadScrubbed({
        encrypted: false,
        mimeType: "application/pdf",
        sizeBytes: DOCUMENT_PROPERTIES_MAX_BYTES + 1,
      }),
    ).toBe(false);
    expect(
      canDownloadScrubbed({
        encrypted: false,
        mimeType: "text/plain",
        sizeBytes: 1,
      }),
    ).toBe(false);
  });
});

describe("save-as-PDF download filenames", () => {
  test("uses the source document base name with a PDF extension", () => {
    expect(getPdfDownloadFileName("Contract.docx")).toBe("Contract.pdf");
    expect(getPdfDownloadFileName("Contract.v2.DOCX")).toBe("Contract.v2.pdf");
  });

  test("appends the PDF extension when the source has no extension", () => {
    expect(getPdfDownloadFileName("Contract")).toBe("Contract.pdf");
  });

  test("does not treat a leading dot as a removable extension", () => {
    expect(getPdfDownloadFileName(".contract")).toBe(".contract.pdf");
  });
});

import { describe, expect, test } from "bun:test";

import {
  PdfFixture,
  pdfObjects,
  pdfStream,
} from "@stll/pdf-engine/test-fixture";

import {
  DARKLINE_ENCRYPTED,
  openDarklineDocument,
} from "@/api/lib/files/darkline-document";
import { createEncryptedPdf } from "@/api/tests/helpers/signed-pdf";

describe("Darkline worker documents", () => {
  test("distinguishes malformed bytes and a missing password", async () => {
    const invalid = await openDarklineDocument(new Uint8Array());
    expect(invalid.isErr() && invalid.error.code).toBe("unreadable");
    const locked = await openDarklineDocument(
      await createEncryptedPdf("fixture-user"),
    );
    expect(locked.isErr() && locked.error.code).toBe(DARKLINE_ENCRYPTED);
  });

  test("an owner password alone still marks the file as encrypted", async () => {
    const document = (
      await openDarklineDocument(await createEncryptedPdf())
    ).unwrap();
    try {
      expect(document.encrypted).toBe(true);
    } finally {
      document.close();
    }
  });

  test("draws legacy Helvetica names without rewriting extracted text", async () => {
    // A single /Differences run of old Adobe names, including /Odblacute.
    const bytes = await Bun.file(
      new URL("__fixtures__/standard-font-aliases.pdf", import.meta.url),
    ).bytes();
    const document = (await openDarklineDocument(bytes)).unwrap();
    try {
      expect(document.text(0).unwrap()).toContain("Őő");
      const page = document
        .renderPage({ index: 0, width: 612, height: 792 })
        .unwrap();
      // Check ink beyond the opening symbols as well as near the end.
      const columns = new Set<number>();
      for (let offset = 0; offset < page.rgba.length; offset += 4) {
        if (page.rgba[offset] !== 255) {
          columns.add((offset / 4) % page.width);
        }
      }
      expect(columns.size).toBeGreaterThan(200);
      expect(Math.max(...columns)).toBeGreaterThan(300);
    } finally {
      document.close();
    }
  });

  test("supplementary glyphs leave the original Helvetica outlines intact", async () => {
    const render = async (differences: string) => {
      const bytes = pdfObjects([
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 180 60] /Resources << /Font << /F 4 0 R >> >> /Contents 5 0 R >>",
        `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding << /BaseEncoding /WinAnsiEncoding /Differences [${differences}] >> >>`,
        pdfStream("BT /F 24 Tf 10 20 Td (Helvetica) Tj ET"),
      ]);
      const document = (await openDarklineDocument(bytes)).unwrap();
      try {
        return document
          .renderPage({ index: 0, width: 180, height: 60 })
          .unwrap().rgba;
      } finally {
        document.close();
      }
    };
    const original = await render("");
    expect(original.some((byte) => byte !== 255)).toBe(true);
    expect(await render("190 /Odblacute")).toEqual(original);
  });

  test("preserves empty pages and returns independent RGBA pixels", async () => {
    const pdf = new PdfFixture();
    pdf.addPage({ size: "a4" });
    pdf.addPage({ size: "a4" }).drawText("Second page", {
      x: 40,
      y: 700,
      size: 20,
    });
    const document = (await openDarklineDocument(pdf.bytes())).unwrap();
    try {
      expect(document.pageCount).toBe(2);
      expect(document.pageHasText(0).unwrap()).toBe(false);
      expect(document.text(1).unwrap()).toBe("Second page");
      expect(document.pageSize(2).isErr()).toBe(true);
      const size = { width: 298, height: 421 };
      const blank = document.renderPage({ ...size, index: 0 }).unwrap();
      const text = document.renderPage({ ...size, index: 1 }).unwrap();
      expect(text.rgba.length).toBe(size.width * size.height * 4);
      expect(text.rgba.some((byte) => byte !== 255)).toBe(true);
      expect(blank.rgba.every((byte) => byte === 255)).toBe(true);
    } finally {
      document.close();
    }
  });
});

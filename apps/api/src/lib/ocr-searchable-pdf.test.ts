import { describe, expect, test } from "bun:test";

import { PdfFixture } from "@stll/pdf-engine/test-fixture";

import type { DocumentOcrPayload } from "@/api/lib/document-processing-contract";
import { openDarklineDocument } from "@/api/lib/files/darkline-document";
import { createOcrSearchablePdf } from "@/api/lib/ocr-searchable-pdf";
import { inspectPdfPages } from "@/api/tests/helpers/pdf-pages";
import {
  createEncryptedPdf,
  readSignatureIntegrity,
  signedPdfFixture,
} from "@/api/tests/helpers/signed-pdf";

const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer => bytes.slice().buffer;

describe("searchable PDF derivatives", () => {
  test("preserves the page and adds selectable Czech and Polish text", async () => {
    const source = new PdfFixture();
    const page = source.addPage({ width: 600, height: 800 });
    page.drawRectangle({
      x: 40,
      y: 680,
      width: 300,
      height: 40,
      gray: 0.9,
    });
    const sourceBytes = source.bytes();
    const sourceSnapshot = sourceBytes.slice();
    const payload: DocumentOcrPayload = {
      version: 1,
      pages: [
        {
          width: 1200,
          height: 1600,
          lines: [
            {
              box: [80, 160, 680, 240],
              confidence: 0.99,
              text: "Příliš žluťoučký kůň",
            },
            {
              box: [80, 260, 760, 340],
              confidence: 0.98,
              text: "Zażółć gęślą jaźń",
            },
          ],
        },
      ],
    };

    const result = await createOcrSearchablePdf(
      toArrayBuffer(sourceBytes),
      payload,
    );

    expect(result.isOk()).toBe(true);
    if (result.isErr()) {
      return;
    }
    expect(sourceBytes).toEqual(sourceSnapshot);
    const render = async (bytes: Uint8Array) => {
      const pdf = (await openDarklineDocument(bytes)).unwrap();
      try {
        return pdf.renderPage({ index: 0, width: 300, height: 400 }).unwrap()
          .rgba;
      } finally {
        pdf.close();
      }
    };
    expect(await render(result.value)).toEqual(await render(sourceBytes));
    const derivative = await inspectPdfPages(result.value);
    const derivativePage = derivative.at(0);
    expect(derivativePage?.width).toBe(600);
    expect(derivativePage?.height).toBe(800);
    expect(derivativePage?.text).toContain("Příliš žluťoučký kůň");
    expect(derivativePage?.text).toContain("Zażółć gęślą jaźń");
  });

  test("adds OCR only to the scanned page of a mixed document", async () => {
    const source = new PdfFixture();
    const page = source.addPage({ width: 600, height: 800 });
    page.drawText("Native text", { x: 40, y: 700, size: 18 });
    source.addPage({ width: 600, height: 800 }).setRotation(90);
    const payload: DocumentOcrPayload = {
      version: 1,
      pages: [
        {
          width: 1200,
          height: 1600,
          lines: [
            {
              box: [80, 160, 680, 240],
              confidence: 0.99,
              text: "Duplicate OCR text",
            },
          ],
        },
        {
          width: 1600,
          height: 1200,
          lines: [
            {
              box: [80, 160, 680, 240],
              confidence: 0.99,
              text: "Rotated scan",
            },
          ],
        },
      ],
    };

    const result = await createOcrSearchablePdf(
      toArrayBuffer(source.bytes()),
      payload,
    );

    expect(result.isOk()).toBe(true);
    if (result.isErr()) {
      return;
    }
    const derivative = await inspectPdfPages(result.value);
    const extracted = derivative.at(0)?.text ?? "";
    expect(extracted).toContain("Native text");
    expect(extracted).not.toContain("Duplicate OCR text");
    const pdf = (await openDarklineDocument(result.value)).unwrap();
    try {
      const lines = pdf.lines(1).unwrap();
      expect(lines.map(({ text }) => text).join(" ")).toContain("Rotated scan");
      expect(lines[0]?.x).toBeCloseTo(40, 0);
    } finally {
      pdf.close();
    }
  });

  test("keeps OCR lines across scripts without an installed font", async () => {
    const source = new PdfFixture();
    source.addPage({ width: 600, height: 800 });
    const payload: DocumentOcrPayload = {
      version: 1,
      pages: [
        {
          width: 1200,
          height: 1600,
          lines: [
            {
              box: [80, 160, 680, 240],
              confidence: 0.99,
              text: "Searchable Latin text",
            },
            {
              box: [80, 260, 760, 340],
              confidence: 0.98,
              text: "法律",
            },
          ],
        },
      ],
    };

    const result = await createOcrSearchablePdf(
      toArrayBuffer(source.bytes()),
      payload,
    );

    expect(result.isOk()).toBe(true);
    if (result.isErr()) {
      return;
    }
    const derivative = await inspectPdfPages(result.value);
    const extracted = derivative.at(0)?.text ?? "";
    expect(extracted).toContain("Searchable Latin text");
    expect(extracted).toContain("法律");
  });

  const scanPayload: DocumentOcrPayload = {
    version: 1,
    pages: [
      {
        width: 1200,
        height: 1600,
        lines: [
          {
            box: [80, 160, 680, 240],
            confidence: 0.99,
            text: "Kupní smlouva podepsaná",
          },
        ],
      },
    ],
  };

  test.each([
    { name: "an approval-signed scan", fixture: "scan" },
    { name: "a certified scan", fixture: "certify-2" },
    {
      name: "a scan whose later revision hides its signature",
      fixture: "remove-signature-field",
    },
  ] as const)("stores $name unchanged", async ({ fixture }) => {
    const source = await signedPdfFixture(fixture);
    const integrity = await readSignatureIntegrity(source);
    expect(integrity.length).toBeGreaterThan(0);
    expect(integrity.every(({ digestMatches }) => digestMatches)).toBe(true);

    const result = await createOcrSearchablePdf(
      toArrayBuffer(source),
      scanPayload,
    );

    expect(result.isOk()).toBe(true);
    if (result.isErr()) {
      return;
    }
    expect(result.value).toEqual(source);
  });

  test.each([
    { name: "an owner password", userPassword: undefined },
    { name: "a user password", userPassword: "fixture-user" },
  ])(
    "stores a scan encrypted with $name unchanged",
    async ({ userPassword }) => {
      const source = await createEncryptedPdf(userPassword);

      const result = await createOcrSearchablePdf(
        toArrayBuffer(source),
        scanPayload,
      );

      expect(result.isOk()).toBe(true);
      if (result.isErr()) {
        return;
      }
      expect(result.value).toEqual(source);
    },
  );

  test("adds the text layer to an unsigned scan of the same shape", async () => {
    const created = new PdfFixture();
    created.addPage({ width: 600, height: 800 });
    const source = created.bytes();

    const result = await createOcrSearchablePdf(
      toArrayBuffer(source),
      scanPayload,
    );

    expect(result.isOk()).toBe(true);
    if (result.isErr()) {
      return;
    }
    expect(result.value).not.toEqual(source);
    const derivative = await inspectPdfPages(result.value);
    expect(derivative.at(0)?.text).toContain("Kupní smlouva podepsaná");
  });
});

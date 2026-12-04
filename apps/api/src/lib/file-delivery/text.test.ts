import { PDF } from "@libpdf/core";
import {
  describe,
  expect,
  onTestFinished,
  setDefaultTimeout,
  test,
} from "bun:test";
import * as v from "valibot";

import { resetWorkAdmissionForTesting } from "@/api/lib/load/work-admission";
import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@/api/mime-types";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";

import {
  extractFileDeliveryText,
  FILE_DELIVERY_TEXT_MAX_BYTES,
  fileDeliveryTextSchema,
  fileDeliveryTextUnavailable,
} from "./text";

// timeout: these tests launch the same isolated parser processes as the API.
setDefaultTimeout(30_000);

describe("file delivery text", () => {
  test("gates opt-in, format and byte limits before reading a document", () => {
    const sizeBytes = FILE_DELIVERY_TEXT_MAX_BYTES + 1;
    expect(
      fileDeliveryTextUnavailable({ contentType: PDF_MIME_TYPE, sizeBytes }),
    ).toEqual({ status: "not_requested" });
    expect(
      fileDeliveryTextUnavailable({
        contentType: "image/png",
        includeText: true,
        sizeBytes,
      }),
    ).toEqual({ status: "unsupported_format" });
    expect(
      fileDeliveryTextUnavailable({
        contentType: PDF_MIME_TYPE,
        includeText: true,
        sizeBytes,
      }),
    ).toEqual({ status: "too_large" });
    expect(
      fileDeliveryTextUnavailable({
        contentType: "Application/PDF; charset=binary",
        includeText: true,
        sizeBytes: FILE_DELIVERY_TEXT_MAX_BYTES,
      }),
    ).toBeNull();
  });

  test("reads PDF text and reports pages without a text layer", async () => {
    const pdf = PDF.create();
    const page = pdf.addPage({ size: "letter" });
    const read = async () =>
      await extractFileDeliveryText({
        bytes: await pdf.save(),
        contentType: PDF_MIME_TYPE,
        includeText: true,
      });
    const blank = await read();
    expect(blank.status).toBe("no_text_layer");
    if (blank.status === "no_text_layer") {
      expect(blank.hint).toContain("Save the file to a matter");
    }

    page.drawText("Notice of assignment", { x: 50, y: 700, size: 14 });
    expect(await read()).toEqual({
      status: "available",
      content: "Notice of assignment",
      nextCursor: null,
    });
  });

  test("distinguishes malformed inputs from a missing text layer", async () => {
    expect(
      await extractFileDeliveryText({
        bytes: new TextEncoder().encode("Notice of assignment"),
        contentType: PDF_MIME_TYPE,
        includeText: true,
      }),
    ).toEqual({ status: "extraction_failed" });
  });

  test("reconstructs DOCX text without splitting supplementary Unicode characters", async () => {
    const first = "d".repeat(19_999);
    const supplementary = "𐐷";
    const original = `${first}${supplementary} — Příloha smlouvy`;
    const bytes = await minimalDocx(
      `<w:p><w:r><w:t>${original}</w:t></w:r></w:p>`,
    );
    const args = { bytes, contentType: DOCX_MIME_TYPE, includeText: true };
    const page = await extractFileDeliveryText(args);
    expect(v.parse(fileDeliveryTextSchema, page)).toEqual({
      status: "available",
      content: first,
      nextCursor: first.length,
    });
    const next = await extractFileDeliveryText({
      ...args,
      cursor: first.length,
    });
    expect(next).toEqual({
      status: "available",
      content: original.slice(first.length),
      nextCursor: null,
    });
    expect(
      await extractFileDeliveryText({ ...args, cursor: first.length + 1 }),
    ).toMatchObject({ status: "invalid_cursor" });
  });

  test("puts the read off while admission refuses it, and reads it once admitted", async () => {
    onTestFinished(() => resetWorkAdmissionForTesting());
    const args = {
      bytes: await minimalDocx("<w:p><w:r><w:t>Terms</w:t></w:r></w:p>"),
      contentType: DOCX_MIME_TYPE,
      includeText: true,
    };
    resetWorkAdmissionForTesting({
      readRssBytes: () => Number.MAX_SAFE_INTEGER,
    });
    const refused = await extractFileDeliveryText(args);
    expect(v.safeParse(fileDeliveryTextSchema, refused).issues).toBeUndefined();
    expect(refused.status).toBe("deferred");
    expect(refused).toHaveProperty(
      "hint",
      expect.stringContaining("read_file_delivery_text"),
    );

    resetWorkAdmissionForTesting({ readRssBytes: () => 0 });
    expect(await extractFileDeliveryText(args)).toEqual({
      status: "available",
      content: "Terms",
      nextCursor: null,
    });
  });
});

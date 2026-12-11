import { PDF, rgb } from "@libpdf/core";
import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { SubprocessError } from "@/api/lib/errors/tagged-errors";
import { generateFileThumbnail } from "@/api/lib/files/file-thumbnail";
import { PDF_WORKER_PARSE_ERROR_EXIT_CODE } from "@/api/lib/files/pdf-worker-protocol";
import { readPngPixels } from "@/api/lib/files/png-pixels";
import { PDF_MIME_TYPE } from "@/api/mime-types";

const PNG_PLACEHOLDER_PREFIX = "data:image/png;base64,";

/** A 600 x 800 pt page whose top half is black and bottom half blank. */
const topHalfBlackPdf = async () => {
  const pdf = PDF.create();
  pdf.addPage({ width: 600, height: 800 }).drawRectangle({
    x: 0,
    y: 400,
    width: 600,
    height: 400,
    color: rgb(0, 0, 0),
  });
  return await pdf.save();
};

const decodeWebp = async (webp: Uint8Array) => {
  Bun.Image.backend = "bun";
  const image = new Bun.Image(webp);
  const metadata = await image.metadata();
  const pixels =
    readPngPixels(await image.png().bytes()) ??
    panic("Bun.Image wrote a PNG png-pixels cannot read");
  /** Mean of R, G and B at a fractional position, top-left origin. */
  const lumaAt = (fx: number, fy: number) => {
    const x = Math.floor(fx * (pixels.width - 1));
    const y = Math.floor(fy * (pixels.height - 1));
    const offset = (y * pixels.width + x) * 4;
    return (
      ((pixels.rgba[offset] ?? 0) +
        (pixels.rgba[offset + 1] ?? 0) +
        (pixels.rgba[offset + 2] ?? 0)) /
      3
    );
  };
  return { metadata, lumaAt };
};

describe("generateFileThumbnail", () => {
  test("draws a PDF's first page upright, longest edge 512", async () => {
    const result = await generateFileThumbnail({
      bytes: await topHalfBlackPdf(),
      mimeType: PDF_MIME_TYPE,
    });

    const thumbnail = result.unwrap();
    expect(thumbnail).not.toBeNull();
    expect(thumbnail?.placeholder.startsWith(PNG_PLACEHOLDER_PREFIX)).toBe(
      true,
    );
    const { metadata, lumaAt } = await decodeWebp(
      thumbnail?.webp ?? new Uint8Array(),
    );
    expect(metadata).toEqual({ width: 384, height: 512, format: "webp" });
    expect(lumaAt(0.5, 0.2)).toBeLessThan(48);
    expect(lumaAt(0.5, 0.8)).toBeGreaterThan(208);
  });

  test("refuses bytes PDFium cannot open as the worker's verdict", async () => {
    const result = await generateFileThumbnail({
      bytes: new TextEncoder().encode("not a pdf"),
      mimeType: PDF_MIME_TYPE,
    });

    const error = Result.isError(result) ? result.error : null;
    expect(SubprocessError.is(error) ? error.exitCode : null).toBe(
      PDF_WORKER_PARSE_ERROR_EXIT_CODE,
    );
  });

  test("gives a type with no thumbnail none", async () => {
    const result = await generateFileThumbnail({
      bytes: new TextEncoder().encode("plain text"),
      mimeType: "text/plain",
    });

    expect(result.unwrap()).toBeNull();
  });
});

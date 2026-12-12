import { PDF, rgb } from "@libpdf/core";
import { panic, Result } from "better-result";
import { describe, expect, onTestFinished, test } from "bun:test";

import { waitFor } from "@stll/test-kit";

import { SubprocessError } from "@/api/lib/errors/tagged-errors";
import { generateFileThumbnail } from "@/api/lib/files/file-thumbnail";
import { PDF_WORKER_PARSE_ERROR_EXIT_CODE } from "@/api/lib/files/pdf-worker-protocol";
import { readPngPixels } from "@/api/lib/files/png-pixels";
import { LIMITS } from "@/api/lib/limits";
import {
  admitWork,
  readWorkPoolMetrics,
  resetWorkAdmissionForTesting,
  WorkRefusal,
} from "@/api/lib/load/work-admission";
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

  test("a PDF refused a render slot gets no thumbnail, as a WorkRefusal", async () => {
    // The refusal this test causes is counted by the process's pool; leave a
    // fresh one for the files that run after it in the same process.
    onTestFinished(() => {
      resetWorkAdmissionForTesting();
    });
    const pool = () => readWorkPoolMetrics()["pdf-render"];
    const release = Promise.withResolvers<undefined>();
    // Fill the slot and every waiting place with renders held open.
    const held = Array.from(
      {
        length:
          LIMITS.workPoolPdfRenderSlots + LIMITS.workPoolPdfRenderMaxWaiters,
      },
      async () =>
        await admitWork({
          pool: "pdf-render",
          kind: "held-render",
          run: async () => await release.promise,
        }),
    );
    // Released on every exit: the pool is the process's, shared with later tests.
    const result = await (async () => {
      try {
        await waitFor(
          () =>
            pool().queued === LIMITS.workPoolPdfRenderMaxWaiters
              ? true
              : undefined,
          { description: "the held renders to fill the pdf-render pool" },
        );
        return await generateFileThumbnail({
          bytes: await topHalfBlackPdf(),
          mimeType: PDF_MIME_TYPE,
        });
      } finally {
        release.resolve(undefined);
        await Promise.all(held);
      }
    })();

    const error = Result.isError(result) ? result.error : null;
    expect(WorkRefusal.is(error) ? error.reason : null).toBe("busy");
    expect(pool()).toMatchObject({ inFlight: 0, queued: 0 });
  });

  test("gives a type with no thumbnail none", async () => {
    const result = await generateFileThumbnail({
      bytes: new TextEncoder().encode("plain text"),
      mimeType: "text/plain",
    });

    expect(result.unwrap()).toBeNull();
  });
});

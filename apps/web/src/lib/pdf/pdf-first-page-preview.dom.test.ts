import { describe, expect, mock, test } from "bun:test";

import { renderPdfFirstPagePreview } from "@/lib/pdf/pdf-first-page-preview";
import { previewSize } from "@/lib/pdf/pdf-preview-protocol";
import type { PreviewResponse } from "@/lib/pdf/pdf-preview-protocol";

describe("renderPdfFirstPagePreview", () => {
  test.each([
    { width: 100, height: 10_000, expected: 320 },
    { width: 100, height: 200, expected: 160 },
  ])(
    "clips a $width x $height page to the card",
    ({ width, height, expected }) => {
      expect(previewSize(80, width, height)).toEqual({
        width: 80,
        height: expected,
      });
    },
  );

  test.each([
    { code: "CANCELLED" },
    { code: "PASSWORD_REQUIRED" },
    { code: "LOAD_FAILED" },
  ] as const)("releases the worker on $code", async ({ code }) => {
    const controller = new AbortController();
    const terminate = mock(() => {});
    const started = Promise.withResolvers<undefined>();
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "Worker");
    class PreviewWorker extends EventTarget {
      terminate = terminate;
      postMessage() {
        started.resolve(undefined);
        if (code !== "CANCELLED") {
          const data: PreviewResponse = { status: "error", code };
          this.dispatchEvent(new MessageEvent("message", { data }));
        }
      }
    }
    Object.defineProperty(globalThis, "Worker", {
      configurable: true,
      value: PreviewWorker,
    });
    try {
      const preview = renderPdfFirstPagePreview({
        file: new Blob(["%PDF-1.7"], { type: "application/pdf" }),
        widthPx: 80,
        signal: controller.signal,
      });
      await started.promise;
      if (code === "CANCELLED") {
        controller.abort();
      }
      const result = await preview;
      expect(result.isErr() && result.error.code).toBe(code);
      expect(terminate).toHaveBeenCalledTimes(1);
    } finally {
      if (descriptor) {
        Object.defineProperty(globalThis, "Worker", descriptor);
      } else {
        Reflect.deleteProperty(globalThis, "Worker");
      }
    }
  });
});

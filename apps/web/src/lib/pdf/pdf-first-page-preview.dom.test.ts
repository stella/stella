import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic, Result, TaggedError } from "better-result";
import { afterAll, describe, expect, mock, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/" });

/** What the fake PDF.js hands `getDocument`'s caller for the next load. */
type FakeLoad = { promise: Promise<unknown>; destroy: () => Promise<void> };

let nextLoad: () => FakeLoad = () => panic("No fake load was set");

// Never thrown here: the preview only tests a failure against them.
class FakeRenderingCancelledException extends TaggedError(
  "FakeRenderingCancelledException",
)<{ message: string }> {}
class FakeAbortException extends TaggedError("FakeAbortException")<{
  message: string;
}> {}

await mock.module("pdfjs-dist", () => ({
  AbortException: FakeAbortException,
  GlobalWorkerOptions: { workerSrc: "" },
  PasswordResponses: { NEED_PASSWORD: 1, INCORRECT_PASSWORD: 2 },
  RenderingCancelledException: FakeRenderingCancelledException,
  getDocument: () => nextLoad(),
}));

const { renderPdfFirstPagePreview } =
  await import("@/lib/pdf/pdf-first-page-preview");

afterAll(async () => {
  mock.restore();
  await unregisterDomEnvironment();
});

const PDF_FILE = new Blob(["%PDF-1.7"], { type: "application/pdf" });

describe("renderPdfFirstPagePreview", () => {
  test("an abort while the document never finishes loading settles as cancelled and destroys it", async () => {
    const destroy = mock(async () => {});
    const loadStarted = Promise.withResolvers<undefined>();
    nextLoad = () => {
      loadStarted.resolve(undefined);
      // As PDF.js 6.5 leaves it when destroyed after the worker handshake.
      return { promise: new Promise(() => {}), destroy };
    };
    const controller = new AbortController();

    const preview = renderPdfFirstPagePreview({
      file: PDF_FILE,
      widthPx: 80,
      signal: controller.signal,
    });
    await loadStarted.promise;
    controller.abort();
    const result = await preview;

    expect(Result.isError(result) ? result.error.code : null).toBe("CANCELLED");
    expect(destroy).toHaveBeenCalledTimes(1);
  });
});

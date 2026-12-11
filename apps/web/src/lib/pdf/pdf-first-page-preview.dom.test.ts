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

/** A loaded document whose first page is `width` by `height` at scale 1. */
const loadedPage = ({
  drawn,
  height,
  width,
}: {
  drawn: { width: number; height: number }[];
  height: number;
  width: number;
}): FakeLoad => ({
  destroy: async () => {},
  promise: Promise.resolve({
    getPage: async () => ({
      getViewport: ({ scale }: { scale: number }) => ({
        width: width * scale,
        height: height * scale,
      }),
      render: ({ canvas }: { canvas: HTMLCanvasElement }) => {
        drawn.push({ width: canvas.width, height: canvas.height });
        return { promise: Promise.resolve(), cancel: () => {} };
      },
    }),
  }),
});

describe("renderPdfFirstPagePreview", () => {
  test.each([
    // A very tall page keeps the card's width; only its top is drawn.
    {
      page: { width: 100, height: 10_000 },
      canvas: { width: 80, height: 320 },
    },
    { page: { width: 100, height: 200 }, canvas: { width: 80, height: 160 } },
  ])(
    "draws a $page.width x $page.height page on a $canvas.width x $canvas.height canvas",
    async ({ canvas, page }) => {
      const drawn: { width: number; height: number }[] = [];
      nextLoad = () => loadedPage({ drawn, ...page });

      await renderPdfFirstPagePreview({
        file: PDF_FILE,
        widthPx: 80,
        signal: new AbortController().signal,
      });

      expect(drawn).toEqual([canvas]);
    },
  );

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

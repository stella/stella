import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, jest, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";

GlobalRegistrator.register({ url: "http://localhost:3000/exports" });
const { prepareReportDownload } = await import("./report-export-actions");
const { downloadDocxFixture, observeDocumentDownloads } =
  await import("@/testing/download-docx.test-fixtures");

afterAll(async () => {
  await unregisterDomEnvironment();
});

const downloadUrl = "https://storage.example.test/report";

test("a PDF report stays a browser download and a retired visit cannot start one", async () => {
  const report = {
    downloadUrl,
    fileName: "Report.pdf",
    contentType: "application/pdf",
  };
  let late: ReturnType<typeof prepareReportDownload>;
  {
    using first = observeDocumentDownloads();
    late = prepareReportDownload("previous");
    await prepareReportDownload("pdf")(report);
    expect(first.clicks.map(({ href }) => href)).toEqual([downloadUrl]);
  }
  using second = observeDocumentDownloads();
  await late(report);
  expect(second.clicks).toEqual([]);
});

test("a Word report that keeps arriving beyond one minute downloads intact", async () => {
  using downloads = observeDocumentDownloads();
  const bytes = new Uint8Array(await downloadDocxFixture("Report"));
  const original = globalThis.fetch;
  let read =
    Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
  globalThis.fetch = Object.assign(
    async () =>
      new Response(
        new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              read.resolve(controller);
            },
          },
          { highWaterMark: 0 },
        ),
      ),
    { preconnect: original.preconnect },
  );
  jest.useFakeTimers();
  // Native AbortSignal.timeout uses wall time, so advance it with the stream.
  let elapsed = 0;
  const pendingDeadlines: { at: number; controller: AbortController }[] = [];
  const deadlines = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    pendingDeadlines.push({ at: elapsed + ms, controller });
    return controller.signal;
  });
  try {
    const pending = prepareReportDownload("docx")({
      downloadUrl,
      fileName: "Report.docx",
      contentType: "application/octet-stream",
    });
    for (const chunk of [bytes.slice(0, 100), bytes.slice(100)]) {
      const stream = await read.promise;
      read =
        Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
      const interval = 45_000;
      elapsed += interval;
      jest.advanceTimersByTime(interval);
      for (const { at, controller } of pendingDeadlines) {
        if (at <= elapsed) {
          controller.abort(new DOMException("Deadline", "TimeoutError"));
        }
      }
      stream.enqueue(chunk);
    }
    (await read.promise).close();
    await pending;
    const saved = downloads.singleBlob("Report.docx");
    expect(new Uint8Array(await saved.arrayBuffer())).toEqual(bytes);
  } finally {
    deadlines.mockRestore();
    globalThis.fetch = original;
    restoreRealTimers();
  }
});

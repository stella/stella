import { afterEach, expect, test } from "bun:test";

import { PdfFixture } from "@stll/pdf-engine/test-fixture";

import type { EditRequest } from "@/lib/pdf/page-editor/content-edit";
import type { PDFPageTextWorkerRequest } from "@/lib/pdf/pdf-page-text-worker-client";
import type { PDFSearchWorkerRequest } from "@/lib/pdf/pdf-search-worker-protocol";
import type { ViewerMessage } from "@/lib/pdf/viewer-protocol";

import type {
  PdfWorkerName,
  PdfWorkerSignal,
} from "./pdf-older-browser.fixture";

type Requests = {
  content:
    | EditRequest
    // Without bytes, for a fault that is not the engine's refusal.
    | (Omit<EditRequest, "bytes"> & { bytes: null });
  contentTextNotJson: EditRequest;
  contentTextAsBounds: EditRequest;
  pageText: PDFPageTextWorkerRequest;
  search: PDFSearchWorkerRequest;
  viewer: ViewerMessage;
} & Record<PdfWorkerName, unknown>;

const running = new Set<Worker>();
afterEach(() => {
  for (const worker of running) {
    worker.terminate();
  }
  running.clear();
});

type Report = Extract<PdfWorkerSignal, { signal: "reported" }>;
const isReport = (data: unknown): data is Report =>
  typeof data === "object" &&
  data !== null &&
  "signal" in data &&
  data.signal === "reported";

/** A PDF worker in a browser that has no `Symbol.dispose`. */
const start = async <TName extends PdfWorkerName>(name: TName) => {
  const worker = new Worker(
    new URL("pdf-older-browser.fixture.ts", import.meta.url),
  );
  running.add(worker);
  const reports: Report[] = [];
  const answers: ((answer: unknown) => void)[] = [];
  worker.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
    if (isReport(data)) {
      reports.push(data);
    } else {
      answers.shift()?.(data);
    }
  });
  const ask = async (request: Requests[TName] | TName) => {
    const { promise, resolve } = Promise.withResolvers<unknown>();
    answers.push(resolve);
    worker.postMessage(request, []);
    return await promise;
  };
  expect(await ask(name)).toEqual({ signal: "loaded" });
  return { ask, reports };
};

const letter = () => {
  const pdf = new PdfFixture();
  const page = pdf.addPage({ width: 200, height: 300 });
  page.drawText("Exhibit A", { x: 20, y: 250, size: 12 });
  return new Uint8Array(pdf.bytes());
};

test("a PDF is opened for editing and changed", async () => {
  const { ask } = await start("content");
  const bytes = letter();

  expect(
    await ask({ bytes, page: 1, command: { type: "inspect" } }),
  ).toMatchObject({
    type: "ready",
    preview: { lines: [{ text: "Exhibit A" }] },
  });
  expect(
    await ask({
      bytes,
      page: 1,
      command: {
        type: "text",
        bounds: [20, 20, 180, 60],
        text: "Filed",
        size: 12,
        bold: false,
        italic: false,
      },
    }),
  ).toMatchObject({
    type: "changed",
    preview: { lines: [{ text: "Exhibit A" }, { text: "Filed" }] },
  });
});

test("a PDF is searched", async () => {
  const { ask } = await start("search");

  expect(
    await ask({
      bytes: letter().buffer,
      pageSource: "document",
      requestId: 1,
      searchText: "exhibit",
    }),
  ).toMatchObject({
    status: "success",
    result: { matches: [{ pageIndex: 0 }] },
  });
});

test("a PDF's page text is read for references", async () => {
  const { ask } = await start("pageText");

  expect(await ask({ bytes: letter().buffer, pageNumbers: [1] })).toMatchObject(
    { status: "success", pages: [{ pageNumber: 1 }] },
  );
});

test("a PDF page's letters are read for selection", async () => {
  const { ask } = await start("viewer");

  expect(
    await ask({ id: 1, file: 1, request: { op: "open", bytes: letter() } }),
  ).toMatchObject({ reply: { op: "open", count: 1 } });
  expect(
    await ask({ id: 2, file: 1, request: { op: "glyphs", page: 0 } }),
  ).toMatchObject({ reply: { op: "glyphs", text: "Exhibit A" } });
});

test("a PDF the engine refuses cannot be edited, without a report", async () => {
  const { ask, reports } = await start("content");

  expect(
    await ask({
      bytes: Uint8Array.of(1, 2, 3),
      page: 1,
      command: { type: "inspect" },
    }),
  ).toEqual({ type: "blocked" });
  expect(reports).toEqual([]);
});

test("a fault while a PDF is opened is reported and not called uneditable", async () => {
  const { ask, reports } = await start("content");

  expect(
    await ask({ bytes: null, page: 1, command: { type: "inspect" } }),
  ).toEqual({ type: "failed" });
  expect(reports).toHaveLength(1);
});

test.each([
  { worker: "contentTextNotJson", name: "SyntaxError" },
  { worker: "contentTextAsBounds", name: "ValiError" },
] as const)(
  "a $name over a page's text is reported without that text",
  async ({ worker, name }) => {
    const { ask, reports } = await start(worker);

    expect(
      await ask({ bytes: letter(), page: 1, command: { type: "inspect" } }),
    ).toEqual({ type: "failed" });
    expect(reports.map((report) => report.name)).toEqual([name]);
    expect(reports.at(0)?.everything).not.toContain("Exhibit");
  },
);

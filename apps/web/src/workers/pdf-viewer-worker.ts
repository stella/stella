/// <reference lib="webworker" />
import { panic } from "better-result";

import init, { PdfDocument } from "@stll/pdf-engine";
import engineUrl from "@stll/pdf-engine/darkline.wasm?url";

import { portfolioFiles } from "@/lib/pdf/parse-attachments";
import type {
  ViewerMessage,
  ViewerReply,
  ViewerResult,
} from "@/lib/pdf/viewer-protocol";

const openSession = async () => {
  await init({ module_or_path: engineUrl });
  return new Map<number, PdfDocument>();
};
let session: ReturnType<typeof openSession> | undefined;
const handle = (
  documents: Map<number, PdfDocument>,
  { file, request: r }: ViewerMessage,
): ViewerReply => {
  if (r.op === "open") {
    const document = new PdfDocument(r.bytes, r.password);
    documents.set(file, document);
    return {
      op: r.op,
      count: document.pageCount,
      xfa: document.hasXfa,
    };
  }
  const doc = documents.get(file) ?? panic("PDF was closed");
  if (r.op === "attachments") {
    return { op: r.op, files: portfolioFiles(doc) };
  }
  const p = r.page;
  switch (r.op) {
    case "glyphs": {
      using page = doc.searchPage(p);
      return { op: r.op, text: page.text, boxes: page.boxes };
    }
    case "geometry":
      return {
        op: r.op,
        geometry: {
          matrix: doc.transform(p),
          width: doc.width(p),
          height: doc.height(p),
        },
      };
    case "caret":
      return { op: r.op, offset: doc.caret(p, r.x, r.y) };
    case "check":
      return { op: r.op, safe: doc.canMask(p) };
    case "paint":
      return {
        op: r.op,
        pixels: doc.paint(p, r.width, r.height, r.annotations, r.scale),
      };
    case "lines":
      return {
        op: r.op,
        lines: doc.viewLines(p).map((line) => {
          try {
            const { text, x, y, width, height, angle } = line;
            return { text, x, y, width, height, angle };
          } finally {
            line.free();
          }
        }),
      };
    default:
      r satisfies never;
      return panic("Unknown PDF viewer request");
  }
};
const transfers = (reply: ViewerReply) => {
  switch (reply.op) {
    case "glyphs":
      return [reply.boxes.buffer];
    case "paint":
      return [reply.pixels.buffer];
    case "attachments":
      return reply.files.map((file) => file.content.buffer);
    case "open":
    case "geometry":
    case "lines":
    case "caret":
    case "check":
    case "error":
      return [];
    default:
      reply satisfies never;
      return panic("Unknown PDF viewer reply");
  }
};
const send = globalThis.postMessage.bind(globalThis);
const dispatch = async (data: ViewerMessage) => {
  session ??= openSession();
  const reply = handle(await session, data);
  send({ id: data.id, reply } satisfies ViewerResult, transfers(reply));
};
globalThis.addEventListener(
  "message",
  ({ data }: MessageEvent<ViewerMessage>) => {
    dispatch(data).catch((error: unknown) => {
      send(
        {
          id: data.id,
          reply: {
            op: "error",
            message: error instanceof Error ? error.message : String(error),
          },
        } satisfies ViewerResult,
        [],
      );
    });
  },
);

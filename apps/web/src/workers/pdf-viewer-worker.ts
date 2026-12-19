/// <reference lib="webworker" />
import { panic } from "better-result";

import init, { PdfDocument } from "@stll/pdf-engine";
import engineUrl from "@stll/pdf-engine/darkline.wasm?url";

import type {
  ViewerMessage,
  ViewerReply,
  ViewerResult,
} from "@/lib/pdf/viewer-protocol";

const documents = new Map<number, PdfDocument>();
let ready: ReturnType<typeof init> | undefined;
const handle = ({ file, request: r }: ViewerMessage): ViewerReply => {
  if (r.op === "open") {
    const document = new PdfDocument(r.bytes, r.password);
    documents.set(file, document);
    return {
      op: r.op,
      count: document.pageCount,
      xfa: document.hasXfa,
      embedded: document.hasEmbeddedFiles,
    };
  }
  const doc = documents.get(file) ?? panic("PDF was closed");
  const p = r.page;
  switch (r.op) {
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
        pixels: doc.paint(p, r.width, r.height, r.annotations),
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
  }
};
const send = globalThis.postMessage.bind(globalThis);
globalThis.addEventListener(
  "message",
  async ({ data }: MessageEvent<ViewerMessage>) => {
    let reply: ViewerReply;
    try {
      ready ??= init({ module_or_path: engineUrl });
      await ready;
      reply = handle(data);
    } catch (error) {
      reply = {
        op: "error",
        message: error instanceof Error ? error.message : String(error),
      };
    }
    send(
      { id: data.id, reply } satisfies ViewerResult,
      reply.op === "paint" ? [reply.pixels.buffer] : [],
    );
  },
);

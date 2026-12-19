import { panic, Result } from "better-result";

import { sha256Hex } from "@stll/sha256/browser";

import { ViewerWorkerError } from "./pdf-errors";
import { rotationOf, viewportFor } from "./viewer-geometry";
import type { PageViewport } from "./viewer-geometry";
import type {
  PageGeometry,
  ViewerMessage,
  ViewerReply,
  ViewerRequest,
  ViewerResult,
} from "./viewer-protocol";

type Success = Exclude<ViewerReply, { op: "error" }>;
type Request = (request: ViewerRequest) => Promise<Success>;
type Paint = {
  canvas: HTMLCanvasElement;
  viewport: PageViewport;
  annotations?: boolean;
};
export type RenderTask = { promise: Promise<void>; cancel: () => void };
const aborted = () => new DOMException("PDF closed", "AbortError");

const createPage = (
  ask: Request,
  page: number,
  geometry: PageGeometry,
  closed: () => boolean,
) => {
  const rotate = rotationOf(geometry);
  return {
    pageNumber: page + 1,
    rotate,
    get destroyed() {
      return closed();
    },
    getViewport: ({ scale, rotation }: { scale: number; rotation?: number }) =>
      viewportFor(geometry, scale, rotation),
    canMask: async () => {
      const reply = await ask({ op: "check", page });
      return reply.op === "check" && reply.safe;
    },
    lines: async () => {
      const reply = await ask({ op: "lines", page });
      return reply.op === "lines" ? reply.lines : panic("Missing PDF lines");
    },
    caret: async (x: number, y: number) => {
      const reply = await ask({ op: "caret", page, x, y });
      return reply.op === "caret" ? reply.offset : panic("Missing PDF caret");
    },
    render: ({ canvas, viewport, annotations = true }: Paint): RenderTask => {
      const controller = new AbortController();
      const paint = async () => {
        const turn = (viewport.rotation - rotate + 360) % 360;
        const swap = turn === 90 || turn === 270;
        const width = swap ? canvas.height : canvas.width;
        const height = swap ? canvas.width : canvas.height;
        const reply = await ask({
          op: "paint",
          page,
          width,
          height,
          annotations,
        });
        controller.signal.throwIfAborted();
        if (reply.op !== "paint") {
          return panic("Missing PDF pixels");
        }
        const pixels = new ImageData(
          new Uint8ClampedArray(reply.pixels),
          width,
          height,
        );
        const context = canvas.getContext("2d") ?? panic("Cannot draw PDF");
        if (!turn) {
          context.putImageData(pixels, 0, 0);
          return;
        }
        const source = canvas.ownerDocument.createElement("canvas");
        source.width = width;
        source.height = height;
        const sourceContext =
          source.getContext("2d") ?? panic("Cannot rotate PDF");
        sourceContext.putImageData(pixels, 0, 0);
        context.save();
        context.translate(canvas.width / 2, canvas.height / 2);
        context.rotate((turn * Math.PI) / 180);
        context.drawImage(source, -width / 2, -height / 2);
        context.restore();
      };
      return { promise: paint(), cancel: () => controller.abort() };
    },
  };
};
export type PDFPageProxy = ReturnType<typeof createPage>;
type OpenOptions = { data: ArrayBuffer | Uint8Array; password?: string };
type Pending = {
  resolve: (value: Success) => void;
  reject: (reason: Error) => void;
};

// One worker owns the root and every attached document. Termination also
// releases the Wasm heap when a viewer is closed during a synchronous render.
export const createReader = () => {
  const worker = new Worker(
    new URL("../../workers/pdf-viewer-worker.ts", import.meta.url),
    { type: "module" },
  );
  let closed = false;
  let nextId = 0;
  let nextFile = 0;
  const pending = new Map<number, Pending>();
  const close = (error: Error) => {
    if (closed) {
      return;
    }
    closed = true;
    worker.terminate();
    for (const task of pending.values()) {
      task.reject(error);
    }
    pending.clear();
  };
  worker.addEventListener("error", (event) =>
    close(new ViewerWorkerError({ message: event.message })),
  );
  worker.addEventListener("messageerror", () =>
    close(new ViewerWorkerError({ message: "Invalid PDF worker response" })),
  );
  worker.addEventListener("message", ({ data }: MessageEvent<ViewerResult>) => {
    const task = pending.get(data.id);
    pending.delete(data.id);
    if (data.reply.op === "error") {
      task?.reject(new ViewerWorkerError({ message: data.reply.message }));
    } else {
      task?.resolve(data.reply);
    }
  });
  const destroy = async () => close(aborted());
  return ({ data, password }: OpenOptions) => {
    const file = nextFile++;
    const ask: Request = async (request) => {
      if (closed) {
        return await Promise.reject(aborted());
      }
      const id = nextId++;
      return await new Promise<Success>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        worker.postMessage({ id, request, file } satisfies ViewerMessage, []);
      });
    };
    const open = async () => {
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
      const [info, hash] = await Promise.all([
        ask({ op: "open", bytes, ...(password && { password }) }),
        sha256Hex(bytes),
      ]);
      if (info.op !== "open") {
        return panic("Missing PDF information");
      }
      return {
        numPages: info.count,
        isXfa: info.xfa,
        fingerprints: [hash],
        getAttachments: async () => {
          if (!info.embedded || info.count > 1) {
            return null;
          }
          const { PDF } = await import("@libpdf/core");
          const source = await PDF.load(
            bytes,
            password ? { credentials: password } : undefined,
          );
          const entries = new Map<
            string,
            { filename: string; content: Uint8Array }
          >();
          for (const [key, { filename }] of source.getAttachments()) {
            if (!filename.trim().toLowerCase().endsWith(".pdf")) {
              continue;
            }
            const content = source.getAttachment(key);
            if (content) {
              entries.set(key, { filename, content });
            }
          }
          return entries;
        },
        getPage: async (number: number) => {
          const index = number - 1;
          const reply = await ask({ op: "geometry", page: index });
          if (reply.op !== "geometry") {
            return panic("Missing PDF geometry");
          }
          return createPage(ask, index, reply.geometry, () => closed);
        },
      };
    };
    const openOrClose = async () => {
      const result = await Result.tryPromise(open);
      if (result.isErr()) {
        close(aborted());
        return await Promise.reject(result.error.cause);
      }
      return result.value;
    };
    return { promise: openOrClose(), destroy };
  };
};
export type PDFDocumentLoadingTask = ReturnType<
  ReturnType<typeof createReader>
>;
export type PDFDocumentProxy = Awaited<PDFDocumentLoadingTask["promise"]>;

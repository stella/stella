/// <reference lib="webworker" />

import { panic, Result } from "better-result";

import init, { PdfDocument } from "@stll/pdf-engine";
import engineUrl from "@stll/pdf-engine/darkline.wasm?url";

import { previewSize } from "@/lib/pdf/pdf-preview-protocol";
import type {
  PreviewRequest,
  PreviewResponse,
} from "@/lib/pdf/pdf-preview-protocol";

const draw = async ({
  file,
  widthPx,
}: PreviewRequest): Promise<PreviewResponse> => {
  await init({ module_or_path: engineUrl });
  const pdf = new PdfDocument(new Uint8Array(await file.arrayBuffer()));
  try {
    const width = pdf.width(0);
    const height = pdf.height(0);
    if (!(width > 0 && height > 0)) {
      return { status: "error", code: "NO_RENDERABLE_PAGES" };
    }
    const size = previewSize(widthPx, width, height);
    return {
      status: "drawn",
      ...size,
      pixels: pdf.render(0, size.width, size.height),
    };
  } finally {
    pdf.free();
  }
};

const isDedicatedWorkerScope = (
  value: typeof globalThis,
): value is typeof globalThis & DedicatedWorkerGlobalScope =>
  "importScripts" in value && "WorkerGlobalScope" in globalThis;

if (!isDedicatedWorkerScope(globalThis)) {
  panic("PDF previews must run in a dedicated worker");
}

const sendResponse = globalThis.postMessage.bind(globalThis);
const handle = async (event: MessageEvent<PreviewRequest>) => {
  const page = await Result.tryPromise({
    try: async () => await draw(event.data),
    catch: (cause): PreviewResponse => ({
      status: "error",
      code: cause === "encrypted" ? "PASSWORD_REQUIRED" : "LOAD_FAILED",
    }),
  });
  const response = page.isOk() ? page.value : page.error;
  sendResponse(response, {
    transfer: response.status === "drawn" ? [response.pixels.buffer] : [],
  });
};

globalThis.addEventListener(
  "message",
  (event: MessageEvent<PreviewRequest>) => {
    handle(event).catch((error: unknown) => {
      globalThis.reportError(error);
    });
  },
);

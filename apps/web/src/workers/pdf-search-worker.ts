/// <reference lib="webworker" />

import { panic } from "better-result";

import init from "@stll/pdf-engine";
import engineUrl from "@stll/pdf-engine/darkline.wasm?url";

import { findPDFSearchResults } from "@/lib/pdf/pdf-search";
import type {
  PDFSearchWorkerRequest,
  PDFSearchWorkerResponse,
} from "@/lib/pdf/pdf-search-worker-protocol";

const isDedicatedWorkerScope = (
  value: typeof globalThis,
): value is typeof globalThis & DedicatedWorkerGlobalScope =>
  "importScripts" in value && "WorkerGlobalScope" in globalThis;

if (!isDedicatedWorkerScope(globalThis)) {
  panic("PDF search must run in a dedicated worker");
}

const sendResponse = globalThis.postMessage.bind(globalThis);
let engine: ReturnType<typeof init> | undefined;
let activeController: AbortController | null = null;

const handle = async (
  request: PDFSearchWorkerRequest,
  signal: AbortSignal,
): Promise<PDFSearchWorkerResponse> => {
  try {
    signal.throwIfAborted();
    engine ??= init({ module_or_path: engineUrl });
    await engine;
    const result = await findPDFSearchResults({
      bytes: new Uint8Array(request.bytes),
      password: request.password,
      pageSource: request.pageSource,
      searchText: request.searchText,
      signal,
    });
    return { status: "success", requestId: request.requestId, result };
  } catch (error) {
    return {
      status: "error",
      requestId: request.requestId,
      message: error instanceof Error ? error.message : String(error),
    };
  }
};

globalThis.addEventListener(
  "message",
  (event: MessageEvent<PDFSearchWorkerRequest>) => {
    activeController?.abort();
    const controller = new AbortController();
    activeController = controller;

    handle(event.data, controller.signal)
      .then((response) => {
        if (controller.signal.aborted) {
          return undefined;
        }
        sendResponse(response);
        return undefined;
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
        sendResponse({
          status: "error",
          requestId: event.data.requestId,
          message: error instanceof Error ? error.message : String(error),
        });
      });
  },
);

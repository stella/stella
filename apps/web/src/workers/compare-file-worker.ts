/// <reference lib="webworker" />

import { panic, Result } from "better-result";

import type {
  CompareFileRequest,
  CompareFileResponse,
} from "@/components/skill-changes/compare-file-protocol";
import { compareFile } from "@/components/skill-changes/compare-file.logic";

const isDedicatedWorkerScope = (
  value: typeof globalThis,
): value is typeof globalThis & DedicatedWorkerGlobalScope =>
  "importScripts" in value && "WorkerGlobalScope" in globalThis;

if (!isDedicatedWorkerScope(globalThis)) {
  panic("Files must be compared in a dedicated worker");
}

const sendResponse = globalThis.postMessage.bind(globalThis);

globalThis.addEventListener(
  "message",
  ({
    data: { after, before, requestId },
  }: MessageEvent<CompareFileRequest>) => {
    const compared = Result.try(() => compareFile(before, after));
    sendResponse(
      (compared.isOk()
        ? { requestId, runs: compared.value, status: "success" }
        : {
            message: String(compared.error),
            requestId,
            status: "error",
          }) satisfies CompareFileResponse,
    );
  },
);

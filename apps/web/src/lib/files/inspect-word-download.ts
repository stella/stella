import { Result } from "better-result";

import { DOCUMENT_PROPERTIES_MAX_BYTES } from "@stll/api-contract";
import type { inspectWordDownload } from "@stll/docx-utils/office-metadata";

type Inspection = Awaited<ReturnType<typeof inspectWordDownload>>;
export type DownloadReport =
  | (Extract<Inspection, { status: "checked" }> & { digest: string })
  | { status: "unavailable" };

const unavailable = { status: "unavailable" } as const;
const INSPECTION_MS = 15_000;

export const inspectDownload = async (blob: Blob): Promise<DownloadReport> => {
  if (blob.size > DOCUMENT_PROPERTIES_MAX_BYTES) {
    return unavailable;
  }
  const attempt = await Result.tryPromise(async () => {
    const worker = new Worker(
      new URL("../../workers/word-download-worker.ts", import.meta.url),
      { type: "module" },
    );
    const response = Promise.withResolvers<DownloadReport>();
    const fail = () => response.resolve(unavailable);
    const timeout = setTimeout(fail, INSPECTION_MS);
    try {
      worker.addEventListener(
        "message",
        (event: MessageEvent<DownloadReport>) => response.resolve(event.data),
      );
      worker.addEventListener("error", fail);
      worker.addEventListener("messageerror", fail);
      worker.postMessage(blob, []);
      return await response.promise;
    } finally {
      clearTimeout(timeout);
      worker.terminate();
    }
  });
  return attempt.isOk() ? attempt.value : unavailable;
};

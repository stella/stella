import { Result } from "better-result";

import { inspectWordDownload } from "@stll/docx-utils/office-metadata";
import { sha256Hex } from "@stll/sha256/browser";

import type { DownloadReport } from "./inspect-word-download";

export const readWordDownload = async (blob: Blob): Promise<DownloadReport> => {
  const attempt = await Result.tryPromise(async () => {
    const bytes = await blob.arrayBuffer();
    const report = await inspectWordDownload(bytes);
    return report.status === "checked"
      ? { ...report, digest: await sha256Hex(bytes) }
      : report;
  });
  return attempt.isOk() ? attempt.value : { status: "unavailable" };
};

import { inspectDocxForSharing } from "@stll/docx-utils/office-metadata";
import { sha256Hex } from "@stll/sha256/bun";

import { markdownNeedsReview } from "@/api/lib/agent-skills/file-changes";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { VERSION_CONFLICT_ERROR_CODE } from "@/api/lib/optimistic-concurrency";

type FileSource = { path: string } & (
  { content: string } | { bytes: Uint8Array<ArrayBuffer> }
);

const inspect = async (file: FileSource) => {
  if (!("bytes" in file)) {
    return /\.(?:txt|md|csv|tsv)$/iu.test(file.path) &&
      !markdownNeedsReview(file.content)
      ? ({ status: "clean", findings: null } as const)
      : ({ status: "unchecked", findings: null } as const);
  }
  if (!/\.docx$/iu.test(file.path)) {
    return { status: "unchecked", findings: null } as const;
  }
  const result = await inspectDocxForSharing(file.bytes.slice().buffer);
  if (result.status !== "inspected") {
    return { status: "unchecked", findings: null } as const;
  }
  const { authors, ...details } = result.findings;
  return authors.length > 0 || Object.values(details).some(Boolean)
    ? ({ status: "review", findings: result.findings } as const)
    : ({ status: "clean", findings: null } as const);
};

export const reviewFile = async (file: FileSource) => ({
  summary: { path: file.path, ...(await inspect(file)) },
  digest:
    "bytes" in file
      ? `original:${sha256Hex(file.bytes)}`
      : sha256Hex(file.content),
});

export const shareRefusal = () =>
  new HandlerError({
    status: 409,
    code: VERSION_CONFLICT_ERROR_CODE,
    message: "Review this version and its files again before sharing.",
  });

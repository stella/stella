import { Result } from "better-result";

import { legalFileFormat } from "@stll/api-contract/document-format";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import type { ScopedDb } from "@/api/db/safe-db-types";
import type { SafeId } from "@/api/lib/branded-types";
import type { ReadableShownVersion } from "@/api/lib/entity-versions/shown-version";
import { createFileKey } from "@/api/lib/file-key";
import { scannedDocxToMarkdown } from "@/api/lib/file-scan/document-parsers";
import { isDocumentParserLimitError } from "@/api/lib/file-scan/docx-parser-errors";
import { readStoredFile } from "@/api/lib/file-scan/stored-file";
import { readZipNameCodePage } from "@/api/lib/files/organization-zip-name-code-page";
import { FILE_SIZE_LIMIT_BYTES, LIMITS } from "@/api/lib/limits";
import { requestBoundedTimeoutMs } from "@/api/lib/load/request-latency-budget";
import { recordReadWork } from "@/api/lib/observability/request-work";
import { extractFileTextResult } from "@/api/lib/search/extract-content";
import { describeMissingText } from "@/api/lib/search/missing-text";
import { withTimeout as withTimeoutDefault } from "@/api/lib/with-timeout";
import { structuredErrorResult } from "@/api/mcp/tool-utils";
import {
  docxWindowTextCache,
  earlierVersionTextCache,
} from "@/api/mcp/window-read-cache";

type ReadDocxVersionMarkdownOptions = {
  fileId: string;
  organizationId: SafeId<"organization">;
  versionId: SafeId<"entityVersion">;
  withTimeout?: typeof withTimeoutDefault | undefined;
  workspaceId: SafeId<"workspace">;
};

type DocxVersionMarkdown =
  | { kind: "markdown"; text: string }
  /**
   * It could not be produced for this call. `retryable: true` for transient
   * failures (busy worker, timeout, I/O); `retryable: false` when the document
   * exceeds hard parser memory or output-size ceilings.
   */
  | { kind: "unavailable"; retryable: boolean };

/**
 * One version's Word file as Markdown. The caller has checked that the member
 * may read the version.
 */
export const readDocxVersionMarkdown = async ({
  fileId,
  organizationId,
  versionId,
  withTimeout = withTimeoutDefault,
  workspaceId,
}: ReadDocxVersionMarkdownOptions): Promise<DocxVersionMarkdown> => {
  const cacheKey = JSON.stringify([
    organizationId,
    workspaceId,
    fileId,
    versionId,
    "markdown",
  ]);
  const cached = docxWindowTextCache.get(cacheKey);
  if (cached !== undefined) {
    recordReadWork("cacheHits");
    return { kind: "markdown", text: cached };
  }
  const deadlineAtMs =
    performance.now() +
    requestBoundedTimeoutMs(LIMITS.docxMarkdownConversionTimeoutMs);
  const markdown = await Result.tryPromise({
    try: async () =>
      await withTimeout(
        async (signal) =>
          await scannedDocxToMarkdown(
            await readStoredFile({
              key: createFileKey({
                organizationId,
                workspaceId,
                fileId,
                mimeType: DOCX_MIME_TYPE,
              }),
              mimeType: DOCX_MIME_TYPE,
              signal,
            }),
            undefined,
            "interactive",
            { signal, deadlineAtMs },
          ),
        {
          label: "read_content_across_matters:docx-to-markdown",
          timeoutMs: requestBoundedTimeoutMs(
            LIMITS.docxMarkdownConversionTimeoutMs,
          ),
        },
      ),
    catch: (cause) => cause,
  });
  if (Result.isError(markdown)) {
    const err = markdown.error;
    const isPermanentLimit =
      isDocumentParserLimitError(err) &&
      (err.reason === "memory" || err.reason === "size");
    return { kind: "unavailable", retryable: !isPermanentLimit };
  }
  docxWindowTextCache.set(cacheKey, markdown.value);
  return { kind: "markdown", text: markdown.value };
};

/** A read of the version on screen that no longer exists for the member. */
export const shownVersionGoneResult = () =>
  structuredErrorResult({
    code: "not_found",
    message: "The version of this document on screen no longer exists.",
    hint: "Tell the user that this version cannot be read any more and that the document's current version can be opened. Do not answer from another version.",
    retryable: false,
  });

export type EarlierVersionText =
  | { type: "text"; text: string; missingText: string | null }
  /** The version was withdrawn, or the member may no longer read it. */
  | { type: "gone" }
  /** The version is there, and its text could not be had. */
  | { type: "unreadable"; retryable: boolean };

type ReadEarlierVersionTextOptions = {
  organizationId: SafeId<"organization">;
  scopedDb: ScopedDb;
  version: ReadableShownVersion;
  withTimeout?: typeof withTimeoutDefault | undefined;
};

/**
 * The text of the earlier version on screen, read from its own file: stored
 * text exists for a document's current version only. Access and withdrawal are
 * checked on every read, before a cached text answers.
 */
export const readEarlierVersionText = async ({
  organizationId,
  scopedDb,
  version,
  withTimeout = withTimeoutDefault,
}: ReadEarlierVersionTextOptions): Promise<EarlierVersionText> => {
  const { entityId, fieldId, versionId, workspaceId } = version;
  const row = await scopedDb((tx) =>
    tx.query.entityVersions.findFirst({
      where: {
        id: { eq: versionId },
        entityId: { eq: entityId },
        workspaceId: { eq: workspaceId },
        deletedAt: { isNull: true },
      },
      columns: { id: true },
      with: {
        fields: {
          where: { id: { eq: fieldId } },
          columns: { content: true },
          limit: 1,
        },
      },
    }),
  );
  const file = row?.fields.at(0)?.content;
  if (file?.type !== "file") {
    return { type: "gone" };
  }
  // A registered legal format is delivered by its audited reader, which opens
  // the current version only.
  if (
    file.encrypted ||
    file.sizeBytes > FILE_SIZE_LIMIT_BYTES.chatContextFile ||
    legalFileFormat(file.mimeType, file.fileName) !== undefined
  ) {
    return { type: "unreadable", retryable: false };
  }
  if (file.mimeType === DOCX_MIME_TYPE) {
    const markdown = await readDocxVersionMarkdown({
      fileId: file.id,
      organizationId,
      versionId,
      withTimeout,
      workspaceId,
    });
    return markdown.kind === "unavailable"
      ? { type: "unreadable", retryable: markdown.retryable }
      : { type: "text", text: markdown.text, missingText: null };
  }

  const cacheKey = JSON.stringify([
    organizationId,
    workspaceId,
    file.id,
    versionId,
  ]);
  const cached = earlierVersionTextCache.get(cacheKey);
  if (cached !== undefined) {
    recordReadWork("cacheHits");
    return { type: "text", ...cached };
  }
  const zipNameCodePage = await scopedDb(
    async (tx) => await readZipNameCodePage(tx, organizationId),
  );
  let unreadPages: readonly number[] = [];
  const extracted = await Result.tryPromise({
    try: async () =>
      await withTimeout(
        async (signal) =>
          await extractFileTextResult(
            await readStoredFile({
              key: createFileKey({
                organizationId,
                workspaceId,
                fileId: file.id,
                mimeType: file.mimeType,
              }),
              mimeType: file.mimeType,
              signal,
            }),
            {
              onUnreadPages: (pages) => {
                unreadPages = [...unreadPages, ...pages];
              },
              signal,
              zipNameCodePage,
            },
          ),
        {
          label: "read_content_across_matters:earlier-version",
          timeoutMs: requestBoundedTimeoutMs(LIMITS.extractionTimeoutMs),
        },
      ),
    catch: (cause) => cause,
  });
  if (Result.isError(extracted) || Result.isError(extracted.value)) {
    return { type: "unreadable", retryable: true };
  }
  const text = extracted.value.value;
  if (text === null || text.trim().length === 0) {
    return { type: "unreadable", retryable: false };
  }
  const result = {
    text,
    // Nothing recognizes an earlier version's pages later, unlike the
    // current one's, so they are named as pages without a result.
    missingText:
      unreadPages.length === 0
        ? null
        : describeMissingText({ unread: [], withoutResult: unreadPages }),
  };
  earlierVersionTextCache.set(cacheKey, result);
  return { type: "text", ...result };
};

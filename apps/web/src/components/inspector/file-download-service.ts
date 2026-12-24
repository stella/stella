import { Result } from "better-result";

import { DOCUMENT_PROPERTIES_MAX_BYTES } from "@stll/api-contract";
import type { MarkedPdfExportMode } from "@stll/api-contract/marked-pdf-export";
import { fetchWithTimeout } from "@stll/fetch";
import { stripDirectionalControls } from "@stll/ui/bidi-text";
import { stellaToast } from "@stll/ui/toast";

import {
  type DownloadVariant,
  getPdfDownloadFileName,
} from "@/components/inspector/file-download-service.logic";
import { UNSCANNED_CONTENT_MESSAGE } from "@/components/inspector/unscanned-content-notice";
import { getTranslator } from "@/i18n/i18n-store";
import { sessionFetch } from "@/lib/account/session-fetch";
import { api } from "@/lib/api";
import { toBrowserApiUrl } from "@/lib/api-origins";
import { apiUrl } from "@/lib/api-url";
import { isDocxFile } from "@/lib/consts";
import { toAPIError } from "@/lib/errors/api";
import { toSafeId } from "@/lib/safe-id";
import { downloadFile } from "@/lib/utils";

const DOWNLOAD_TIMEOUT_MS = 60_000;

/** The export modes by name, so a request names one the API validates. */
const MARKED_PDF_EXPORT = {
  highlights: "highlights",
  highlightsWithComments: "highlightsWithComments",
} as const satisfies { [Mode in MarkedPdfExportMode]: Mode };

const BUILT_RENDITION_REQUEST = {
  marked: { path: "marked", query: `?mode=${MARKED_PDF_EXPORT.highlights}` },
  withComments: {
    path: "marked",
    query: `?mode=${MARKED_PDF_EXPORT.highlightsWithComments}`,
  },
  reference: { path: "stamped", query: "?metadata=keep" },
  "reference-scrubbed": { path: "stamped", query: "?metadata=strip" },
  scrubbed: { path: "scrubbed", query: "" },
} as const;

type BuiltRendition = keyof typeof BUILT_RENDITION_REQUEST;

type DownloadTabFileProps = {
  fieldId: string;
  fileName: string;
  /** Which copy to hand over; `getDownloadRenditions` lists the alternatives. */
  variant: DownloadVariant;
  workspaceId: string;
  onError: (message: string, error: unknown) => void;
};

/**
 * A rendition the API builds from the stored bytes, as a Blob. Served by the
 * API rather than by a presigned storage URL because those bytes exist only
 * per request, and fetched directly rather than through the API client.
 *
 * Preserves typed API refusals and transport errors for the notification owner.
 */
const fetchBuiltFile = async ({
  fieldId,
  rendition,
  workspaceId,
}: {
  fieldId: string;
  rendition: BuiltRendition;
  workspaceId: string;
}) => {
  const request = BUILT_RENDITION_REQUEST[rendition];
  const responseResult = await Result.tryPromise(
    async () =>
      await sessionFetch(
        apiUrl(
          `/files/${encodeURIComponent(workspaceId)}/${request.path}/${encodeURIComponent(fieldId)}${request.query}`,
        ),
        { timeoutMs: DOWNLOAD_TIMEOUT_MS },
      ),
  );
  if (Result.isError(responseResult)) {
    return responseResult;
  }
  if (!responseResult.value.ok) {
    const body = await Result.tryPromise(async () => {
      const payload: unknown = await responseResult.value.json();
      return payload;
    });
    return Result.err(
      toAPIError({
        status: responseResult.value.status,
        value: Result.isError(body) ? undefined : body.value,
      }),
    );
  }

  const blobResult = await Result.tryPromise(
    async () => await responseResult.value.blob(),
  );
  return blobResult;
};

const isBuiltRendition = (
  variant: DownloadVariant,
): variant is BuiltRendition =>
  variant === "marked" ||
  variant === "withComments" ||
  variant === "reference" ||
  variant === "reference-scrubbed" ||
  variant === "scrubbed";

// Inspect the exact rendition, including copies rebuilt by the API. A warning
// retains those bytes so confirmation cannot download a later revision.
export const offerDownload = async (
  blob: Blob,
  fileName: string,
  isCurrent?: () => boolean,
) => {
  const save = () => {
    if (isCurrent?.() !== false) {
      downloadFile(blob, fileName);
    }
  };
  if (!isDocxFile({ name: fileName, type: blob.type })) {
    save();
    return null;
  }
  const inspection = await Result.tryPromise(async () => {
    if (blob.size > DOCUMENT_PROPERTIES_MAX_BYTES) {
      return { status: "unavailable" } as const;
    }
    const { inspectDocxExport } =
      await import("@stll/docx-utils/office-metadata");
    return await inspectDocxExport(await blob.arrayBuffer());
  });
  const t = getTranslator();
  const report = inspection.isOk() ? inspection.value : undefined;
  if (report?.status === "inspected") {
    const { hidden, comments, metadata } = report.counts;
    if (hidden + comments + metadata === 0) {
      save();
      return null;
    }
  }
  if (isCurrent?.() === false) {
    return null;
  }
  return stellaToast.warning(stripDirectionalControls(fileName), {
    description:
      report?.status === "inspected"
        ? t("workspaces.files.docxInspection", report.counts)
        : t("workspaces.files.docxInspectionUnavailable"),
    timeout: 0,
    action: { label: t("common.download"), onClick: save },
  });
};

/**
 * Downloads one field's file in the requested copy: the uploaded original and
 * the stored PDF conversion through a presigned URL, the PDF with the
 * reader's highlights (and, asked for, comments), the reference and
 * metadata-free copies from the API that builds them. Every download entry
 * point goes through here, so the inspector header and the matter row menu
 * cannot hand over different bytes for the same choice.
 */
export const downloadTabFile = async ({
  fieldId,
  fileName,
  variant,
  workspaceId,
  onError,
}: DownloadTabFileProps) => {
  const t = getTranslator();

  if (isBuiltRendition(variant)) {
    const blobResult = await fetchBuiltFile({
      fieldId,
      rendition: variant,
      workspaceId,
    });
    if (blobResult.status === "error") {
      // The scrubbed copy fails for its own reason — the file kept metadata
      // the server could not remove — and the user's next step differs.
      onError(
        t(
          variant === "scrubbed" || variant === "reference-scrubbed"
            ? "workspaces.files.scrubFailed"
            : "workspaces.files.downloadFailed",
        ),
        blobResult.error,
      );
      return;
    }
    await offerDownload(blobResult.value, fileName);
    return;
  }

  const downloadFailed = t("workspaces.files.downloadFailed");
  const asPdf = variant === "pdf";
  const response = await api
    .files({ workspaceId: toSafeId<"workspace">(workspaceId) })
    .url({ fieldId: toSafeId<"field">(fieldId) })
    .get({ query: { purpose: asPdf ? "display" : "download" } });

  if (response.error) {
    const error = toAPIError(response.error);
    onError(error.message, error);
    return;
  }

  const downloaded = await Result.tryPromise(async () => {
    const fetched = await fetchWithTimeout(
      toBrowserApiUrl(response.data.presignedUrl),
      {
        timeoutMs: DOWNLOAD_TIMEOUT_MS,
      },
    );
    return fetched.ok ? await fetched.blob() : null;
  });

  if (Result.isError(downloaded) || downloaded.value === null) {
    onError(
      downloadFailed,
      Result.isError(downloaded) ? downloaded.error : undefined,
    );
    return;
  }

  await offerDownload(
    downloaded.value,
    asPdf ? getPdfDownloadFileName(fileName) : fileName,
  );
  // The downloaded file holds content the upload scan could not read; the
  // person opening it is told so, as the viewer tells them.
  const unscannedContent =
    response.data.kind === "file" ? response.data.unscannedContent : [];
  for (const reason of unscannedContent) {
    stellaToast.warning(t(UNSCANNED_CONTENT_MESSAGE[reason]));
  }
};

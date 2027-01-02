import { Result } from "better-result";

import type { MarkedPdfExportMode } from "@stll/api-contract/marked-pdf-export";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { stellaToast } from "@stll/ui/toast";

import { readOpenDocxDownload } from "@/components/ai-suggestions/active-docx-store";
import {
  type DownloadVariant,
  getPdfDownloadFileName,
} from "@/components/inspector/file-download-service.logic";
import { UNSCANNED_CONTENT_MESSAGE } from "@/components/inspector/unscanned-content-notice";
import type { DesktopOpenTarget } from "@/components/inspector/use-desktop-file-open";
import { getTranslator } from "@/i18n/i18n-store";
import { sessionFetch } from "@/lib/account/session-fetch";
import { api } from "@/lib/api";
import { apiUrl } from "@/lib/api-url";
import { toAPIError } from "@/lib/errors/api";
import { fetchDeliveredFile } from "@/lib/files/storage-fetch";
import {
  downloadVersionOnce,
  prepareDownload,
} from "@/lib/files/word-download";
import { toSafeId } from "@/lib/safe-id";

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
  target?: DesktopOpenTarget | null;
  pdfDownloadField?: (() => Promise<string | null>) | undefined;
  /**
   * The plain Download of a document open in an editor is its text on the
   * `screen`; a list of versions means the stored `version` it names.
   */
  content: "screen" | "version";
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

/**
 * Downloads one field's file in the requested copy: the uploaded original and
 * the stored PDF conversion through a presigned URL, the PDF with the
 * reader's highlights (and, asked for, comments), the reference and
 * metadata-free copies from the API that builds them. Every download entry
 * point goes through here, so the inspector header and the matter row menu
 * cannot hand over different bytes for the same choice.
 */
export const downloadTabFile = async ({
  pdfDownloadField,
  ...props
}: DownloadTabFileProps) => {
  const fieldId = pdfDownloadField ? await pdfDownloadField() : props.fieldId;
  if (fieldId === null) {
    return;
  }
  const version = { ...props, fieldId };
  await downloadVersionOnce(
    { ...version, variant: `${props.content}:${props.variant}` },
    async () => await downloadVersion(version),
  );
};

const downloadVersion = async ({
  content,
  fieldId,
  fileName,
  variant,
  workspaceId,
  onError,
  target,
}: DownloadTabFileProps) => {
  const offerDownload = prepareDownload({
    kind: "matter",
    fieldId,
    workspaceId,
    target,
  });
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
  const source =
    content === "screen" && !asPdf ? await readOpenDocxDownload(fieldId) : null;
  if (source !== null && Result.isError(source)) {
    onError(t("folio.downloadCopyFailedTitle"), source.error);
    return;
  }
  const open = source?.value;
  // The server allows and records every download here, the text on the screen
  // included. Its record names the finished version the edit began with.
  const storedFieldId = open?.type === "version" ? open.fieldId : fieldId;
  const response = await api
    .files({ workspaceId: toSafeId<"workspace">(workspaceId) })
    .url({ fieldId: toSafeId<"field">(storedFieldId) })
    .get({ query: { purpose: asPdf ? "display" : "download" } });

  if (response.error) {
    const error = toAPIError(response.error);
    onError(error.message, error);
    return;
  }

  const downloaded =
    open?.type === "screen"
      ? Result.ok(new Blob([open.buffer], { type: DOCX_MIME_TYPE }))
      : await fetchDeliveredFile(response.data.presignedUrl);
  if (Result.isError(downloaded)) {
    onError(downloadFailed, downloaded.error);
    return;
  }

  const saved = await offerDownload(
    downloaded.value,
    asPdf ? getPdfDownloadFileName(fileName) : fileName,
  );
  if (!saved) {
    return;
  }
  // The downloaded file holds content the upload scan could not read; the
  // person opening it is told so, as the viewer tells them.
  const unscannedContent =
    response.data.kind === "file" ? response.data.unscannedContent : [];
  for (const reason of unscannedContent) {
    stellaToast.warning(t(UNSCANNED_CONTENT_MESSAGE[reason]));
  }
};

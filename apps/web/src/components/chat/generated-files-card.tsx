import { useState } from "react";

import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { documentFormat } from "@stll/api-contract/document-format";
import { knownUnscannedContentReasons } from "@stll/api-contract/file-scan-warnings";
import { userFileIdFromUrl } from "@stll/api-contract/user-file-url";
import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { Button } from "@stll/ui/button";
import { formatFileSize } from "@stll/ui/file-size";
import { DownloadIcon } from "@stll/ui/icons";
import { Loader } from "@stll/ui/loader";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { CappedItems } from "@/components/capped-items";
import {
  DATA_URL_PREFIX,
  decodeBase64DataUrl,
} from "@/components/chat/chat-thread-messages.logic";
import type { ChatAttachmentPart } from "@/components/chat/chat-ui-tools-types";
import {
  GeneratedFileSaveControl,
  GeneratedFileSavesScope,
} from "@/components/chat/generated-file-save";
import type {
  GeneratedFileSaves,
  GeneratedFilesChat,
} from "@/components/chat/generated-file-save";
import {
  chatMessageFilesZipUrl,
  fileTypeLabelKey,
  GENERATED_FILES_COLLAPSE_LIMIT,
  parseDownloadFileName,
  savedFileName,
  splitFileNameForTruncation,
} from "@/components/chat/generated-files-card.logic";
import { DocumentIcon } from "@/components/document-icon";
import { UnscannedContentMark } from "@/components/inspector/unscanned-content-notice";
import { useFormatter } from "@/i18n/formatting-context";
import { getAnalytics } from "@/lib/analytics/provider";
import { isDocxFile } from "@/lib/consts";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";
import {
  apiFileUrl,
  USER_FILE_RENDITION,
  userFileOf,
} from "@/lib/files/api-file-source";
import {
  fetchAuthenticatedDownload,
  fetchStoredFileByLink,
} from "@/lib/files/storage-fetch";
import { prepareDownload } from "@/lib/files/word-download";
import { downloadFile } from "@/lib/utils";

const FALLBACK_ZIP_NAME = "stella-files.zip";

const getPartMimeType = (part: ChatAttachmentPart): string =>
  "mimeType" in part.source && typeof part.source.mimeType === "string"
    ? part.source.mimeType
    : "application/octet-stream";

type ResolvedGeneratedFile = {
  key: string;
  title: string;
  mimeType: string;
  sizeBytes: number | undefined;
  contentUrl: string | null;
  /** The stored file, or null for one that is only in the message. */
  fileId: string | null;
  unscannedReasons: ReturnType<typeof knownUnscannedContentReasons>;
};

const resolveGeneratedFiles = (
  parts: readonly ChatAttachmentPart[],
  fallbackLabel: string,
): ResolvedGeneratedFile[] =>
  parts.map((part, index) => {
    const filename = part.metadata?.filename;
    const title = filename ?? fallbackLabel;
    const mimeType = getPartMimeType(part);
    const url = part.source.value;
    const content = userFileOf(url, USER_FILE_RENDITION.content);
    let contentUrl: string | null = null;
    if (url.startsWith(DATA_URL_PREFIX)) {
      contentUrl = url;
    } else if (content !== null) {
      contentUrl = apiFileUrl(content);
    }
    return {
      key: `${filename ?? "file"}-${String(index)}`,
      title,
      mimeType,
      sizeBytes: part.metadata?.sizeBytes,
      contentUrl,
      fileId: userFileIdFromUrl(url),
      unscannedReasons: knownUnscannedContentReasons(
        part.metadata?.unscannedContent,
      ),
    };
  });

const downloadDataUrlFile = async ({
  offer,
  url,
  fileName,
  mimeType,
  errorTitle,
}: {
  offer: ReturnType<typeof prepareDownload>;
  url: string;
  fileName: string;
  mimeType: string;
  errorTitle: string;
}): Promise<void> => {
  const decoded = decodeBase64DataUrl(url);
  if (decoded.isErr()) {
    getAnalytics().captureError(decoded.error, {
      fingerprintKey: "generatedFilesCard:downloadDataUrl",
      scope: {
        type: "handler",
        handlerId: "generatedFilesCard:downloadDataUrl",
      },
    });
    notifyUserError(decoded.error, errorTitle);
    return;
  }
  await offer(
    new Blob([decoded.value], { type: mimeType }),
    savedFileName(fileName, mimeType),
  );
};

const downloadZip = async ({
  url,
  errorTitle,
}: {
  url: string;
  errorTitle: string;
}): Promise<void> => {
  const downloadResult = await fetchAuthenticatedDownload({ url });
  if (Result.isError(downloadResult)) {
    notifyUserError(downloadResult.error, errorTitle);
    return;
  }
  const fileName = parseDownloadFileName(
    downloadResult.value.contentDisposition,
    FALLBACK_ZIP_NAME,
  );
  downloadFile(downloadResult.value.blob, fileName, "archive");
};

const downloadSingleGeneratedFile = async ({
  messageId,
  item,
  errorTitle,
}: {
  item: ResolvedGeneratedFile;
  messageId: string | undefined;
  errorTitle: string;
}): Promise<void> => {
  if (item.contentUrl === null) {
    return;
  }
  const offer = prepareDownload({
    kind: "chat",
    id: item.fileId ?? JSON.stringify([messageId, item.key]),
  });
  if (item.contentUrl.startsWith(DATA_URL_PREFIX)) {
    await downloadDataUrlFile({
      offer,
      url: item.contentUrl,
      fileName: item.title,
      mimeType: item.mimeType,
      errorTitle,
    });
    return;
  }
  const file = await fetchStoredFileByLink(item.contentUrl);
  if (Result.isError(file)) {
    notifyUserError(file.error, errorTitle);
    return;
  }
  // Storage answers no file name a page can read.
  await offer(file.value, savedFileName(item.title, item.mimeType));
};

type SecondaryLineOptions = {
  isUnavailable: boolean;
  typeLabel: string;
  sizeBytes: number | undefined;
  unavailableLabel: string;
  /** The matter the file was saved to. */
  matterName: string | undefined;
  format: ReturnType<typeof useFormatter>;
};

const formatSecondaryLine = ({
  isUnavailable,
  typeLabel,
  sizeBytes,
  unavailableLabel,
  matterName,
  format,
}: SecondaryLineOptions): string => {
  if (isUnavailable) {
    return unavailableLabel;
  }
  return [
    typeLabel,
    sizeBytes === undefined ? undefined : formatFileSize(sizeBytes, format),
    matterName,
  ]
    .filter((detail) => detail !== undefined)
    .join(" · ");
};

type GeneratedFilesCardProps = {
  parts: readonly ChatAttachmentPart[];
  /** The stored chat the files belong to; without it nothing can be saved. */
  chat?: GeneratedFilesChat | undefined;
  messageId?: string | undefined;
};

/**
 * Grouped card for files created by an assistant message, with single-file
 * open/download rows and bulk ZIP download when multiple files are present.
 */
export const GeneratedFilesCard = ({
  parts,
  chat,
  messageId,
}: GeneratedFilesCardProps) => {
  if (parts.length === 0) {
    return null;
  }
  if (chat === undefined) {
    return <GeneratedFiles messageId={messageId} parts={parts} saves={null} />;
  }
  return (
    <GeneratedFileSavesScope
      chat={chat}
      hasStoredFile={parts.some(
        ({ source }) => userFileIdFromUrl(source.value) !== null,
      )}
    >
      {(saves) => (
        <GeneratedFiles
          messageId={messageId}
          parts={parts}
          saves={saves}
          threadId={chat.threadRef.threadId}
        />
      )}
    </GeneratedFileSavesScope>
  );
};

type GeneratedFilesProps = {
  parts: readonly ChatAttachmentPart[];
  messageId: string | undefined;
  saves: GeneratedFileSaves | null;
  threadId?: string | undefined;
};

const GeneratedFiles = ({
  parts,
  threadId,
  messageId,
  saves,
}: GeneratedFilesProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const [isDownloadingAll, setIsDownloadingAll] = useState(false);
  const [downloadingKey, setDownloadingKey] = useState<string | null>(null);

  const items = resolveGeneratedFiles(parts, t("chat.attachment"));
  const downloadableItems = items.filter((item) => item.contentUrl !== null);
  const canBulkZip =
    downloadableItems.length > 1 &&
    threadId !== undefined &&
    messageId !== undefined;
  const canDownloadAll = downloadableItems.length === 1 || canBulkZip;

  const handleDownloadAll = async () => {
    if (isDownloadingAll || downloadingKey !== null || !canDownloadAll) {
      return;
    }
    setIsDownloadingAll(true);
    const onlyItem = downloadableItems.at(0);
    if (downloadableItems.length === 1 && onlyItem !== undefined) {
      await downloadSingleGeneratedFile({
        messageId,
        item: onlyItem,
        errorTitle: t("chat.generatedFiles.downloadFailed"),
      });
    } else if (threadId !== undefined && messageId !== undefined) {
      await downloadZip({
        url: chatMessageFilesZipUrl(threadId, messageId),
        errorTitle: t("chat.generatedFiles.downloadFailed"),
      });
    }
    setIsDownloadingAll(false);
  };

  const handleDownloadRow = async (item: ResolvedGeneratedFile) => {
    if (
      isDownloadingAll ||
      downloadingKey !== null ||
      item.contentUrl === null
    ) {
      return;
    }
    setDownloadingKey(item.key);
    await downloadSingleGeneratedFile({
      messageId,
      item,
      errorTitle: t("chat.generatedFiles.downloadFailed"),
    });
    setDownloadingKey(null);
  };

  const renderRowLinkOrAction = (
    item: ResolvedGeneratedFile,
    rowContent: React.ReactNode,
  ) => {
    const { contentUrl } = item;
    if (contentUrl === null) {
      return (
        <div
          aria-disabled="true"
          className="flex min-w-0 flex-1 items-center gap-2.5 select-none"
        >
          {rowContent}
        </div>
      );
    }
    if (
      contentUrl.startsWith(DATA_URL_PREFIX) ||
      isDocxFile({ name: item.title, type: item.mimeType })
    ) {
      return (
        <Button
          aria-label={item.title}
          disabled={isDownloadingAll || downloadingKey !== null}
          disabledReason={t("common.downloading")}
          className="flex min-w-0 flex-1"
          onClick={() => {
            detached(
              handleDownloadRow(item),
              "generated-files-card.download-row",
            );
          }}
          type="button"
          variant="plain"
        >
          <span className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg text-start">
            {rowContent}
          </span>
        </Button>
      );
    }
    return (
      <a
        aria-label={item.title}
        className="focus-visible:outline-ring flex min-w-0 flex-1 items-center gap-2.5 rounded-lg focus-visible:outline-2"
        href={sanitizeHref(contentUrl)}
        rel="noreferrer"
        target="_blank"
      >
        {rowContent}
      </a>
    );
  };

  return (
    <div
      className="border-border bg-muted-subtle my-1.5 overflow-hidden rounded-xl border"
      data-generated-files-card=""
    >
      <div className="border-border-subtle flex items-center justify-between gap-2 border-b px-3 py-2">
        <span className="text-muted-foreground text-xs font-medium tabular-nums">
          {t("chat.generatedFiles.count", { count: items.length })}
        </span>
        {canDownloadAll && (
          <Button
            aria-label={t("chat.generatedFiles.downloadAll")}
            disabled={isDownloadingAll || downloadingKey !== null}
            disabledReason={t("common.downloading")}
            onClick={() => {
              detached(
                handleDownloadAll(),
                "generated-files-card.download-all",
              );
            }}
            size="icon-xs"
            tooltip={t("chat.generatedFiles.downloadAll")}
            type="button"
            variant="ghost"
          >
            {isDownloadingAll ? (
              <Loader
                className="size-3.5"
                label={t("common.downloading")}
                size="sm"
              />
            ) : (
              <DownloadIcon className="size-3.5" />
            )}
          </Button>
        )}
      </div>

      <ul className="divide-border-subtle divide-y">
        <CappedItems
          className="mx-2.5 my-1.5"
          items={items}
          limit={GENERATED_FILES_COLLAPSE_LIMIT}
          placement="compact"
        >
          {(item) => {
            const isUnavailable = item.contentUrl === null;
            const isRowDownloading = downloadingKey === item.key;
            const { stem, extension } = splitFileNameForTruncation(item.title);
            const docFormat = documentFormat(item.mimeType, item.title);
            const typeKey = fileTypeLabelKey(docFormat.kind);
            const typeLabel =
              typeKey !== null
                ? t(typeKey)
                : (docFormat.label ?? t("chat.generatedFiles.fileTypes.file"));
            const secondaryText = formatSecondaryLine({
              isUnavailable,
              typeLabel,
              sizeBytes: item.sizeBytes,
              unavailableLabel: t("common.unavailable"),
              matterName:
                item.fileId === null
                  ? undefined
                  : saves?.documentOf(item.fileId)?.workspaceName,
              format,
            });

            const rowContent = (
              <>
                <span className="bg-background border-border-subtle flex size-8 shrink-0 items-center justify-center rounded-lg border">
                  <DocumentIcon
                    className="size-4 shrink-0"
                    fileName={item.title}
                    mimeType={item.mimeType}
                  />
                </span>
                <span className="flex min-w-0 flex-1 flex-col text-start">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <bdi className="text-foreground flex min-w-0 items-baseline text-sm font-medium">
                      <TruncatedText hint={false}>{stem}</TruncatedText>
                      {extension !== "" ? (
                        <span className="shrink-0">{extension}</span>
                      ) : null}
                    </bdi>
                    <UnscannedContentMark reasons={item.unscannedReasons} />
                  </span>
                  <TruncatedText
                    className="text-muted-foreground text-xs"
                    hint={false}
                  >
                    {secondaryText}
                  </TruncatedText>
                </span>
              </>
            );

            return (
              <li
                className={cn(
                  "group/row flex items-center gap-2 px-2.5 py-2",
                  isUnavailable
                    ? "opacity-50"
                    : "hover:bg-muted focus-within:bg-muted",
                )}
                key={item.key}
              >
                {renderRowLinkOrAction(item, rowContent)}

                {saves !== null && item.fileId !== null && !isUnavailable && (
                  <GeneratedFileSaveControl
                    fileId={item.fileId}
                    fileName={item.title}
                    saves={saves}
                  />
                )}

                {!isUnavailable && (
                  <Button
                    aria-label={t("common.download")}
                    className={cn(
                      "shrink-0 transition-opacity",
                      isRowDownloading
                        ? "opacity-100"
                        : "opacity-0 group-focus-within/row:opacity-100 group-hover/row:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100",
                    )}
                    disabled={isDownloadingAll || downloadingKey !== null}
                    disabledReason={t("common.downloading")}
                    onClick={() => {
                      detached(
                        handleDownloadRow(item),
                        "generated-files-card.download-row",
                      );
                    }}
                    size="icon-xs"
                    tooltip={t("common.download")}
                    type="button"
                    variant="ghost"
                  >
                    {isRowDownloading ? (
                      <Loader
                        className="size-3.5"
                        label={t("common.downloading")}
                        size="sm"
                      />
                    ) : (
                      <DownloadIcon className="size-3.5" />
                    )}
                  </Button>
                )}
              </li>
            );
          }}
        </CappedItems>
      </ul>
    </div>
  );
};

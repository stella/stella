import { useId, useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import { DisclosureChevron } from "@stll/ui/disclosure-chevron";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { Heading } from "@stll/ui/heading";
import { DownloadIcon } from "@stll/ui/icons";
import { ScrollArea } from "@stll/ui/scroll-area";
import { cn } from "@stll/ui/utils";

import { FileViewerWithAI } from "@/components/ai-suggestions/file-viewer-with-ai";
import { WaitingForDocxDocument } from "@/components/chat/chat-approval-context";
import { downloadTabFile } from "@/components/inspector/file-download-service";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";
import { usePDFStoreApi } from "@/lib/pdf/pdf-context";
import { PDF_ERROR_PRESENTATION, PDFViewerError } from "@/lib/pdf/pdf-errors";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { entityOptions } from "@/lib/workspaces/queries/entities";

import {
  documentFailureKey,
  readableTextState,
} from "./document-unavailable.logic";

export type UnavailableFile = {
  entityId: string;
  fieldId: string;
  fileName: string;
  workspaceId: string;
};

export const OriginalDownload = ({ file }: { file: UnavailableFile }) => {
  const t = useTranslations();
  const [busy, setBusy] = useState(false);
  const download = async () => {
    setBusy(true);
    await downloadTabFile({
      content: "version",
      workspaceId: file.workspaceId,
      fieldId: file.fieldId,
      fileName: file.fileName,
      variant: "original",
      onError: (message, error) => {
        notifyUserError(error, message);
      },
    })
      .catch((error: unknown) => {
        notifyUserError(error, t("workspaces.files.downloadFailed"));
      })
      .finally(() => setBusy(false));
  };
  return (
    <Button
      size="sm"
      disabled={busy}
      disabledReason={t("common.loading")}
      onClick={() => detached(download(), "document.viewer-download")}
    >
      <DownloadIcon />
      {t("common.download")}
    </Button>
  );
};

const FileTextStatus = ({
  text,
  className,
}: {
  text: ReturnType<typeof readableTextState>;
  className?: string;
}) => {
  const t = useTranslations();
  if (text !== "pending" && text !== "partial") {
    return null;
  }
  return (
    <p
      role="status"
      className={cn(
        "text-muted-foreground max-w-[29rem] text-center text-xs text-balance",
        className,
      )}
    >
      {text === "partial"
        ? t("fileDetail.displayTextPartial")
        : t("fileDetail.displayTextPending")}
    </p>
  );
};

const DocumentFailure = ({
  id,
  message,
}: {
  id: string;
  message: ReturnType<typeof documentFailureKey>;
}) => {
  const t = useTranslations();
  if (message !== "fileDetail.wordOpenFailed") {
    return (
      <p id={id} role="alert" className="max-w-[29rem] text-sm text-balance">
        {t(message)}
      </p>
    );
  }
  return (
    <div id={id} role="alert" className="max-w-[29rem]">
      <Heading level={2} variant="section">
        {t(message)}
      </Heading>
      <p className="text-muted-foreground mt-1 text-sm text-balance">
        {t("fileDetail.fileUnchanged")}
      </p>
    </div>
  );
};

export const DocumentUnavailable = ({
  file,
  error,
  retry,
  word = false,
  previewOnly = false,
}: {
  file: UnavailableFile;
  error: Error;
  retry?: () => void;
  word?: boolean;
  previewOnly?: boolean;
}) => {
  const t = useTranslations();
  const failureId = useId();
  const { entityId, fieldId, fileName, workspaceId } = file;
  const query = useQuery(entityOptions(workspaceId, entityId));
  useQueryViewError(queryView(query), "DocumentUnavailable:entity");
  const entity = query.isError ? undefined : query.data;
  const content = entity?.fields.find((field) => field.id === fieldId)?.content;
  const protectedWord = word && content?.type === "file" && content.encrypted;
  const text =
    protectedWord || previewOnly
      ? null
      : readableTextState(entity?.fileText, fieldId);
  const [expanded, setExpanded] = useState(false);
  const message = documentFailureKey(
    error.message,
    protectedWord,
    word && !previewOnly,
  );
  const panel = (
    <ScrollArea className="h-full min-h-0 w-full">
      <div className="flex min-h-full flex-col p-6 text-center">
        <div className="my-auto flex flex-col items-center">
          <DocumentFailure id={failureId} message={message} />
          <div className="mt-4 w-fit max-w-full">
            <DecisionBar
              footer
              main={<OriginalDownload file={file} />}
              others={[
                retry && (
                  <Button
                    key="retry"
                    aria-describedby={failureId}
                    size="sm"
                    variant="outline"
                    onClick={retry}
                  >
                    {t("common.tryAgain")}
                  </Button>
                ),
              ]}
            />
          </div>
          {error.message && (
            <Button
              size="sm"
              variant="muted"
              className="mt-2"
              aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)}
            >
              {t("common.details")}
              <DisclosureChevron open={expanded} />
            </Button>
          )}
          {expanded && (
            <p
              dir="auto"
              className="text-muted-foreground mt-1 max-w-full text-xs wrap-anywhere"
            >
              {error.message}
            </p>
          )}
          <FileTextStatus text={text} className="mt-3" />
        </div>
      </div>
    </ScrollArea>
  );
  if (text !== "ready" && text !== "partial") {
    return panel;
  }
  return (
    <WaitingForDocxDocument value={word}>
      <FileViewerWithAI
        workspaceId={workspaceId}
        activeFile={{
          entityId,
          fileFieldId: fieldId,
          fileName,
          editable: false,
        }}
      >
        {panel}
      </FileViewerWithAI>
    </WaitingForDocxDocument>
  );
};

// Keep the composer owned by PdfSelectionActions across the prompt and
// the open document. A text-status update must not remount the input.
const PDFNoticeActions = ({ file }: { file: UnavailableFile }) => {
  const store = usePDFStoreApi();
  const query = useQuery(entityOptions(file.workspaceId, file.entityId));
  useQueryViewError(queryView(query), "DocumentUnavailable:entity");
  const text = query.isError
    ? null
    : readableTextState(query.data?.fileText, file.fieldId);
  const ready = text === "ready" || text === "partial";
  useExternalSyncEffect(() => {
    store.setState({ noticeChatFieldId: ready ? file.fieldId : null });
    return () => store.setState({ noticeChatFieldId: null });
  }, [ready, file.fieldId, store]);
  return (
    <>
      <OriginalDownload file={file} />
      {text === "partial" && <FileTextStatus text={text} className="px-4" />}
    </>
  );
};

export const pdfFileRecovery = (file: UnavailableFile) => ({
  noticeActions: <PDFNoticeActions file={file} />,
  renderFailure: (error: Error, retry: () => void) =>
    PDFViewerError.is(error) &&
    PDF_ERROR_PRESENTATION[error.code] === "retry" ? (
      <DocumentUnavailable file={file} error={error} retry={retry} />
    ) : undefined,
});

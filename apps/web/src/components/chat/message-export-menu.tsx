import { useState } from "react";
import type { ComponentProps } from "react";

import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { buildCreateDocumentDownloadFileName } from "@stll/api-contract/chat-create-document";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { fetchWithTimeout } from "@stll/fetch";
import { readBodyWithIdleDeadline } from "@stll/fetch/body-reader";
import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import { Label } from "@stll/ui/label";
import { Loader } from "@stll/ui/loader";
import { Popover, PopoverPopup, PopoverTitle } from "@stll/ui/popover";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { TruncatedText } from "@stll/ui/truncated-text";

import type { PersistedChatMessage } from "@/components/chat/chat-ui-tools-types";
import { prepareCreateDocumentDraft } from "@/components/chat/create-document-draft-runtime";
import type { CreateDocumentDraft } from "@/components/chat/create-document-draft.logic";
import { hasMessageExportCitations } from "@/components/chat/message-export-menu.logic";
import { DocumentIcon } from "@/components/document-icon";
import type { TranslationKey } from "@/i18n/types";
import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { toBrowserApiUrl } from "@/lib/api-origins";
import type { ChatThreadRef } from "@/lib/chat-thread-ref";
import { detached } from "@/lib/detached";
import { APIError, unwrapApiResponse } from "@/lib/errors/api";
import { ClientOperationError } from "@/lib/errors/client";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import { toSafeId } from "@/lib/safe-id";
import { downloadFile } from "@/lib/utils";

type CitationStyle = "footnotes" | "inline" | "none";

// Static menu config, evaluated once at module load: opening the popover never
// fires a request. Labels are typed as TranslationKey so a stale key fails
// typecheck.
const CITATION_STYLE_OPTIONS = [
  { value: "footnotes", labelKey: "common.export.footnotes" },
  { value: "inline", labelKey: "common.export.inline" },
  { value: "none", labelKey: "common.none" },
] as const satisfies readonly {
  value: CitationStyle;
  labelKey: TranslationKey;
}[];

// Cap the time spent pulling the presigned document before failing closed, so a
// stalled object-store fetch surfaces an error instead of hanging.
const DOWNLOAD_TIMEOUT_MS = 60_000;

// DOCX generation happens synchronously before the API returns its presigned
// download URL. Allow time for a substantial document, but still release the
// pending state and surface the existing export error when the request stalls.
const EXPORT_REQUEST_TIMEOUT_MS = 130_000;

type MessageExportOptions = {
  anchor: ComponentProps<typeof PopoverPopup>["anchor"];
  artifact?: CreateDocumentDraft | undefined;
  threadRef: ChatThreadRef;
  message: PersistedChatMessage;
};

const compileArtifactDraft = async (artifact: CreateDocumentDraft) => {
  const { compileCreateDocumentSourceToDocx } =
    await import("@/components/chat/create-document-compiler");
  return await compileCreateDocumentSourceToDocx(artifact.source, {
    titleFallback: artifact.name,
  });
};

type ExportSelection = {
  citationStyle: CitationStyle;
  includeArtifact: boolean;
  includeMessage: boolean;
};

export const useMessageExport = ({
  anchor,
  artifact,
  threadRef,
  message,
}: MessageExportOptions) => {
  const idempotentSubmit = useIdempotentSubmit();
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  const hasCitations = hasMessageExportCitations(message);
  const [isExportPending, setIsExportPending] = useState(false);

  const handleExport = async ({
    citationStyle,
    includeMessage,
    includeArtifact,
  }: ExportSelection) => {
    setIsExportPending(true);
    const result = await Result.tryPromise(async () => {
      const downloads: { blob: Blob; fileName: string }[] = [];
      if (includeMessage) {
        const response = await idempotentSubmit.run({
          operation: `chat.${threadRef.threadId}.export`,
          body: {
            messageId: toSafeId<"chatMessage">(message.id),
            format: "docx" as const,
            citationStyle: hasCitations ? citationStyle : ("none" as const),
          },
          send: async (body) =>
            api.chat
              .threads({ threadId: threadRef.threadId })
              .export.post(body, {
                query:
                  threadRef.scope === "workspace"
                    ? {
                        workspaceId: toSafeId<"workspace">(
                          threadRef.workspaceId,
                        ),
                      }
                    : {},
                fetch: {
                  signal: AbortSignal.timeout(EXPORT_REQUEST_TIMEOUT_MS),
                },
              }),
        });
        const { downloadUrl, fileName } = unwrapApiResponse(response);
        const file = await fetchWithTimeout(toBrowserApiUrl(downloadUrl), {
          timeout: { type: "headers", ms: DOWNLOAD_TIMEOUT_MS },
        });
        if (!file.ok) {
          throw new APIError({
            status: file.status,
            message: `Export download failed (HTTP ${file.status}).`,
          });
        }
        const bytes = await readBodyWithIdleDeadline(file, {
          idleMs: DOWNLOAD_TIMEOUT_MS,
        });
        const blob = new Blob([Uint8Array.from(bytes).buffer], {
          type: file.headers.get("content-type") ?? "",
        });
        downloads.push({ blob, fileName });
      }

      if (includeArtifact && artifact !== undefined) {
        const prepared = await prepareCreateDocumentDraft({
          toolCallId: artifact.toolCallId,
          compileFallback: async () => {
            const compiled = await compileArtifactDraft(artifact);
            return compiled.status === "ok" ? compiled.buffer : null;
          },
        });
        let buffer: ArrayBuffer;
        switch (prepared.status) {
          case "failed":
            throw new ClientOperationError({
              action: "export-create-document-draft",
              cause: prepared.error,
              message: "Edited document could not be serialized",
            });
          case "ready":
            buffer = prepared.buffer;
            break;
          case "unavailable":
            throw new ClientOperationError({
              action: "export-create-document-draft",
              message: "Generated document source could not be compiled",
            });
          default:
            buffer = prepared satisfies never;
        }
        downloads.push({
          blob: new Blob([new Uint8Array(buffer)], { type: DOCX_MIME_TYPE }),
          fileName: buildCreateDocumentDownloadFileName(artifact.name),
        });
      }

      for (const download of downloads) {
        downloadFile(download.blob, download.fileName);
      }
    });
    setIsExportPending(false);

    if (Result.isError(result)) {
      getAnalytics().captureError(result.error, {
        fingerprintKey: "MessageExportMenu.handleExport:failure",
        scope: {
          type: "handler",
          handlerId: "MessageExportMenu.handleExport:failure",
        },
      });
      notifyUserError(result.error, t("common.export.failed"));
      return;
    }

    setOpen(false);
  };

  const save = () => {
    if (isExportPending) {
      return;
    }
    if (hasCitations || artifact !== undefined) {
      setOpen(true);
      return;
    }
    detached(
      handleExport({
        includeMessage: true,
        includeArtifact: false,
        citationStyle: "none",
      }),
      "message-export-menu.export",
    );
  };

  return {
    save,
    isExportPending,
    menu: open && (
      <MessageExportMenu
        anchor={anchor}
        artifact={artifact}
        key={`${message.id}:${artifact?.toolCallId ?? "message-only"}`}
        hasCitations={hasCitations}
        isExportPending={isExportPending}
        onOpenChange={setOpen}
        onExport={handleExport}
      />
    ),
  };
};

type MessageExportMenuProps = Pick<
  MessageExportOptions,
  "anchor" | "artifact"
> & {
  hasCitations: boolean;
  isExportPending: boolean;
  onExport: (selection: ExportSelection) => Promise<void>;
  onOpenChange: (open: boolean) => void;
};

const MessageExportMenu = ({
  anchor,
  artifact,
  hasCitations,
  isExportPending,
  onExport,
  onOpenChange,
}: MessageExportMenuProps) => {
  const t = useTranslations();
  const [citationStyle, setCitationStyle] = useState<CitationStyle>(
    hasCitations ? "footnotes" : "none",
  );
  const [includeMessage, setIncludeMessage] = useState(true);
  const [includeArtifact, setIncludeArtifact] = useState(
    artifact !== undefined,
  );
  const artifactFileName =
    artifact === undefined
      ? undefined
      : buildCreateDocumentDownloadFileName(artifact.name);

  return (
    <Popover onOpenChange={onOpenChange} open>
      <PopoverPopup
        align="start"
        anchor={anchor}
        className="w-64"
        padding="md"
        side="top"
      >
        <div className="flex flex-col gap-3">
          <PopoverTitle className="font-medium" size="sm">
            {t("common.export.title")}
          </PopoverTitle>
          <p className="text-muted-foreground text-xs">
            {t.rich("common.export.formatDocx", {
              docx: (chunks) => <bdi dir="ltr">{chunks}</bdi>,
            })}
          </p>
          {artifact !== undefined && (
            <div className="flex flex-col gap-2 text-xs">
              <Label className="flex">
                <Checkbox
                  checked={includeMessage}
                  onCheckedChange={setIncludeMessage}
                />
                <DocumentIcon
                  className="size-4 shrink-0"
                  mimeType={DOCX_MIME_TYPE}
                />
                <span className="text-xs font-normal">
                  {t("common.export.title")}
                </span>
              </Label>
              <Label className="flex">
                <Checkbox
                  checked={includeArtifact}
                  onCheckedChange={setIncludeArtifact}
                />
                <DocumentIcon
                  className="size-4 shrink-0"
                  fileName={artifactFileName}
                  mimeType={DOCX_MIME_TYPE}
                />
                <TruncatedText className="text-xs font-normal">
                  {artifactFileName}
                </TruncatedText>
              </Label>
            </div>
          )}
          {includeMessage && hasCitations && (
            <Label className="flex flex-col items-stretch">
              <span className="text-muted-foreground text-xs font-normal">
                {t("common.export.citations")}
              </span>
              <Select
                onValueChange={(value) => {
                  if (value !== null) {
                    setCitationStyle(value);
                  }
                }}
                value={citationStyle}
              >
                <SelectTrigger size="sm">
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {CITATION_STYLE_OPTIONS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {t(option.labelKey)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </Label>
          )}
          <Button
            className="w-full"
            aria-live="polite"
            disabled={
              isExportPending ||
              (!includeMessage && (artifact === undefined || !includeArtifact))
            }
            disabledReason={
              isExportPending
                ? t("inspector.review.export.exporting")
                : t("chat.selectExportContent")
            }
            onClick={() => {
              detached(
                onExport({ includeMessage, includeArtifact, citationStyle }),
                "message-export-menu.export",
              );
            }}
            size="sm"
          >
            {isExportPending && (
              <Loader className="size-3.5" size="sm" variant="decorative" />
            )}
            {isExportPending ? t("common.preparing") : t("common.export.title")}
          </Button>
        </div>
      </PopoverPopup>
    </Popover>
  );
};

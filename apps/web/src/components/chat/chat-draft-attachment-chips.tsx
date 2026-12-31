import { useId, useState } from "react";

import { panic } from "better-result";
import type { Result } from "better-result";
import { useTranslations } from "use-intl";

import { documentFormat } from "@stll/api-contract/document-format";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import { ChevronRightIcon, CommandIcon, TextIcon, XIcon } from "@stll/ui/icons";
import { cn } from "@stll/ui/utils";

import type { ChatDraftAttachment } from "@/components/chat-editor-provider";
import { AttachmentChip } from "@/components/chat/attachment-chip";
import type {
  AttachmentChipAction,
  AttachmentChipKind,
} from "@/components/chat/attachment-chip";
import {
  ChatDraftImageAttachment,
  ChatThumbnailCard,
  THUMBNAIL_CARD_SIZE_PX,
} from "@/components/chat/chat-image-attachment";
import type { ChipScale } from "@/components/chip-scale";
import { DocumentIcon } from "@/components/document-icon";
import { useAnalytics } from "@/lib/analytics/provider";
import { detached } from "@/lib/detached";
import { urlMediaSource } from "@/lib/files/api-file-source";
import type { PDFViewerCode, PDFViewerError } from "@/lib/pdf/pdf-errors";
import { renderPdfFirstPagePreview } from "@/lib/pdf/pdf-first-page-preview";
import { getDevicePixelRatio } from "@/lib/pdf/utils";

type ChatAttachmentChipItem =
  | Omit<Extract<ChatDraftAttachment, { type: "file" }>, "file">
  | Omit<Extract<ChatDraftAttachment, { type: "stored_file" }>, "url">
  | Extract<ChatDraftAttachment, { type: "pasted_text" }>;

const chipKind = (item: ChatAttachmentChipItem): AttachmentChipKind => {
  if (item.type === "pasted_text") {
    return "pasted_text";
  }
  return item.mimeType.startsWith("image/") ? "image" : "file";
};

type ChatAttachmentChipProps = {
  item: ChatAttachmentChipItem;
  behavior:
    | {
        type: "draft";
        onRemove: (id: string) => void;
        onExpand: (id: string) => void;
      }
    | { type: "sent" };
  size?: ChipScale | undefined;
};

export const ChatAttachmentChip = ({
  item,
  behavior,
  size = "row",
}: ChatAttachmentChipProps) => {
  const t = useTranslations();
  const [disclosure, setDisclosure] = useState<"collapsed" | "expanded">(
    "collapsed",
  );
  const contentId = useId();
  const title =
    item.type !== "pasted_text"
      ? item.filename
      : (item.text
          .split(/\r\n|\r|\n/u)
          .find((line) => line.trim().length > 0) ??
        t("chat.pastedText.title"));
  const expanded = disclosure === "expanded";
  let expandLabel = t("chat.pastedText.expand");
  if (behavior.type === "draft") {
    expandLabel = t("chat.pastedText.showInTextField");
  } else if (expanded) {
    expandLabel = t("common.showLess");
  }

  const actions: AttachmentChipAction[] = [];
  if (item.type === "pasted_text") {
    actions.push({
      type: "expand",
      label: expandLabel,
      icon: ({ className }) => (
        <DirectionalIcon
          className={cn(className, expanded && "rotate-90")}
          flip={!expanded}
          icon={ChevronRightIcon}
        />
      ),
      onClick: () => {
        if (behavior.type === "draft") {
          behavior.onExpand(item.id);
          return;
        }
        setDisclosure(expanded ? "collapsed" : "expanded");
      },
      disclosure:
        behavior.type === "sent"
          ? { controls: contentId, expanded }
          : undefined,
    });
  }
  if (behavior.type === "draft") {
    actions.push({
      type: "remove",
      label: t("common.remove"),
      icon: ({ className }) => (
        <XIcon aria-hidden="true" className={className} />
      ),
      onClick: () => behavior.onRemove(item.id),
    });
  }

  const chip = (
    <AttachmentChip
      actions={actions}
      icon={({ className }) =>
        item.type !== "pasted_text" ? (
          <DocumentIcon className={className} mimeType={item.mimeType} />
        ) : (
          <TextIcon aria-hidden="true" className={className} />
        )
      }
      kind={chipKind(item)}
      size={size}
      title={title}
    />
  );

  if (size === "text") {
    return (
      <span className="inline-flex max-w-full min-w-0 align-baseline">
        {chip}
      </span>
    );
  }

  return (
    <div className="max-w-full min-w-0">
      {chip}
      {item.type === "pasted_text" && behavior.type === "sent" && (
        <pre
          className="bg-muted-subtle mt-1 max-h-80 overflow-auto rounded-md border p-3 text-sm wrap-break-word whitespace-pre-wrap"
          dir="auto"
          hidden={!expanded}
          id={contentId}
        >
          {item.text}
        </pre>
      )}
    </div>
  );
};

/**
 * A reserved slash command such as `/new` in the composer: an action trigger,
 * not editable content, so it has no expand or remove action of its own.
 */
export const ChatCommandChip = ({
  label,
  size = "row",
}: {
  label: string;
  size?: ChipScale | undefined;
}) => (
  <AttachmentChip
    icon={({ className }) => <CommandIcon className={className} />}
    kind="command"
    size={size}
    title={label}
  />
);

type DraftFileAttachment = Extract<ChatDraftAttachment, { type: "file" }>;

type DraftPdfPreview =
  | { type: "rendering" }
  | { type: "rendered"; src: string }
  | { type: "unavailable" };

const RENDERING: DraftPdfPreview = { type: "rendering" };

/**
 * What a draft PDF whose first page could not be drawn does: a superseded
 * render does nothing, a browser or file that cannot be previewed falls back
 * to the chip, and anything else is also reported.
 */
const previewFailureHandling = (
  code: PDFViewerCode,
): "ignore" | "fallback" | "report" => {
  switch (code) {
    case "CANCELLED":
      return "ignore";
    case "BROWSER_UNSUPPORTED":
    case "PASSWORD_REQUIRED":
    case "INCORRECT_PASSWORD":
      return "fallback";
    case "LOAD_FAILED":
    case "NO_RENDERABLE_PAGES":
      return "report";
    default:
      code satisfies never;
      return panic(`Unhandled PDF preview failure: ${String(code)}`);
  }
};

type ChatDraftPdfAttachmentProps = {
  item: DraftFileAttachment;
  onRemove: (id: string) => void;
  onExpand: (id: string) => void;
};

/**
 * A draft PDF is a local file until it is sent, so its first page is drawn
 * here; the server draws the sent copy's. It keeps its chip when the page
 * cannot be drawn.
 */
const ChatDraftPdfAttachment = ({
  item,
  onRemove,
  onExpand,
}: ChatDraftPdfAttachmentProps) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const { file } = item;
  const [preview, setPreview] = useState<{
    file: File;
    preview: DraftPdfPreview;
  } | null>(null);

  // Settles the render of `renderedFile`, which may no longer be the card's
  // file: the state is keyed by it, so a late result never shows under a
  // file picked since.
  const settle = useLatestCallback(
    (renderedFile: File, rendered: Result<string, PDFViewerError>) => {
      if (rendered.isOk()) {
        setPreview({
          file: renderedFile,
          preview: { type: "rendered", src: rendered.value },
        });
        return;
      }
      const handling = previewFailureHandling(rendered.error.code);
      if (handling === "ignore") {
        return;
      }
      if (handling === "report") {
        analytics.captureError(rendered.error, {
          fingerprintKey: "chatDraftPdfPreview:failure",
          scope: { type: "handler", handlerId: "chatDraftPdfPreview:failure" },
        });
      }
      setPreview({ file: renderedFile, preview: { type: "unavailable" } });
    },
  );

  // PDF.js renders outside React; the abort cancels the render and destroys
  // the document when the file changes or the card unmounts.
  useExternalSyncEffect(() => {
    const controller = new AbortController();
    detached(
      renderPdfFirstPagePreview({
        file,
        widthPx: THUMBNAIL_CARD_SIZE_PX * getDevicePixelRatio(),
        signal: controller.signal,
      }).then((rendered) =>
        controller.signal.aborted ? undefined : settle(file, rendered),
      ),
      "chat-draft-pdf-preview.render",
    );
    return () => controller.abort();
  }, [file, settle]);

  const current = preview?.file === file ? preview.preview : RENDERING;
  switch (current.type) {
    case "unavailable":
      return (
        <ChatAttachmentChip
          behavior={{ type: "draft", onRemove, onExpand }}
          item={item}
        />
      );
    case "rendering":
    case "rendered":
      return (
        <ChatThumbnailCard
          filename={item.filename}
          mimeType={item.mimeType}
          open={{ type: "none" }}
          remove={{
            label: t("common.remove"),
            onRemove: () => onRemove(item.id),
          }}
          thumbnail={
            current.type === "rendered"
              ? urlMediaSource(current.src)
              : undefined
          }
        />
      );
    default:
      current satisfies never;
      return panic(`Unhandled draft PDF preview: ${String(current)}`);
  }
};

type ChatDraftAttachmentChipsProps = {
  files: ChatDraftAttachment[];
  onRemove: (id: string) => void;
  onExpand: (id: string) => void;
};

export const ChatDraftAttachmentChips = ({
  files,
  onRemove,
  onExpand,
}: ChatDraftAttachmentChipsProps) => {
  if (files.length === 0) {
    return null;
  }

  // Images and PDFs show a picture of themselves; every other draft is a chip.
  const cardFiles: { item: DraftFileAttachment; kind: "image" | "pdf" }[] = [];
  const chipItems: ChatDraftAttachment[] = [];
  for (const item of files) {
    const kind =
      item.type === "file"
        ? documentFormat(item.mimeType, item.filename).kind
        : null;
    if (item.type === "file" && (kind === "image" || kind === "pdf")) {
      cardFiles.push({ item, kind });
    } else {
      chipItems.push(item);
    }
  }

  return (
    <div
      className={cn(
        "flex flex-col gap-2",
        cardFiles.length > 0 ? "px-3 pt-3" : "px-2 pt-2",
      )}
    >
      {cardFiles.length > 0 && (
        <div className="flex flex-wrap items-start gap-2">
          {cardFiles.map(({ item, kind }) =>
            kind === "image" ? (
              <ChatDraftImageAttachment
                file={item.file}
                filename={item.filename}
                key={item.id}
                mimeType={item.mimeType}
                onRemove={() => onRemove(item.id)}
              />
            ) : (
              <ChatDraftPdfAttachment
                item={item}
                key={item.id}
                onExpand={onExpand}
                onRemove={onRemove}
              />
            ),
          )}
        </div>
      )}
      {chipItems.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {chipItems.map((item) => (
            <ChatAttachmentChip
              behavior={{ type: "draft", onRemove, onExpand }}
              item={item}
              key={item.id}
            />
          ))}
        </div>
      )}
    </div>
  );
};

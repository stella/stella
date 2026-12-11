import { useState } from "react";
import type { ReactNode } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { documentFormat } from "@stll/api-contract/document-format";
import { thumbnailPlaceholderOf } from "@stll/api-contract/user-file-url";
import { Badge } from "@stll/ui/badge";
import { Button } from "@stll/ui/button";
import {
  Dialog,
  DIALOG_MOBILE_LAYOUT,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { useObjectUrl } from "@stll/ui/effects-dom";
import { XIcon } from "@stll/ui/icons";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@stll/ui/tooltip";
import { cn } from "@stll/ui/utils";

import { StoredFileLink } from "@/components/chat/attachment-chip";
import type { AttachmentChipOpen } from "@/components/chat/attachment-chip";
import { DocumentIcon } from "@/components/document-icon";

type ImagePreviewTriggerProps = {
  alt: string;
  children: ReactNode;
  className: string;
  fullSrc: string | undefined;
  tooltip?: ReactNode | undefined;
};

const ImagePreviewTrigger = ({
  alt,
  children,
  className,
  fullSrc,
  tooltip,
}: ImagePreviewTriggerProps) => {
  const t = useTranslations();
  const [open, setOpen] = useState(false);

  return (
    <>
      <Button
        aria-label={`${t("common.preview")}: ${alt}`}
        className={cn(
          className,
          fullSrc !== undefined ? "cursor-zoom-in" : "cursor-default",
        )}
        onClick={() => {
          if (fullSrc !== undefined) {
            setOpen(true);
          }
        }}
        tooltip={tooltip}
        variant="plain"
      >
        {children}
      </Button>
      {fullSrc !== undefined && (
        <Dialog onOpenChange={setOpen} open={open}>
          <DialogPopup
            className="max-w-4xl"
            mobileLayout={DIALOG_MOBILE_LAYOUT.centered}
          >
            <DialogTitle className="sr-only">{alt}</DialogTitle>
            <DialogPanel className="flex justify-center p-2">
              <img
                alt={alt}
                className="max-h-[min(70dvh,48rem)] w-full object-contain"
                decoding="async"
                src={fullSrc}
              />
            </DialogPanel>
          </DialogPopup>
        </Dialog>
      )}
    </>
  );
};

type ChatImageAttachmentProps = {
  alt: string;
  fullSrc: string;
  thumbnailSrc: string;
  thumbnailStyle?: React.CSSProperties | undefined;
};

export const ChatImageAttachment = ({
  alt,
  fullSrc,
  thumbnailSrc,
  thumbnailStyle,
}: ChatImageAttachmentProps) => (
  <ImagePreviewTrigger alt={alt} className="overflow-hidden" fullSrc={fullSrc}>
    <img
      alt={alt}
      className="border-border/80 max-h-32 rounded-xl border object-cover"
      decoding="async"
      height={128}
      src={thumbnailSrc}
      style={thumbnailStyle}
      width={128}
    />
  </ImagePreviewTrigger>
);

/** The card's edge; a preview drawn for it is this wide in CSS pixels. */
export const THUMBNAIL_CARD_SIZE_PX = 80;

/**
 * What activating a thumbnail card does: show the picture in place, or open
 * the file as its chip would.
 */
export type ThumbnailCardOpen =
  { type: "image_preview"; fullSrc: string | undefined } | AttachmentChipOpen;

const CARD_TRIGGER_CLASS = "block size-full overflow-hidden";

type ThumbnailCardTriggerProps = {
  children: ReactNode;
  filename: string;
  open: ThumbnailCardOpen;
};

const ThumbnailCardTrigger = ({
  children,
  filename,
  open,
}: ThumbnailCardTriggerProps) => {
  const tooltip = <bdi>{filename}</bdi>;
  switch (open.type) {
    case "image_preview":
      return (
        <ImagePreviewTrigger
          alt={filename}
          className={CARD_TRIGGER_CLASS}
          fullSrc={open.fullSrc}
          tooltip={tooltip}
        >
          {children}
        </ImagePreviewTrigger>
      );
    case "link":
      return (
        <Tooltip>
          <TooltipTrigger
            render={
              <StoredFileLink
                aria-label={filename}
                className={cn(
                  CARD_TRIGGER_CLASS,
                  "focus-visible:outline-ring rounded-xl focus-visible:outline-2",
                )}
                open={open}
              />
            }
          >
            {children}
          </TooltipTrigger>
          <TooltipPopup>{tooltip}</TooltipPopup>
        </Tooltip>
      );
    case "action":
      return (
        <Button
          aria-label={filename}
          className={CARD_TRIGGER_CLASS}
          onClick={open.onClick}
          tooltip={tooltip}
          variant="plain"
        >
          {children}
        </Button>
      );
    case "none":
      return (
        <Button
          aria-label={filename}
          className={cn(CARD_TRIGGER_CLASS, "cursor-default")}
          tooltip={tooltip}
          variant="plain"
        >
          {children}
        </Button>
      );
    default:
      open satisfies never;
      return panic(`Unhandled thumbnail card open: ${String(open)}`);
  }
};

type ChatThumbnailCardProps = {
  filename: string;
  mimeType: string;
  open: ThumbnailCardOpen;
  /** A blur of the thumbnail, drawn behind it while it loads. */
  placeholder?: string | undefined;
  /** What the card says of its file, such as that part was not scanned. */
  notice?: ReactNode;
  remove?:
    | {
        label: string;
        onRemove: () => void;
      }
    | undefined;
  thumbnailSrc: string | undefined;
};

/**
 * The card an attachment with a picture of itself is drawn as: an image, or
 * a document's first page cut from its top with the format's tag in the
 * corner. Without a picture it shows the file's icon.
 */
export const ChatThumbnailCard = ({
  filename,
  mimeType,
  open,
  placeholder,
  notice,
  remove,
  thumbnailSrc,
}: ChatThumbnailCardProps) => {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const { kind, label } = documentFormat(mimeType, filename);
  const blur = thumbnailPlaceholderOf(placeholder);
  const isImage = kind === "image";

  const visibleThumbnailSrc =
    thumbnailSrc !== undefined && failedSrc !== thumbnailSrc
      ? thumbnailSrc
      : undefined;
  // An image previews in place only once its picture shows.
  const triggerOpen: ThumbnailCardOpen =
    open.type === "image_preview" && visibleThumbnailSrc === undefined
      ? { type: "image_preview", fullSrc: undefined }
      : open;

  return (
    <div
      className="bg-muted/50 border-border/80 group relative size-20 shrink-0 overflow-hidden rounded-xl border"
      data-attachment-thumbnail-card={kind}
    >
      <ThumbnailCardTrigger filename={filename} open={triggerOpen}>
        {visibleThumbnailSrc !== undefined ? (
          <img
            alt={filename}
            className={cn(
              "size-full object-cover",
              isImage ? "object-center" : "object-top",
            )}
            decoding="async"
            height={THUMBNAIL_CARD_SIZE_PX}
            onError={() => setFailedSrc(visibleThumbnailSrc)}
            src={visibleThumbnailSrc}
            style={
              blur === null
                ? undefined
                : {
                    backgroundImage: `url("${blur}")`,
                    backgroundPosition: isImage ? "center" : "top",
                    backgroundSize: "cover",
                  }
            }
            width={THUMBNAIL_CARD_SIZE_PX}
          />
        ) : (
          <span className="flex size-full items-center justify-center">
            <DocumentIcon className="size-5" mimeType={mimeType} />
          </span>
        )}
      </ThumbnailCardTrigger>
      {!isImage && label !== undefined && visibleThumbnailSrc !== undefined && (
        <Badge
          className="bg-background/90 border-border/80 pointer-events-none absolute start-1 bottom-1 border shadow-xs"
          size="xs"
        >
          {label}
        </Badge>
      )}
      <span className="bg-background/90 absolute start-1 top-1 rounded-sm empty:hidden">
        {notice}
      </span>
      {remove !== undefined && (
        <Button
          aria-label={remove.label}
          className="absolute end-1 top-1 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
          onClick={remove.onRemove}
          size="icon-2xs"
          tooltip={remove.label}
          variant="secondary"
        >
          <XIcon aria-hidden="true" className="size-3" />
        </Button>
      )}
    </div>
  );
};

type ChatDraftImageAttachmentProps = {
  file: File;
  filename: string;
  mimeType: string;
  onRemove: () => void;
};

export const ChatDraftImageAttachment = ({
  file,
  filename,
  mimeType,
  onRemove,
}: ChatDraftImageAttachmentProps) => {
  const t = useTranslations();
  const previewSrc = useObjectUrl(file);

  return (
    <ChatThumbnailCard
      filename={filename}
      mimeType={mimeType}
      open={{ type: "image_preview", fullSrc: previewSrc }}
      remove={{ label: t("common.remove"), onRemove }}
      thumbnailSrc={previewSrc}
    />
  );
};

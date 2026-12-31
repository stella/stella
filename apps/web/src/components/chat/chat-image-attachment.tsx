import { useState } from "react";
import type { CSSProperties, ReactNode } from "react";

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
import { ImageIcon, XIcon } from "@stll/ui/icons";
import { Loader } from "@stll/ui/loader";
import { cn } from "@stll/ui/utils";

import { StoredFileLink } from "@/components/chat/attachment-chip";
import type { AttachmentChipOpen } from "@/components/chat/attachment-chip";
import { DocumentIcon } from "@/components/document-icon";
import {
  EAGER_MEDIA_LOADING,
  urlMediaSource,
  useMediaSource,
} from "@/lib/files/api-file-source";
import type { MediaSource, MediaView } from "@/lib/files/api-file-source";

/** The full picture in the open preview; its bytes load only once it opens. */
const PreviewImage = ({
  alt,
  source,
}: {
  alt: string;
  source: MediaSource;
}) => {
  const t = useTranslations();
  const view = useMediaSource(source, EAGER_MEDIA_LOADING);
  switch (view.status) {
    case "pending":
      return <Loader label={t("common.loading")} />;
    case "ready":
      return (
        <img
          alt={alt}
          className="max-h-[min(70dvh,48rem)] w-full object-contain"
          decoding="async"
          onError={view.onError}
          src={view.src}
        />
      );
    case "unavailable":
      return (
        <ImageIcon aria-label={alt} className="text-muted-foreground size-6" />
      );
    default:
      view satisfies never;
      return panic("Unhandled preview image view");
  }
};

type ImagePreviewTriggerProps = {
  alt: string;
  children: ReactNode;
  className: string;
  full: MediaSource | undefined;
  tooltip?: ReactNode | undefined;
};

const ImagePreviewTrigger = ({
  alt,
  children,
  className,
  full,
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
          full !== undefined ? "cursor-zoom-in" : "cursor-default",
        )}
        focusRing="inside"
        onClick={() => {
          if (full !== undefined) {
            setOpen(true);
          }
        }}
        tooltip={tooltip}
        variant="plain"
      >
        {children}
      </Button>
      {full !== undefined && (
        <Dialog onOpenChange={setOpen} open={open}>
          <DialogPopup
            className="max-w-4xl"
            mobileLayout={DIALOG_MOBILE_LAYOUT.centered}
          >
            <DialogTitle className="sr-only">{alt}</DialogTitle>
            <DialogPanel className="flex justify-center p-2">
              <PreviewImage alt={alt} source={full} />
            </DialogPanel>
          </DialogPopup>
        </Dialog>
      )}
    </>
  );
};

type ChatImageAttachmentProps = {
  alt: string;
  full: MediaSource;
  mimeType: string;
  thumbnail: MediaSource;
  thumbnailStyle?: React.CSSProperties | undefined;
};

const CHAT_IMAGE_SIZE_PX = 128;
const CHAT_IMAGE_CLASS = "border-border/80 max-h-32 rounded-xl border";

/** The thumbnail drawn in the preview trigger: the picture, or a box of its
 * size while its link is on its way (with the blur drawn in it), or the
 * file's icon when there is no picture. */
const ChatImageThumbnail = ({
  alt,
  mimeType,
  thumbnail,
  thumbnailStyle,
}: Omit<ChatImageAttachmentProps, "full">) => {
  const view = useMediaSource(thumbnail, EAGER_MEDIA_LOADING);
  switch (view.status) {
    case "ready":
      return (
        <img
          alt={alt}
          className={cn(CHAT_IMAGE_CLASS, "object-cover")}
          decoding="async"
          height={CHAT_IMAGE_SIZE_PX}
          onError={view.onError}
          src={view.src}
          style={thumbnailStyle}
          width={CHAT_IMAGE_SIZE_PX}
        />
      );
    case "pending":
    case "unavailable":
      return (
        <span
          aria-label={alt}
          className={cn(
            CHAT_IMAGE_CLASS,
            "text-muted-foreground flex size-32 items-center justify-center",
          )}
          role="img"
          style={view.status === "pending" ? thumbnailStyle : undefined}
        >
          {view.status === "unavailable" && (
            <DocumentIcon className="size-5" mimeType={mimeType} />
          )}
        </span>
      );
    default:
      view satisfies never;
      return panic("Unhandled chat image view");
  }
};

/** A sent image: its thumbnail opens the full picture, which loads on its
 * own, so a thumbnail that fails still leaves the picture to open. */
export const ChatImageAttachment = ({
  full,
  ...thumbnail
}: ChatImageAttachmentProps) => (
  <ImagePreviewTrigger
    alt={thumbnail.alt}
    className="overflow-hidden"
    full={full}
  >
    <ChatImageThumbnail {...thumbnail} />
  </ImagePreviewTrigger>
);

/** The card's edge; a preview drawn for it is this wide in CSS pixels. */
export const THUMBNAIL_CARD_SIZE_PX = 80;

/**
 * What activating a thumbnail card does: show the picture in place, or open
 * the file as its chip would.
 */
type ThumbnailCardOpen =
  { type: "image_preview"; full: MediaSource | undefined } | AttachmentChipOpen;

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
          full={open.full}
          tooltip={tooltip}
        >
          {children}
        </ImagePreviewTrigger>
      );
    case "link":
      return (
        <Button
          aria-label={filename}
          className={CARD_TRIGGER_CLASS}
          focusRing="inside"
          render={<StoredFileLink open={open} />}
          tooltip={tooltip}
          variant="plain"
        >
          {children}
        </Button>
      );
    case "action":
      return (
        <Button
          aria-label={filename}
          className={CARD_TRIGGER_CLASS}
          focusRing="inside"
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
          focusRing="inside"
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

type ThumbnailCardPictureProps = {
  blurStyle: CSSProperties | undefined;
  filename: string;
  isImage: boolean;
  mimeType: string;
  view: MediaView;
};

const ThumbnailCardPicture = ({
  blurStyle,
  filename,
  isImage,
  mimeType,
  view,
}: ThumbnailCardPictureProps) => {
  switch (view.status) {
    case "ready":
      return (
        <img
          alt={filename}
          className={cn(
            "size-full object-cover",
            isImage ? "object-center" : "object-top",
          )}
          decoding="async"
          height={THUMBNAIL_CARD_SIZE_PX}
          onError={view.onError}
          src={view.src}
          style={blurStyle}
          width={THUMBNAIL_CARD_SIZE_PX}
        />
      );
    // The blur holds the picture's place while its link is on its way.
    case "pending":
      return <span className="block size-full" style={blurStyle} />;
    case "unavailable":
      return (
        <span className="flex size-full items-center justify-center">
          <DocumentIcon className="size-5" mimeType={mimeType} />
        </span>
      );
    default:
      view satisfies never;
      return panic("Unhandled thumbnail card view");
  }
};

type ChatThumbnailCardProps = {
  filename: string;
  mimeType: string;
  open: ThumbnailCardOpen;
  /** A blur of the thumbnail, drawn behind it while it loads. */
  placeholder?: string | undefined;
  /** The picture of the file; without one the card shows the file's icon. */
  thumbnail: MediaSource | undefined;
  /** What the card says of its file, such as that part was not scanned. */
  notice?: ReactNode;
  remove?:
    | {
        label: string;
        onRemove: () => void;
      }
    | undefined;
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
  thumbnail,
}: ChatThumbnailCardProps) => {
  const view = useMediaSource(thumbnail, EAGER_MEDIA_LOADING);
  const { kind, label } = documentFormat(mimeType, filename);
  const blur = thumbnailPlaceholderOf(placeholder);
  const isImage = kind === "image";
  const blurStyle =
    blur === null
      ? undefined
      : {
          backgroundImage: `url("${blur}")`,
          backgroundPosition: isImage ? "center" : "top",
          backgroundSize: "cover",
        };

  // An image previews in place only once its picture shows.
  const triggerOpen: ThumbnailCardOpen =
    open.type === "image_preview" && view.status !== "ready"
      ? { type: "image_preview", full: undefined }
      : open;

  return (
    <div
      className="bg-muted-subtle border-border/80 group relative size-20 shrink-0 overflow-hidden rounded-xl border"
      data-attachment-thumbnail-card={kind}
    >
      <ThumbnailCardTrigger filename={filename} open={triggerOpen}>
        <ThumbnailCardPicture
          blurStyle={blurStyle}
          filename={filename}
          isImage={isImage}
          mimeType={mimeType}
          view={view}
        />
      </ThumbnailCardTrigger>
      {/* The tag names the format over its page, or over the page's blur
          while its link arrives; the file icon names it once there is none. */}
      {!isImage && label !== undefined && view.status !== "unavailable" && (
        <Badge
          className="pointer-events-none absolute start-1 bottom-1"
          size="xs"
          tone="media"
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
  const preview: MediaSource | undefined =
    previewSrc === undefined ? undefined : urlMediaSource(previewSrc);

  return (
    <ChatThumbnailCard
      filename={filename}
      mimeType={mimeType}
      open={{ type: "image_preview", full: preview }}
      remove={{ label: t("common.remove"), onRemove }}
      thumbnail={preview}
    />
  );
};

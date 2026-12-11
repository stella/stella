import { panic } from "better-result";

import { CHAT_FILE_TYPE_CONFIG } from "@stll/api-contract/chat-file-types";
import { userFileIdFromUrl } from "@stll/api-contract/user-file-url";

/**
 * The ThumbHash blur the server stores beside a thumbnail, rendered as a PNG
 * data URL (`apps/api/src/lib/files/image-derivative.ts`), as the web checks
 * it. Anything else is never drawn.
 */
const PLACEHOLDER_PATTERN = /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/u;

/**
 * Whether a sent file has a preview to show instead of its chip: the
 * thumbnail the server made of it, and the blur shown until it loads.
 */
export type AttachmentPreview =
  | { readonly type: "none" }
  | {
      readonly type: "thumbnail";
      readonly fileId: string;
      readonly placeholder: string;
    };

export const NO_ATTACHMENT_PREVIEW: AttachmentPreview = { type: "none" };

/**
 * The preview a stored file part has. The server stores a placeholder only
 * beside a thumbnail it made, so the placeholder marks that one exists,
 * whatever the file's type.
 */
export const attachmentPreviewOf = ({
  placeholder,
  url,
}: {
  readonly placeholder: unknown;
  /** The part's `stella://file::` address; anything else names no file. */
  readonly url: string | undefined;
}): AttachmentPreview => {
  const fileId = url === undefined ? null : userFileIdFromUrl(url);
  return fileId !== null &&
    typeof placeholder === "string" &&
    PLACEHOLDER_PATTERN.test(placeholder)
    ? { type: "thumbnail", fileId, placeholder }
    : NO_ATTACHMENT_PREVIEW;
};

/**
 * The file's type as its preview names it in a corner ("PDF"), from the
 * extension chat knows it by; none for an image, which shows what it is.
 */
export const previewBadge = (mimeType: string): string | null => {
  if (mimeType.startsWith("image/")) {
    return null;
  }
  const extension = CHAT_FILE_TYPE_CONFIG.find(
    (type) => type.mimeType === mimeType,
  )?.extensions.at(0);
  return extension === undefined
    ? null
    : extension.replace(/^\./u, "").toUpperCase();
};

/** How a sent file shows: its preview card, or its chip. */
export type AttachmentLook =
  | { readonly type: "chip" }
  | {
      readonly type: "card";
      readonly fileId: string;
      readonly placeholder: string;
      readonly badge: string | null;
    };

/**
 * A sent file with a thumbnail shows it as a card; one without, or whose
 * thumbnail did not load, keeps its chip.
 */
export const attachmentLook = ({
  failed,
  file: { mimeType, preview },
}: {
  /** The thumbnail, or the token to load it with, could not be had. */
  readonly failed: boolean;
  readonly file: {
    readonly mimeType: string;
    readonly preview: AttachmentPreview;
  };
}): AttachmentLook => {
  if (failed) {
    return { type: "chip" };
  }
  switch (preview.type) {
    case "none":
      return { type: "chip" };
    case "thumbnail":
      return {
        type: "card",
        fileId: preview.fileId,
        placeholder: preview.placeholder,
        badge: previewBadge(mimeType),
      };
    default:
      preview satisfies never;
      return panic("Unhandled attachment preview");
  }
};

type Size = { readonly width: number; readonly height: number };

/**
 * How a loaded image fills a card: a page taller than the card shows its top,
 * where a document starts, at the card's width; anything else fills the card
 * from its centre.
 */
export type PreviewFit =
  | { readonly type: "top"; readonly aspectRatio: number }
  | { readonly type: "cover" };

export const previewFit = ({
  frame,
  image,
}: {
  readonly frame: Size;
  readonly image: Size;
}): PreviewFit =>
  image.width > 0 &&
  image.height > 0 &&
  image.width * frame.height < frame.width * image.height
    ? { type: "top", aspectRatio: image.width / image.height }
    : { type: "cover" };

import { CHAT_FILE_TYPE_CONFIG } from "@stll/api-contract/chat-file-types";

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
 * A stored file with a thumbnail shows it as a card; one without, or whose
 * thumbnail did not load, keeps its chip.
 */
export const attachmentLook = ({
  failed,
  file: { fileId, mimeType, placeholder },
}: {
  /** The thumbnail, or the link to it, could not be had. */
  readonly failed: boolean;
  readonly file: {
    readonly fileId: string | null;
    readonly mimeType: string;
    readonly placeholder: string | null;
  };
}): AttachmentLook =>
  failed || fileId === null || placeholder === null
    ? { type: "chip" }
    : { type: "card", fileId, placeholder, badge: previewBadge(mimeType) };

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

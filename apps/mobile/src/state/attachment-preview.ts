import { CHAT_FILE_TYPE_CONFIG } from "@stll/api-contract/chat-file-types";

/**
 * The ThumbHash blur the server stores beside a thumbnail, rendered as a PNG
 * data URL (`apps/api/src/lib/files/image-derivative.ts`), as the web checks
 * it. Anything else is never drawn.
 */
const PLACEHOLDER_PATTERN = /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/u;

/**
 * The blur a stored file part carries, when it is the server's; null for none
 * or for anything else. The server stores one only beside a thumbnail it
 * made, so it marks that one exists, whatever the file's type.
 */
export const thumbnailPlaceholderOf = (placeholder: unknown): string | null =>
  typeof placeholder === "string" && PLACEHOLDER_PATTERN.test(placeholder)
    ? placeholder
    : null;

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

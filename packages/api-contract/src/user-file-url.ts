export const USER_FILE_URL_PREFIX = "stella://file::";

/**
 * The ThumbHash blur the server stores beside a file's thumbnail, rendered
 * as a PNG data URL (`apps/api/src/lib/files/image-derivative.ts`). A client
 * draws only a value of this shape, so nothing else reaches a CSS `url()` or
 * an image source.
 */
const THUMBNAIL_PLACEHOLDER_PATTERN =
  /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/u;

/** The placeholder when it has the server's shape; null for none or else. */
export const thumbnailPlaceholderOf = (placeholder: unknown): string | null =>
  typeof placeholder === "string" &&
  THUMBNAIL_PLACEHOLDER_PATTERN.test(placeholder)
    ? placeholder
    : null;

/** The user-file id a `stella://file::` URL names, or null for any other URL. */
export const userFileIdFromUrl = (url: string): string | null => {
  if (!url.startsWith(USER_FILE_URL_PREFIX)) {
    return null;
  }
  const id = url.slice(USER_FILE_URL_PREFIX.length);
  return id.length > 0 ? id : null;
};

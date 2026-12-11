import * as v from "valibot";

import { apiDateTimeSchema } from "./api-date";

export const USER_FILE_URL_PREFIX = "stella://file::";

/** The user-file id a `stella://file::` URL names, or null for any other URL. */
export const userFileIdFromUrl = (url: string): string | null => {
  if (!url.startsWith(USER_FILE_URL_PREFIX)) {
    return null;
  }
  const id = url.slice(USER_FILE_URL_PREFIX.length);
  return id.length > 0 ? id : null;
};

/**
 * How a chat file's `content` or `thumbnail` route answers (`?delivery=`):
 * `redirect`, the default, sends a 302 to the short-lived storage link, for
 * an `<img src>` or a link a browser follows with its cookie; `link` answers
 * that link as JSON, for a client that signs its request with a bearer token
 * and must not send it on to storage.
 */
export const USER_FILE_DELIVERY = {
  redirect: "redirect",
  link: "link",
} as const;

export type UserFileDelivery =
  (typeof USER_FILE_DELIVERY)[keyof typeof USER_FILE_DELIVERY];

export const userFileDeliveryQuerySchema = v.object({
  delivery: v.optional(
    v.picklist(Object.values(USER_FILE_DELIVERY)),
    USER_FILE_DELIVERY.redirect,
  ),
});

/** A `link` delivery: the storage link and when it stops working. */
export const userFileLinkSchema = v.object({
  url: v.pipe(v.string(), v.url()),
  expiresAt: apiDateTimeSchema,
});

export type UserFileLink = v.InferOutput<typeof userFileLinkSchema>;

import * as v from "valibot";

import { apiDateTimeSchema } from "./api-date";
import { buildVersionedApiUrl } from "./api-version";

/** The link for one grant token. */
export const fileDeliveryLink = (baseUrl: string, token: string): string =>
  buildVersionedApiUrl(baseUrl, `/file-content/delivery/${token}`);

/**
 * How a route that serves stored bytes answers (`?delivery=`): `redirect`,
 * the default, sends a 302 to the short-lived storage link, for a request
 * the browser makes with the API's cookie; `link` answers that link as JSON,
 * for a client whose request cannot carry the cookie onward (a bearer token
 * that must not follow a redirect to storage, or a page on another origin
 * whose image requests the browser sends without credentials).
 */
export const LINK_DELIVERY = {
  redirect: "redirect",
  link: "link",
} as const;

export type LinkDelivery = (typeof LINK_DELIVERY)[keyof typeof LINK_DELIVERY];

export const linkDeliveryQuerySchema = v.object({
  delivery: v.optional(
    v.picklist(Object.values(LINK_DELIVERY)),
    LINK_DELIVERY.redirect,
  ),
});

/** A `link` delivery: the storage link and when it stops working. */
export const storageLinkSchema = v.object({
  url: v.pipe(v.string(), v.url()),
  expiresAt: apiDateTimeSchema,
});

export type StorageLink = v.InferOutput<typeof storageLinkSchema>;

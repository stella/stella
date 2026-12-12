import { panic } from "better-result";

import {
  LINK_DELIVERY,
  type LinkDelivery,
  type StorageLink,
} from "@stll/api-contract/storage-link";

import { CACHE_CONTROL_HEADER, PRIVATE_CACHE_CONTROL } from "@/api/http/cache";
import type { IssuedDownloadLink } from "@/api/lib/s3-presign";

/**
 * The answer a route serving stored bytes gives for its signed storage link:
 * a 302 to it, never cached, or the link as JSON for a client that cannot
 * follow the redirect with its credentials.
 */
export const deliverStorageLink = (
  delivery: LinkDelivery,
  { url, expiresAt }: IssuedDownloadLink,
): Response | StorageLink => {
  switch (delivery) {
    case LINK_DELIVERY.redirect:
      return new Response(null, {
        status: 302,
        headers: {
          Location: url,
          [CACHE_CONTROL_HEADER]: PRIVATE_CACHE_CONTROL,
        },
      });
    case LINK_DELIVERY.link:
      return {
        url,
        expiresAt: expiresAt.toString({ smallestUnit: "millisecond" }),
      };
    default:
      delivery satisfies never;
      return panic("Unhandled storage link delivery");
  }
};

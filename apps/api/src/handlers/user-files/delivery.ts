import { panic } from "better-result";

import {
  USER_FILE_DELIVERY,
  type UserFileDelivery,
  type UserFileLink,
} from "@stll/api-contract/user-file-url";

import type { IssuedDownloadLink } from "@/api/lib/s3-presign";

/**
 * The answer a chat file route gives for its signed storage link: a 302 to
 * it, or the link as JSON for a client whose bearer token must not follow a
 * redirect to storage.
 */
export const deliverUserFile = (
  delivery: UserFileDelivery,
  { url, expiresAt }: IssuedDownloadLink,
): Response | UserFileLink => {
  switch (delivery) {
    case USER_FILE_DELIVERY.redirect:
      return Response.redirect(url, 302);
    case USER_FILE_DELIVERY.link:
      return {
        url,
        expiresAt: expiresAt.toString({ smallestUnit: "millisecond" }),
      };
    default:
      delivery satisfies never;
      return panic("Unhandled user file delivery");
  }
};

import { panic } from "better-result";

import {
  USER_FILE_DELIVERY,
  type UserFileDelivery,
  type UserFileLink,
} from "@stll/api-contract/user-file-url";
import { Temporal } from "@stll/time";

import { MAX_PRESIGNED_DOWNLOAD_URL_TTL_SECONDS } from "@/api/lib/s3-presign";

/**
 * When a link signed from now on stops working, stated before signing so the
 * link outlives it.
 */
export const userFileLinkExpiry = (): Temporal.Instant =>
  Temporal.Now.instant().add({
    seconds: MAX_PRESIGNED_DOWNLOAD_URL_TTL_SECONDS,
  });

/**
 * The answer a chat file route gives for its signed storage link: a 302 to
 * it, or the link as JSON for a client whose bearer token must not follow a
 * redirect to storage.
 */
export const deliverUserFile = ({
  delivery,
  expiresAt,
  url,
}: {
  readonly delivery: UserFileDelivery;
  readonly expiresAt: Temporal.Instant;
  readonly url: string;
}): Response | UserFileLink => {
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

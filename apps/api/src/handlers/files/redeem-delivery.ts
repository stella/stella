import { Result } from "better-result";
import * as v from "valibot";

import { CACHE_CONTROL_HEADER, PRIVATE_CACHE_CONTROL } from "@/api/http/cache";
import type { TokenHandlerConfig, VerifyCaller } from "@/api/lib/api-handlers";
import { ACCOUNT_ACCESS, createSafeTokenHandler } from "@/api/lib/api-handlers";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  deliveryGrantParam,
  redeemFileDeliveryLink,
} from "@/api/lib/file-delivery/grant";
import { markContentDeliveryIntent } from "@/api/lib/files/content-delivery";

const config = {
  effect: "unverified",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.sandbox,
  contentDelivery: {
    type: "public",
    reason:
      "Redeems an expiring encrypted grant issued for an authorized storage download.",
  },
  mcp: { type: "internal", reason: "upload_mechanics" },
  params: v.strictObject({ grant: deliveryGrantParam }),
} satisfies TokenHandlerConfig;

const verifyDeliveryGrant: VerifyCaller<string> = ({ params }) => {
  const url = redeemFileDeliveryLink(params["grant"] ?? "");
  return url === null
    ? Result.err(
        new HandlerError({
          status: 404,
          code: "not_found",
          message: "File delivery grant not found.",
        }),
      )
    : Result.ok(url);
};

export const redeemDeliveryEndpoint = createSafeTokenHandler(
  config,
  verifyDeliveryGrant,
  async function* ({ caller }) {
    markContentDeliveryIntent();
    const response = yield* Result.try({
      try: () =>
        new Response(null, {
          status: 302,
          headers: {
            Location: caller,
            [CACHE_CONTROL_HEADER]: PRIVATE_CACHE_CONTROL,
            "Referrer-Policy": "no-referrer",
          },
        }),
      catch: () =>
        new HandlerError({
          status: 500,
          message: "File link could not be redeemed.",
        }),
    });
    return Result.ok(response);
  },
);

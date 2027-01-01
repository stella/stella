import type { BetterAuthPlugin } from "better-auth";
import { APIError } from "better-auth/api";
import type { createAuthMiddleware } from "better-auth/api";

import { SIGN_IN_LAPSED } from "@stll/api-contract/oauth-refresh-refusal";

import { OAUTH_TOKEN_OBSERVATION } from "@/api/lib/auth/oauth-token-refusal";
import type { OAuthTokenRefusalReason } from "@/api/lib/auth/oauth-token-refusal";
import { isRecord } from "@/api/lib/type-guards";

/**
 * The refusals of a refresh that nobody decided. Only the holder of a token
 * this server issued reaches them: removing a member, disconnecting a device
 * and deleting an account delete the token, which is then unknown. A client
 * that revokes its own token keeps the row, which later reads as expired;
 * that client has signed out and cleaned up by then.
 */
const LAPSED_REASONS = [
  "expired",
  "rotated_outside_replay",
] as const satisfies readonly OAuthTokenRefusalReason[];

/**
 * Tells a client whose sign-in ran out by itself so, beside the
 * `invalid_grant` every refused refresh gets. The phone keeps unsent work on
 * that answer alone.
 */
export const createLapsedSignInAnswerPlugin = (
  middleware: typeof createAuthMiddleware,
) =>
  ({
    id: "stella-lapsed-sign-in-answer",
    hooks: {
      after: [
        {
          matcher: ({ path }) => path === "/oauth2/token",
          handler: middleware(async (ctx) => {
            const { returned } = ctx.context;
            const observed: unknown = Reflect.get(
              ctx.context,
              OAUTH_TOKEN_OBSERVATION,
            );
            if (
              returned instanceof APIError &&
              returned.body?.["error"] === "invalid_grant" &&
              isRecord(observed) &&
              LAPSED_REASONS.some((reason) => reason === observed["reason"])
            ) {
              return await Promise.resolve(
                new APIError(
                  returned.status,
                  { ...returned.body, stella_refusal: SIGN_IN_LAPSED },
                  returned.headers,
                ),
              );
            }
            return undefined;
          }),
        },
      ],
    },
  }) satisfies BetterAuthPlugin;

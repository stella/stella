import type { BetterAuthPlugin } from "better-auth";
import { APIError } from "better-auth/api";
import type { createAuthMiddleware } from "better-auth/api";
import { Result } from "better-result";
import * as v from "valibot";

import { SIGN_IN_LAPSED } from "@stll/api-contract/oauth-refresh-refusal";

import { OAUTH_TOKEN_OBSERVATION } from "@/api/lib/auth/oauth-token-refusal";
import type { OAuthTokenRefusalReason } from "@/api/lib/auth/oauth-token-refusal";

/**
 * The refusals of a refresh that time alone explains. Only the holder of a
 * token this server issued reaches them: removing a member, disconnecting a
 * device, signing out and deleting an account delete the token, which is
 * then unknown.
 */
const LAPSED_REASONS = [
  "expired",
  "rotated_outside_replay",
] as const satisfies readonly OAuthTokenRefusalReason[];

/** What the provider saw of the token it refused, with the grant it stood for. */
const lapsedSchema = v.object({
  reason: v.picklist(LAPSED_REASONS),
  clientId: v.string(),
  grant: v.object({
    userId: v.string(),
    referenceId: v.string(),
    sessionId: v.nullable(v.string()),
    scopes: v.array(v.string()),
  }),
});

/** The person, organization, session and client a refused token stood for. */
export type LapsedGrant = v.InferOutput<typeof lapsedSchema>["grant"] & {
  clientId: string;
};

/**
 * Tells a client whose sign-in ran out by itself so, beside the
 * `invalid_grant` every refused refresh gets. The phone keeps unsent work on
 * that answer alone, so it is given only while the person is still let in
 * (`admits`): an old token may also be that of somebody refused meanwhile.
 */
export const createLapsedSignInAnswerPlugin = (
  middleware: typeof createAuthMiddleware,
  admits: (grant: LapsedGrant) => Promise<boolean>,
) =>
  ({
    id: "stella-lapsed-sign-in-answer",
    hooks: {
      after: [
        {
          matcher: ({ path }) => path === "/oauth2/token",
          handler: middleware(async (ctx) => {
            const { returned } = ctx.context;
            if (
              !(returned instanceof APIError) ||
              returned.body?.["error"] !== "invalid_grant"
            ) {
              return undefined;
            }
            const lapsed = v.safeParse(
              lapsedSchema,
              Reflect.get(ctx.context, OAUTH_TOKEN_OBSERVATION),
            );
            if (!lapsed.success) {
              return undefined;
            }
            const { clientId, grant } = lapsed.output;
            const admitted = await Result.tryPromise(
              async () => await admits({ ...grant, clientId }),
            );
            // Not known is not admitted.
            if (!admitted.unwrapOr(false)) {
              return undefined;
            }
            return new APIError(
              returned.status,
              { ...returned.body, stella_refusal: SIGN_IN_LAPSED },
              returned.headers,
            );
          }),
        },
      ],
    },
  }) satisfies BetterAuthPlugin;

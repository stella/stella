import { Result } from "better-result";
import * as v from "valibot";

import {
  type LegalResolveResponse,
  legalResolveResponseSchema,
} from "@stll/api-contract/legal-resolve";

import type { TokenHandlerConfig, VerifyCaller } from "@/api/lib/api-handlers";
import { ACCOUNT_ACCESS } from "@/api/lib/api-handlers";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { tPublicLawCountry } from "@/api/lib/legal-search/public-law-country";

import type { authorizeLegalResolveRequest } from "./authorization";

type LegalResolveAuthorization = Awaited<
  ReturnType<typeof authorizeLegalResolveRequest>
>;

export type GetLegalResolveAuthorization = (
  request: Request,
) => Promise<LegalResolveAuthorization>;

type LegalResolveRefusal = Exclude<
  LegalResolveAuthorization,
  { status: 200 }
>["body"]["error"];

/** Told the answer a resolve request produced, so the route can audit its outcome. */
export type LegalResolveResolved = (
  request: Request,
  response: LegalResolveResponse,
) => void;

/** What a verified legal resolve credential proves: the caller and its admitted read. */
export type LegalResolveCaller = Pick<
  Extract<LegalResolveAuthorization, { status: 200 }>,
  "admission" | "session"
>;

const legalResolveResponses = {
  200: legalResolveResponseSchema,
  401: v.object({ error: v.literal("unauthorized") }),
  403: v.variant("error", [
    v.object({ error: v.literal("missing_scope") }),
    v.object({ error: v.literal("run_ended"), message: v.string() }),
  ]),
  429: v.union([v.string(), v.object({ error: v.literal("rate_limited") })]),
  503: v.object({ error: v.literal("access_unavailable") }),
};

export const legalResolveBaseConfig = {
  effect: "read",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.sandbox,
  contentDelivery: {
    type: "none",
    reason: "Returns public-law protocol responses to an authorized client.",
  },
  mcp: { type: "internal", reason: "auth_plumbing" },
  params: v.object({ country: tPublicLawCountry }),
  response: legalResolveResponses,
} satisfies TokenHandlerConfig;

/**
 * These messages never reach the client: the declared response schema keeps
 * only the OAuth-style `error`. A run that ended carries its own message, which
 * does, because it tells the caller not to call again.
 */
const REFUSAL_MESSAGES: Readonly<
  Record<Exclude<LegalResolveRefusal, "run_ended">, string>
> = {
  unauthorized: "Unauthorized",
  missing_scope: "Missing scope",
  access_unavailable: "Access unavailable",
  rate_limited: "Too many requests with this API key. Try again shortly.",
};

/** A legal resolve route's caller: the bearer credential, verified once per request. */
export const verifyLegalResolveCaller =
  (
    getAuthorization: GetLegalResolveAuthorization,
  ): VerifyCaller<LegalResolveCaller> =>
  async ({ request }) => {
    const authorization = await getAuthorization(request);
    if (authorization.status !== 200) {
      const message =
        authorization.body.error === "run_ended"
          ? authorization.body.message
          : REFUSAL_MESSAGES[authorization.body.error];
      if (authorization.status === 429) {
        return Result.err(
          new HandlerError({
            status: 429,
            code: "rate_limited",
            message,
            error: authorization.body.error,
            retryable: true,
            ...(authorization.retryAfterMs === undefined
              ? {}
              : { retryAfterMs: authorization.retryAfterMs }),
          }),
        );
      }
      return Result.err(
        authorization.status === 503
          ? new HandlerError({
              status: 503,
              code: "access_unavailable",
              message,
              error: authorization.body.error,
            })
          : new HandlerError({
              status: authorization.status,
              message,
              error: authorization.body.error,
            }),
      );
    }
    return Result.ok({
      admission: authorization.admission,
      session: authorization.session,
    });
  };

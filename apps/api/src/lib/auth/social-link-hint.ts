import {
  createAuthEndpoint,
  createAuthMiddleware,
} from "@better-auth/core/api";
import type { BetterAuthPlugin, Verification } from "better-auth";
import type { getOAuthState } from "better-auth/api";
import { panic, Result } from "better-result";
import * as v from "valibot";

import {
  AUTH_EMAIL_CONFIRMATION_REQUIRED_ERROR_CODE,
  AUTH_SOCIAL_PROVIDER_IDS,
} from "@stll/auth-model";
import { Temporal } from "@stll/time";

import { CACHE_CONTROL_HEADER, PRIVATE_CACHE_CONTROL } from "@/api/http/cache";
import {
  readProviderProof,
  rememberProviderProof,
} from "@/api/lib/auth/address-proof";
import { hashSessionToken } from "@/api/lib/auth/session-token";
import { normalizeEmail } from "@/api/lib/email/normalized-email";
import { isRecord } from "@/api/lib/type-guards";

const HINT_LIFETIME_MS = 10 * 60 * 1000;
const HINT_COOKIE = "social_link_hint";
const providerSchema = v.picklist(AUTH_SOCIAL_PROVIDER_IDS);
const hintSchema = v.strictObject({
  // The provider the existing account signs in with; null when the sign-in
  // found no account and the address is confirmed by code first.
  method: v.nullable(providerSchema),
  provider: providerSchema,
  attempt: v.string(),
  expiresAt: v.number(),
});
type Hint = v.InferOutput<typeof hintSchema>;

export const socialLinkHintIdentifier = (value: string) =>
  `social-link-hint:${hashSessionToken(value)}`;

type HintPair = Pick<Hint, "method" | "provider">;
type CallbackProvider = v.SafeParseResult<typeof providerSchema>;
type FindAccountOwner = (email: string) => Promise<{
  accounts: readonly { providerId: string }[];
} | null>;

/**
 * Which identity a failed social sign-in suggests connecting, and how the
 * person proves the address first. An unlinked identity is suggested only
 * when its provider confirmed the address, beside the method the existing
 * account signs in with; one that would start an account from an address its
 * provider does not confirm is suggested after an emailed code.
 */
const hintPair = async (
  error:
    "account_not_linked" | typeof AUTH_EMAIL_CONFIRMATION_REQUIRED_ERROR_CODE,
  callbackProvider: CallbackProvider,
  findAccountOwner: FindAccountOwner,
): Promise<HintPair | null> => {
  switch (error) {
    case AUTH_EMAIL_CONFIRMATION_REQUIRED_ERROR_CODE:
      return callbackProvider.success
        ? { method: null, provider: callbackProvider.output }
        : null;
    case "account_not_linked": {
      const proof = await readProviderProof();
      const provider = v.safeParse(providerSchema, proof?.providerId);
      if (!proof || !provider.success) {
        return null;
      }
      const existing = await findAccountOwner(proof.email);
      const method = existing?.accounts
        .map((account) => v.safeParse(providerSchema, account.providerId))
        .find((parsed) => parsed.success);
      return method?.success
        ? { method: method.output, provider: provider.output }
        : null;
    }
    default:
      error satisfies never;
      return panic(`Unhandled social link hint error: ${String(error)}`);
  }
};

export const createSocialLinkHintPlugin = (
  readOAuthState: typeof getOAuthState,
) =>
  ({
    id: "social-link-hint",
    endpoints: {
      consumeSocialLinkHint: createAuthEndpoint(
        "/social-link-hint",
        { method: "POST" },
        async (ctx) => {
          const cookie = ctx.context.createAuthCookie(HINT_COOKIE);
          const value = await ctx.getSignedCookie(
            cookie.name,
            ctx.context.secret,
          );
          ctx.setCookie(cookie.name, "", { ...cookie.attributes, maxAge: 0 });
          ctx.setHeader(CACHE_CONTROL_HEADER, PRIVATE_CACHE_CONTROL);
          const generic = { method: null, provider: null };
          if (typeof value !== "string") {
            return ctx.json(generic);
          }
          const decoded = Result.try((): unknown => JSON.parse(value));
          if (Result.isError(decoded)) {
            return ctx.json(generic);
          }
          const parsed = v.safeParse(hintSchema, decoded.value);
          if (
            !parsed.success ||
            parsed.output.expiresAt <= Temporal.Now.instant().epochMilliseconds
          ) {
            return ctx.json(generic);
          }
          const consumed = await ctx.context.adapter.consumeOne<Verification>({
            model: "verification",
            where: [
              { field: "identifier", value: socialLinkHintIdentifier(value) },
              { field: "expiresAt", operator: "gt", value: new Date() },
            ],
          });
          if (!consumed) {
            return ctx.json(generic);
          }
          return ctx.json({
            method: parsed.output.method,
            provider: parsed.output.provider,
          });
        },
      ),
    },
    hooks: {
      before: [
        {
          matcher: (ctx) =>
            ctx.path === "/callback/:id" && ctx.method === "GET",
          handler: createAuthMiddleware(async (ctx) => {
            // Clone providers on this request's context: neither the wrapper nor
            // the proof can be observed by another concurrent OAuth callback.
            ctx.context.socialProviders = ctx.context.socialProviders.map(
              (provider) => ({
                ...provider,
                getUserInfo: async (tokens) => {
                  const result = await provider.getUserInfo(tokens);
                  if (
                    result?.user.emailVerified === true &&
                    typeof result.user.email === "string"
                  ) {
                    await rememberProviderProof({
                      email: normalizeEmail(result.user.email),
                      providerId: provider.id,
                    });
                  }
                  return result;
                },
              }),
            );
            await Promise.resolve();
          }),
        },
      ],
      after: [
        {
          matcher: (ctx) =>
            ctx.path === "/callback/:id" && ctx.method === "GET",
          handler: createAuthMiddleware(async (ctx) => {
            const returned: unknown = ctx.context.returned;
            const headers = isRecord(returned)
              ? returned["headers"]
              : undefined;
            const location =
              headers instanceof Headers ? headers.get("location") : null;
            const error = location
              ? new URL(location, ctx.context.baseURL).searchParams.get("error")
              : null;
            if (
              error !== "account_not_linked" &&
              error !== AUTH_EMAIL_CONFIRMATION_REQUIRED_ERROR_CODE
            ) {
              return;
            }
            const state = await readOAuthState();
            // getOAuthState is populated only after Better Auth checks and
            // consumes the callback's state cookie.
            const query: unknown = ctx.query;
            const attempt = isRecord(query) ? query["state"] : undefined;
            if (
              !state ||
              state.link ||
              state.expiresAt <= Temporal.Now.instant().epochMilliseconds ||
              typeof attempt !== "string"
            ) {
              return;
            }
            const pair = await hintPair(
              error,
              v.safeParse(providerSchema, ctx.params?.["id"]),
              async (email) =>
                await ctx.context.internalAdapter.findUserByEmail(email, {
                  includeAccounts: true,
                }),
            );
            if (pair === null) {
              return;
            }
            const hint = {
              ...pair,
              attempt: hashSessionToken(attempt),
              expiresAt:
                Temporal.Now.instant().epochMilliseconds + HINT_LIFETIME_MS,
            } satisfies Hint;
            const value = JSON.stringify(hint);
            await ctx.context.internalAdapter.createVerificationValue({
              identifier: socialLinkHintIdentifier(value),
              value: "",
              expiresAt: new Date(hint.expiresAt),
            });
            const cookie = ctx.context.createAuthCookie(HINT_COOKIE, {
              maxAge: HINT_LIFETIME_MS / 1000,
            });
            await ctx.setSignedCookie(
              cookie.name,
              value,
              ctx.context.secret,
              cookie.attributes,
            );
          }),
        },
      ],
    },
  }) satisfies BetterAuthPlugin;

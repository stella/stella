import { createAuthEndpoint } from "@better-auth/core/api";
import { BASE_ERROR_CODES } from "@better-auth/core/error";
import type { AuthContext, BetterAuthPlugin } from "better-auth";
import {
  APIError,
  createAuthMiddleware,
  getAuthoritativeSessionFromCtx,
  isAPIError,
} from "better-auth/api";
import { Result } from "better-result";
import * as v from "valibot";

import { AUTH_SIGN_IN_CODE_UNAVAILABLE_ERROR_CODE } from "@stll/auth-model";

import {
  checkReviewAccountAccess,
  isReviewAccountBodyEmailPath,
  isReviewAccountEmail,
  isSignInCodeRequest,
  readReviewAccountOrganizationTargets,
  resolveReviewAccountBodyEmailOperation,
  resolveReviewAccountSessionOperation,
  REVIEW_ACCOUNT_OPERATION,
  REVIEW_ACCOUNT_REFUSAL_MESSAGE,
} from "@/api/lib/auth/review-account-policy";
import type {
  ReviewAccountConfig,
  ReviewAccountOperation,
} from "@/api/lib/auth/review-account-policy";
import {
  findReviewAccountTokenRedemption,
  isReviewAccountTokenRedemptionPath,
} from "@/api/lib/auth/review-account-token-subjects";
import type { SafeId } from "@/api/lib/branded-types";
import { ACCOUNT_ATTEMPT_RATE_LIMITS } from "@/api/lib/rate-limit/budget-config";
import {
  type createAccountAttemptBudget,
  isAccountAttemptReservation,
} from "@/api/lib/rate-limit/otp-account-budget";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { isRecord } from "@/api/lib/type-guards";

const SIGN_IN_EMAIL_PATH = "/sign-in/email";
const GET_SESSION_PATH = "/get-session";
const API_KEY_CREATE_PATH = "/api-key/create";
const BUDGET_CONTEXT_KEY = "reviewAccountSignInBudgetKey";
/** Failed password sign-ins one account may make in one window. */
export const REVIEW_ACCOUNT_SIGN_IN_BUDGET =
  ACCOUNT_ATTEMPT_RATE_LIMITS.password;

type SignInBudget = ReturnType<typeof createAccountAttemptBudget>;

type ReviewAccountPluginOptions = {
  config: ReviewAccountConfig;
  checkAccess?: typeof checkReviewAccountAccess;
  id?: string;
  /**
   * Self-hosted local password sign-in stays open to every account; without
   * it, only the review account may sign in with a password.
   */
  localPasswordEnabled: boolean;
  /** Per-account failure budget; absent when auth rate limits are off. */
  signInBudget?: SignInBudget | undefined;
  authorizeSession?: (session: {
    id: string;
    userId: string;
  }) => Promise<boolean>;
};

export const requireReviewAccountAccess = (
  access: ReturnType<typeof checkReviewAccountAccess>,
): void => {
  if (Result.isError(access)) {
    throw new APIError("FORBIDDEN", {
      code: "account_access_unavailable",
      message: access.error.message,
    });
  }
};

/**
 * Paths whose signed-in account this plugin resolves: those that perform a
 * review-account operation, plus the OAuth and organization endpoints, where
 * the session must still be pinned to the review organization.
 */
const sessionCheckedOperation = ({
  path,
  method,
}: {
  path: string;
  method: string | undefined;
}): ReviewAccountOperation | "session-only" | null => {
  const operation = resolveReviewAccountSessionOperation({ path, method });
  if (operation !== null) {
    return operation;
  }
  if (path.startsWith("/oauth2/")) {
    return REVIEW_ACCOUNT_OPERATION.mcp;
  }
  return path.startsWith("/organization/") ? "session-only" : null;
};

/** Refuses a request naming any organization but the review account's own. */
const requireNamedOrganizations = async ({
  adapter,
  body,
  config,
  email,
  path,
  query,
  checkAccess,
}: {
  checkAccess: typeof checkReviewAccountAccess;
  adapter: Pick<AuthContext["adapter"], "findOne">;
  body: unknown;
  config: ReviewAccountConfig;
  email: string;
  path: string;
  query: unknown;
}) => {
  const targets = readReviewAccountOrganizationTargets({ path, body, query });
  const slugTargets = await Promise.all(
    targets.slugs.map(
      async (slug) =>
        (
          await adapter.findOne<{ id: string }>({
            model: "organization",
            where: [{ field: "slug", value: slug }],
          })
        )?.id ?? null,
    ),
  );
  for (const organizationId of [...targets.ids, ...slugTargets]) {
    requireReviewAccountAccess(
      checkAccess({
        email,
        config,
        operation: REVIEW_ACCOUNT_OPERATION.session,
        organizationId,
      }),
    );
  }
};

/** Checks endpoints that name the account by an `email` in the body. */
const createBodyEmailHook = ({
  config,
  checkAccess,
  localPasswordEnabled,
}: {
  config: ReviewAccountConfig;
  checkAccess: typeof checkReviewAccountAccess;
  localPasswordEnabled: boolean;
}) =>
  createAuthMiddleware(async (ctx) => {
    const body: unknown = ctx.body;
    const email = isRecord(body) ? body["email"] : undefined;
    const otpType = isRecord(body) ? body["type"] : undefined;
    // The account's mailbox is not its holder's: a code sent there strands
    // whoever asked, so the page is told to ask for the password. With local
    // passwords on, that form is already shown.
    if (
      !localPasswordEnabled &&
      typeof email === "string" &&
      isSignInCodeRequest({ path: ctx.path, otpType }) &&
      isReviewAccountEmail({ email, config })
    ) {
      throw new APIError("CONFLICT", {
        code: AUTH_SIGN_IN_CODE_UNAVAILABLE_ERROR_CODE,
        message: "This account signs in with a password.",
      });
    }
    const operation = resolveReviewAccountBodyEmailOperation({
      path: ctx.path,
      otpType,
    });
    if (typeof email === "string" && operation !== null) {
      requireReviewAccountAccess(checkAccess({ email, config, operation }));
    }
    await Promise.resolve();
    return undefined;
  });

const CREDENTIAL_PROVIDER_ID = "credential";

/** Server-only: the operator command's one way to create the review account. */
export const REVIEW_ACCOUNT_CREATE_USER_PATH = "/review-account/create-user";

/**
 * Creates the review account inside a Better Auth endpoint context, so the
 * configured user validation runs on it like on every other creation. Server
 * only: it is callable through `auth.api`, never over HTTP.
 */
export const createReviewAccountUserPlugin = (config: ReviewAccountConfig) =>
  ({
    id: "review-account-provisioning",
    endpoints: {
      // A path, so the user hook can recognise this creation, and
      // SERVER_ONLY, so the HTTP router never registers it.
      createReviewAccountUser: createAuthEndpoint(
        REVIEW_ACCOUNT_CREATE_USER_PATH,
        {
          method: "POST",
          body: v.object({
            email: v.pipe(v.string(), v.maxLength(320), v.email()),
          }),
          metadata: { SERVER_ONLY: true },
        },
        async ({ body, context }) => {
          if (!isReviewAccountEmail({ email: body.email, config })) {
            throw new APIError("FORBIDDEN", {
              code: "account_access_unavailable",
              message: REVIEW_ACCOUNT_REFUSAL_MESSAGE,
            });
          }
          return await context.internalAdapter.createUser(
            { email: body.email, name: "Reviewer", emailVerified: true },
            { method: "admin" },
          );
        },
      ),
    },
  }) satisfies BetterAuthPlugin;

/**
 * Database-layer rules for the review account, covering every path that
 * writes the rows (explicit linking, implicit linking on a social sign-in
 * with a matching verified email, sign-up): no identity but its password
 * credential is ever attached to it, and no request creates it; only the
 * operator command does, outside any request.
 */
const refuseReviewOrganizationWrite = () => {
  throw new APIError("FORBIDDEN", {
    code: "account_access_unavailable",
    message: REVIEW_ACCOUNT_REFUSAL_MESSAGE,
  });
};

export const createReviewAccountDatabaseHooks = (
  config: ReviewAccountConfig,
  {
    findUserEmail,
  }: {
    /** Reads a user's address on any path, with or without a request. */
    findUserEmail: (userId: SafeId<"user">) => Promise<string | undefined>;
  },
) => ({
  // The review organization holds the review account alone, whatever path
  // writes the membership (an invitation issued before it was configured,
  // an administrator's add-member, a direct adapter write).
  memberCreateBefore: async (member: {
    organizationId: string;
    userId: string;
  }): Promise<undefined> => {
    if (
      config.organizationId === undefined ||
      member.organizationId !== config.organizationId
    ) {
      return undefined;
    }
    const email = await findUserEmail(brandPersistedUserId(member.userId));
    if (email === undefined || !isReviewAccountEmail({ email, config })) {
      refuseReviewOrganizationWrite();
    }
    return undefined;
  },
  // Nobody is invited into the review organization.
  invitationCreateBefore: async (invitation: {
    organizationId: string;
  }): Promise<undefined> => {
    await Promise.resolve();
    if (
      config.organizationId !== undefined &&
      invitation.organizationId === config.organizationId
    ) {
      refuseReviewOrganizationWrite();
    }
    return undefined;
  },
  accountCreateBefore: async (
    account: { userId: string; providerId: string },
    // Absent outside a request (the operator command), where it is allowed.
    context:
      { context: Pick<AuthContext, "internalAdapter"> } | null | undefined,
  ): Promise<undefined> => {
    if (
      config.email === undefined ||
      account.providerId === CREDENTIAL_PROVIDER_ID ||
      context === null ||
      context === undefined
    ) {
      return undefined;
    }
    const owner = await context.context.internalAdapter.findUserById(
      account.userId,
    );
    if (owner) {
      requireReviewAccountAccess(
        checkReviewAccountAccess({
          email: owner.email,
          config,
          operation: REVIEW_ACCOUNT_OPERATION.linkIdentity,
        }),
      );
    }
    return undefined;
  },
  userCreateBefore: async (
    user: { email: string },
    context: unknown,
  ): Promise<undefined> => {
    await Promise.resolve();
    // Only the operator command creates the account, through the server-only
    // endpoint below; no HTTP request can reach that path.
    const inRequest =
      context !== null &&
      context !== undefined &&
      !(
        isRecord(context) && context["path"] === REVIEW_ACCOUNT_CREATE_USER_PATH
      );
    if (inRequest && isReviewAccountEmail({ email: user.email, config })) {
      throw new APIError("FORBIDDEN", {
        code: "account_access_unavailable",
        message: REVIEW_ACCOUNT_REFUSAL_MESSAGE,
      });
    }
    return undefined;
  },
});

/**
 * The same membership and invitation rules as organization plugin hooks: the
 * plugin writes memberships and invitations through its own adapter calls,
 * which the database hooks do not see.
 */
export const createReviewOrganizationHooks = (
  databaseHooks: ReturnType<typeof createReviewAccountDatabaseHooks>,
) => ({
  beforeAcceptInvitation: async ({
    organization,
    user,
  }: {
    organization: { id: string };
    user: { id: string };
  }) => {
    await databaseHooks.memberCreateBefore({
      organizationId: organization.id,
      userId: user.id,
    });
  },
  beforeAddMember: async ({
    organization,
    user,
  }: {
    organization: { id: string };
    user: { id: string };
  }) => {
    await databaseHooks.memberCreateBefore({
      organizationId: organization.id,
      userId: user.id,
    });
  },
  beforeCreateInvitation: async ({
    organization,
  }: {
    organization: { id: string };
  }) => {
    await databaseHooks.invitationCreateBefore({
      organizationId: organization.id,
    });
  },
});

const createAccountTokenRedemptionHook = ({
  config,
  checkAccess = checkReviewAccountAccess,
}: Pick<ReviewAccountPluginOptions, "config" | "checkAccess">) =>
  createAuthMiddleware(async (ctx) => {
    const resolve = findReviewAccountTokenRedemption(ctx.path);
    const subjects =
      resolve === undefined
        ? []
        : await resolve({
            body: ctx.body,
            query: ctx.query,
            internalAdapter: ctx.context.internalAdapter,
          });
    for (const { email, operation } of subjects) {
      requireReviewAccountAccess(checkAccess({ email, config, operation }));
    }
    return undefined;
  });

export const createReviewAccountPlugin = ({
  authorizeSession,
  config,
  checkAccess = checkReviewAccountAccess,
  id = "restricted-review-account",
  localPasswordEnabled,
  signInBudget,
}: ReviewAccountPluginOptions) => {
  const configured = config.email !== undefined;
  return {
    id,
    hooks: {
      before: [
        {
          // Password sign-in: only the review account, unless local password
          // sign-in is on for everyone.
          matcher: ({ path }) => configured && path === SIGN_IN_EMAIL_PATH,
          handler: createAuthMiddleware(async (ctx) => {
            const body: unknown = ctx.body;
            const email = isRecord(body) ? body["email"] : undefined;
            if (typeof email === "string") {
              requireReviewAccountAccess(
                checkAccess({
                  email,
                  config,
                  operation: REVIEW_ACCOUNT_OPERATION.passwordSignIn,
                }),
              );
            }
            if (
              typeof email === "string" &&
              isReviewAccountEmail({ email, config })
            ) {
              if (!signInBudget) {
                return undefined;
              }
              const reservation = await signInBudget.reserve(email);
              if (Result.isError(reservation)) {
                return await Promise.reject(reservation.error);
              }
              // Better Auth deep-merges a before-hook's `context` into the
              // endpoint context (api/dispatch.mjs, `defuReplaceArrays`), so
              // the inner `context` lands on the auth context the after-hook
              // reads as `ctx.context`.
              return {
                context: {
                  context: { [BUDGET_CONTEXT_KEY]: reservation.value },
                },
              };
            }
            if (localPasswordEnabled) {
              return undefined;
            }
            // The same work and the same answer as an account without a
            // password, so the refusal says nothing about the address.
            const password = isRecord(body) ? body["password"] : undefined;
            if (
              typeof password === "string" &&
              password.length <= ctx.context.password.config.maxPasswordLength
            ) {
              await ctx.context.password.hash(password);
            }
            throw APIError.from(
              "UNAUTHORIZED",
              BASE_ERROR_CODES.INVALID_EMAIL_OR_PASSWORD,
            );
          }),
        },
        {
          // Endpoints redeeming a token or stored state that names an account
          // check that account before taking effect, whenever the token was
          // issued.
          matcher: ({ path }) =>
            configured &&
            path !== undefined &&
            isReviewAccountTokenRedemptionPath(path),
          handler: createAccountTokenRedemptionHook({ config, checkAccess }),
        },
        {
          // Recovery and sign-up name the account by email, not by session.
          matcher: ({ path }) =>
            configured &&
            path !== undefined &&
            isReviewAccountBodyEmailPath(path),
          handler: createBodyEmailHook({
            config,
            checkAccess,
            localPasswordEnabled,
          }),
        },
        {
          matcher: ({ path }) =>
            configured &&
            path !== undefined &&
            sessionCheckedOperation({ path, method: undefined }) !== null,
          handler: createAuthMiddleware(async (ctx) => {
            const path = ctx.path;
            const operation = sessionCheckedOperation({
              path,
              method: ctx.method,
            });
            if (operation === null) {
              return undefined;
            }
            // Server-side key creation names its owner in the body.
            const body: unknown = ctx.body;
            const requestedUserId = isRecord(body) ? body["userId"] : undefined;
            if (
              path === API_KEY_CREATE_PATH &&
              typeof requestedUserId === "string"
            ) {
              const owner =
                await ctx.context.internalAdapter.findUserById(requestedUserId);
              if (!owner) {
                throw new APIError("UNAUTHORIZED", { message: "Unauthorized" });
              }
              requireReviewAccountAccess(
                checkAccess({
                  email: owner.email,
                  config,
                  operation: REVIEW_ACCOUNT_OPERATION.createApiKey,
                }),
              );
            }
            const resolved = await getAuthoritativeSessionFromCtx(ctx);
            if (!resolved) {
              return undefined;
            }
            requireReviewAccountAccess(
              checkAccess({
                email: resolved.user.email,
                config,
                operation: REVIEW_ACCOUNT_OPERATION.session,
                organizationId: resolved.session["activeOrganizationId"],
              }),
            );
            // Every organization the request names, not only the session's.
            await requireNamedOrganizations({
              checkAccess,
              adapter: ctx.context.adapter,
              body: ctx.body,
              config,
              email: resolved.user.email,
              path,
              query: ctx.query,
            });
            if (operation === "session-only") {
              return undefined;
            }
            requireReviewAccountAccess(
              checkAccess({
                email: resolved.user.email,
                config,
                operation,
              }),
            );
            return undefined;
          }),
        },
      ],
      after: [
        {
          matcher: ({ path }) => configured && path === SIGN_IN_EMAIL_PATH,
          handler: createAuthMiddleware(async (ctx) => {
            const keys: unknown = Reflect.get(ctx.context, BUDGET_CONTEXT_KEY);
            if (!isAccountAttemptReservation(keys) || !signInBudget) {
              return undefined;
            }
            await signInBudget.complete(
              keys,
              !isAPIError(ctx.context.returned),
            );
            return undefined;
          }),
        },
        {
          // A session outside the review organization does not resolve.
          matcher: ({ path }) => configured && path === GET_SESSION_PATH,
          handler: createAuthMiddleware(async (ctx) => {
            const resolved = ctx.context.session;
            if (!resolved) {
              return undefined;
            }
            const access = checkAccess({
              config,
              email: resolved.user.email,
              operation: REVIEW_ACCOUNT_OPERATION.session,
              organizationId: resolved.session["activeOrganizationId"],
            });
            if (
              Result.isOk(access) &&
              (!authorizeSession ||
                (await authorizeSession({
                  id: resolved.session.id,
                  userId: resolved.session.userId,
                })))
            ) {
              return undefined;
            }
            ctx.context.session = null;
            return await ctx.json(null);
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin;
};

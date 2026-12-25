import type { GenericEndpointContext } from "@better-auth/core";
import { getCurrentDBAdapterAsyncLocalStorage } from "@better-auth/core/context";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { setSessionCookie } from "better-auth/cookies";
import { Result, TaggedError } from "better-result";

import { AUTH_DATABASE_ADAPTER_OPTIONS } from "@/api/lib/auth-adapter-options";
import type { createWebHandoffService } from "@/api/lib/auth/mcp-web-handoff";
import { webHandoffFailure } from "@/api/lib/auth/mcp-web-handoff";
import { requireAuthRetention } from "@/api/lib/auth/registration-adapter";

class HandoffCompletionError extends TaggedError("HandoffCompletionError")<{
  message: string;
}> {}

type AuthDatabaseStorage = Awaited<
  ReturnType<typeof getCurrentDBAdapterAsyncLocalStorage>
>;
type AuthDatabaseContext = NonNullable<
  ReturnType<AuthDatabaseStorage["getStore"]>
>;

/**
 * Better Auth work on a transaction its caller commits. Better Auth queues the
 * hooks that follow a write; the caller runs them after its commit, because
 * they read and reference the written rows on other connections.
 */
export const createHandoffAuthTransaction = () => {
  const pendingHooks: AuthDatabaseContext["pendingHooks"] = [];
  return {
    run: async <T>(
      adapter: AuthDatabaseContext["adapter"],
      work: () => Promise<T>,
    ) => {
      // A repeated transaction attempt queues its own hooks.
      pendingHooks.length = 0;
      const storage = await getCurrentDBAdapterAsyncLocalStorage();
      return await storage.run(
        { adapter, pendingHooks, isTransactionActive: true },
        work,
      );
    },
    runCommittedHooks: async () => {
      for (const hook of pendingHooks) {
        await (typeof hook === "function" ? hook() : hook.run());
      }
    },
  };
};

type WebHandoffService = ReturnType<typeof createWebHandoffService>;
type HandoffSessionCompletionOptions = {
  authTransaction: ReturnType<typeof createHandoffAuthTransaction>;
  ctx: GenericEndpointContext;
  completionContext: Parameters<
    Parameters<WebHandoffService["consume"]>[0]["complete"]
  >[0];
  existing: GenericEndpointContext["context"]["session"];
  originalSession: GenericEndpointContext["context"]["newSession"];
  now: () => Date;
  textSessionMaxSeconds: () => number;
};

export const completeHandoffSession = async ({
  authTransaction,
  ctx,
  completionContext,
  existing,
  originalSession,
  now,
  textSessionMaxSeconds,
}: HandoffSessionCompletionOptions) => {
  // The internal adapter keeps its hooks while every session write uses this transaction.
  requireAuthRetention({ model: "session" });
  const adapter = drizzleAdapter(completionContext.transaction, {
    ...AUTH_DATABASE_ADAPTER_OPTIONS,
    transaction: false,
  })(ctx.context.options);
  const completion = await Result.tryPromise({
    try: async () =>
      await authTransaction.run(adapter, async () => {
        if (
          existing?.user.id === completionContext.userId &&
          existing.session["originConsentId"] === null
        ) {
          const updated = await ctx.context.internalAdapter.updateSession(
            existing.session.token,
            { activeOrganizationId: completionContext.organizationId },
          );
          if (!updated) {
            return Result.err(
              new HandoffCompletionError({
                message: "Session could not be updated.",
              }),
            );
          }
          await setSessionCookie(ctx, {
            session: updated,
            user: existing.user,
          });
          // Refreshing an existing cookie is not a new-device sign-in.
          ctx.context.setNewSession(originalSession);
          return Result.ok(updated.id);
        }
        const account = await ctx.context.internalAdapter.findUserById(
          completionContext.userId,
        );
        if (!account) {
          return Result.err(
            new HandoffCompletionError({ message: "Account is unavailable." }),
          );
        }
        const absoluteDeadline =
          completionContext.handoff.kind === "text"
            ? new Date(now().getTime() + textSessionMaxSeconds() * 1000)
            : null;
        const created = await ctx.context.internalAdapter.createSession(
          completionContext.userId,
          false,
          {
            activeOrganizationId: completionContext.organizationId,
            originConsentId: completionContext.consentId,
            handoffAbsoluteExpiresAt: absoluteDeadline,
            lastSeenAt: now(),
            ...(absoluteDeadline ? { expiresAt: absoluteDeadline } : {}),
          },
          // Better Auth otherwise replaces expiresAt with its default lifetime.
          true,
        );
        // Replacing a handoff session transfers ownership and lifetime to this consent.
        if (existing && existing.session["originConsentId"] !== null) {
          await ctx.context.internalAdapter.deleteSession(
            existing.session.token,
          );
        }
        await setSessionCookie(ctx, { session: created, user: account });
        return Result.ok(created.id);
      }),
    catch: webHandoffFailure(
      "complete_session",
      "Web handoff session could not be completed.",
    ),
  });
  return Result.isOk(completion) ? completion.value : completion;
};

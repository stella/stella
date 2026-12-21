import { hashKey, useQueryClient } from "@tanstack/react-query";
import type { QueryKey } from "@tanstack/react-query";

import type { HandlerExceptionScope } from "@stll/errors";
import { stellaToast } from "@stll/ui/toast";

import { useAnalytics } from "@/lib/analytics/provider";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { isUnconfirmedWriteError } from "@/lib/errors/api";
import { readQueryResult } from "@/lib/errors/query-result";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentMutation } from "@/lib/idempotency/use-idempotent-mutation";
import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";
import { checkSettingsOrganization } from "@/lib/organization/settings-write";

type SuccessToast = { title: string; description?: string };

// When `description` is set the shown text is derived from the thrown error via
// `userErrorFromThrown`, falling back to `description`; when it is omitted the
// toast is title-only.
type ErrorToast = { title: string; description?: string };

type UseSettingsMutationOptions<TVariables, TData> = {
  exceptionScope:
    HandlerExceptionScope | ((variables: TVariables) => HandlerExceptionScope);
  mutationFn: (
    variables: TVariables,
    request: IdempotentRequest,
  ) => Promise<TData>;
  /** Key to invalidate once the write may have applied. */
  invalidate: QueryKey;
  /**
   * Whether to invalidate once the write may have applied (default: success or
   * a lost reply) or on every settle. Use `"settled"` for optimistic reorders
   * that must refetch even after a refusal.
   */
  invalidateOn?: "success" | "settled";
  successToast?: SuccessToast;
  errorToast?: ErrorToast;
  /** Extra success side effect, e.g. clearing an input. */
  onSuccess?: (data: TData, variables: TVariables) => void;
  /** Extra error side effect, e.g. reverting an optimistic draft. */
  onError?: (error: unknown, variables: TVariables) => void;
};

/** Scope id shared by every settings write that invalidates `key`. */
const settingsMutationScopeId = (key: QueryKey): string =>
  `settings:${hashKey(key)}`;

/**
 * Shared plumbing for organization-settings mutations: always captures the
 * error (telemetry) and invalidates the affected query, and optionally shows a
 * success/error toast. Each card supplies its mutation fn, invalidation key, and
 * toast copy; the helper owns the identical `captureError + invalidate + toast`
 * boilerplate and makes the missing-`onError` class structurally impossible.
 *
 * Writes to the same settings resource (same `invalidate` key) share one
 * mutation scope, so they reach the server strictly in submission order and
 * the latest submitted value is the one persisted last. A write submitted
 * while an earlier one is in flight waits (paused, `isPending`) until the
 * earlier one settles, whether it succeeded or failed.
 *
 * Settings requests carry no organization id; the server applies them to the
 * session's active organization when they arrive. Every write therefore
 * re-reads the server's active organization right before it is sent and is
 * refused with `SettingsOrganizationChangedError` (error toast, `onError`)
 * when that is no longer the organization it was submitted for.
 */
export const useSettingsMutation = <TVariables = void, TData = unknown>(
  options: UseSettingsMutationOptions<TVariables, TData>,
) => {
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const { activeOrganizationId } = useAuthenticatedUser();

  const invalidate = async () =>
    await queryClient.invalidateQueries({ queryKey: options.invalidate });

  // Fire-and-forget: awaiting invalidation here would keep the mutation
  // `isPending` until the refetch resolves, delaying the success toast and
  // re-enabling of the triggering control. The `.catch` on the same line
  // keeps this out of the detached-promise ratchet and routes a failed
  // refetch to telemetry instead of an unhandled rejection.
  const scopeFor = (variables: TVariables) =>
    typeof options.exceptionScope === "function"
      ? options.exceptionScope(variables)
      : options.exceptionScope;
  const captureRefreshFailure = (error: unknown, variables: TVariables) =>
    analytics.captureError(error, {
      fingerprintKey: "useSettingsMutation.invalidateInBackground:failure",
      scope: scopeFor(variables),
    });
  const invalidateInBackground = (variables: TVariables): void => {
    invalidate().catch((error: unknown) =>
      captureRefreshFailure(error, variables),
    );
  };

  const invalidatesOnSettle = options.invalidateOn === "settled";

  return useIdempotentMutation({
    idempotencyScope: activeOrganizationId,
    scope: { id: settingsMutationScopeId(options.invalidate) },
    mutationFn: async (variables: TVariables, request) => {
      // A changed organization rejects before the write is sent.
      readQueryResult(await checkSettingsOrganization(activeOrganizationId));
      return await options.mutationFn(variables, request);
    },
    onSuccess: (data, variables) => {
      if (options.successToast) {
        stellaToast.add({
          title: options.successToast.title,
          ...(options.successToast.description
            ? { description: options.successToast.description }
            : {}),
          type: "success",
        });
      }
      options.onSuccess?.(data, variables);
    },
    onSettled: async (_data, error, variables) => {
      if (error !== null && isUnconfirmedWriteError(error)) {
        // Only the read-back tells whether the write applied, so the control
        // stays pending until then. An edit made earlier could not be told
        // apart from the value that was submitted.
        await invalidate().catch((refreshError: unknown) =>
          captureRefreshFailure(refreshError, variables),
        );
        return;
      }
      if (invalidatesOnSettle || error === null) {
        invalidateInBackground(variables);
      }
    },
    onError: (error, variables) => {
      analytics.captureError(error, {
        fingerprintKey: "useSettingsMutation:failure",
        scope: scopeFor(variables),
      });
      if (options.errorToast) {
        notifyUserError(error, options.errorToast.title, {
          ...(options.errorToast.description
            ? {
                description: userErrorFromThrown(
                  error,
                  options.errorToast.description,
                ),
              }
            : {}),
        });
      }
      options.onError?.(error, variables);
    },
  });
};

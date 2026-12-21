import { hashKey, useQueryClient } from "@tanstack/react-query";
import type { QueryKey } from "@tanstack/react-query";
import { Result, UnhandledException } from "better-result";

import type { HandlerExceptionScope } from "@stll/errors";
import { stellaToast } from "@stll/ui/toast";

import { getCoreTranslator } from "@/i18n/translator";
import { useAnalytics } from "@/lib/analytics/provider";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { readQueryResult } from "@/lib/errors/query-result";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import {
  MutationPreparationError,
  useIdempotentMutation,
} from "@/lib/idempotency/use-idempotent-mutation";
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
  successToast?: SuccessToast;
  errorToast?: ErrorToast;
  /** Extra success side effect, e.g. clearing an input. */
  onSuccess?: (data: TData, variables: TVariables) => void;
  /** Extra error side effect, e.g. reverting an optimistic draft. */
  onError?: (error: unknown, variables: TVariables) => void;
} & (
  | {
      /** Declared writes refresh on success. Use this key for ordering and recovery. */
      declaredWriteScope: QueryKey;
      invalidate?: never;
      invalidateOn?: never;
    }
  | {
      declaredWriteScope?: never;
      invalidate: QueryKey;
      /** Optimistic reorders must refetch even after an error. */
      invalidateOn?: "success" | "settled";
    }
);

const settingsMutationScopeId = (key: QueryKey): string =>
  `settings:${hashKey(key)}`;

/**
 * Writes to the same settings resource share one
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

  const scopeFor = (variables: TVariables) =>
    typeof options.exceptionScope === "function"
      ? options.exceptionScope(variables)
      : options.exceptionScope;
  const invalidateInBackground = (variables: TVariables): void => {
    const queryKey = options.declaredWriteScope ?? options.invalidate;
    // A background refetch must not delay the toast or keep the form locked.
    queryClient.invalidateQueries({ queryKey }).catch((error: unknown) =>
      analytics.captureError(error, {
        fingerprintKey: "useSettingsMutation.invalidateInBackground:failure",
        scope: scopeFor(variables),
      }),
    );
  };

  const mutation = useIdempotentMutation({
    idempotencyScope: activeOrganizationId,
    scope: {
      id: settingsMutationScopeId(
        options.declaredWriteScope ?? options.invalidate,
      ),
    },
    mutationFn: async (variables: TVariables, request) => {
      const result = await Result.tryPromise({
        try: async () => {
          readQueryResult(
            await checkSettingsOrganization(activeOrganizationId),
          );
          return await options.mutationFn(variables, request);
        },
        // The cache and local notices share one object identity for each rejection.
        catch: (cause) =>
          cause instanceof Error ? cause : new UnhandledException({ cause }),
      });
      return readQueryResult(result);
    },
    failureScope: scopeFor,
    onSuccess: (data, variables) => {
      if (options.invalidate !== undefined) {
        invalidateInBackground(variables);
      }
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
    onError: (error, variables) => {
      if (
        options.declaredWriteScope !== undefined ||
        options.invalidateOn === "settled"
      ) {
        invalidateInBackground(variables);
      }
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
      } else if (MutationPreparationError.is(error)) {
        notifyUserError(error, getCoreTranslator()("errors.actionFailed"));
      }
      options.onError?.(error, variables);
    },
  });

  return {
    ...mutation,
    // Blocking forms await settlement. The mutation cache owns the refusal.
    submit: async (variables: TVariables) =>
      await Result.tryPromise(
        async () => await mutation.mutateAsync(variables),
      ),
  };
};

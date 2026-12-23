import type { HandlerExceptionScope } from "@stll/errors";
import { stellaToast } from "@stll/ui/toast";

import { useAnalytics } from "@/lib/analytics/provider";
import { reportErrorOnce } from "@/lib/analytics/reported-error";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { readQueryResult } from "@/lib/errors/query-result";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError, REPORTS_OWN_FAILURE } from "@/lib/errors/user-toast";
import { useIdempotentMutation } from "@/lib/idempotency/use-idempotent-mutation";
import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";
import { checkSettingsOrganization } from "@/lib/organization/settings-write";
import type { SettingsSaveOrder } from "@/routes/_protected.settings/organization/-hooks/settings-save-order.logic";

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
  /** The settings this write changes; its writes are sent one at a time. */
  saveOrder: SettingsSaveOrder;
  successToast?: SuccessToast;
  errorToast?: ErrorToast;
  /** Extra success side effect, e.g. clearing an input. */
  onSuccess?: (data: TData, variables: TVariables) => void;
  /** Extra error side effect, e.g. reverting an optimistic draft. */
  onError?: (error: unknown, variables: TVariables) => void;
};

/**
 * Shared plumbing for organization-settings mutations: captures each error
 * once (telemetry), under the calling card's scope, and optionally shows a
 * success/error toast. Each card supplies its mutation fn, save order and toast
 * copy; the helper owns the identical `captureError + toast` boilerplate and
 * makes the missing-`onError` class structurally impossible.
 *
 * It refreshes nothing: `mutationFn` declares what it changes through
 * `resourceMutation`, which refreshes the readers after a success or a lost
 * reply, without holding back the toast or the control.
 *
 * Writes with the same `saveOrder` share one mutation scope, so they reach the
 * server strictly in submission order and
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
  const { activeOrganizationId } = useAuthenticatedUser();

  const scopeFor = (variables: TVariables) =>
    typeof options.exceptionScope === "function"
      ? options.exceptionScope(variables)
      : options.exceptionScope;

  return useIdempotentMutation({
    idempotencyScope: activeOrganizationId,
    scope: { id: options.saveOrder },
    meta: REPORTS_OWN_FAILURE,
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
    onError: (error, variables) => {
      reportErrorOnce(error, (cause) =>
        analytics.captureError(cause, {
          fingerprintKey: "useSettingsMutation:failure",
          scope: scopeFor(variables),
        }),
      );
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

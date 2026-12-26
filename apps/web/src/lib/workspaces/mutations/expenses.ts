import { useQueryClient } from "@tanstack/react-query";
import type { QueryKey } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { BILLING_STATUS } from "@stll/api-contract";
import type { ExpenseCategory } from "@stll/api-contract";

import { quickEntryRefusalKey } from "@/components/quick-entry.logic";
import { getCoreTranslator } from "@/i18n/translator";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import {
  isRecordChanged,
  isVersionConflict,
  unwrapApiResponse,
} from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentMutation } from "@/lib/idempotency/use-idempotent-mutation";
import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";
import type { NonEmptyPatch } from "@/lib/mutation-command";
import { expensesQueryRoot } from "@/lib/resource-query-roots.logic";
import { toSafeId } from "@/lib/safe-id";
import {
  resourceMutation,
  useResourceMutation,
} from "@/lib/workspace-realtime";

/** Sent together: an amount in minor units belongs to its currency. */
type ExpenseMoney = { amount: number; currency: string };

type CreateExpenseVars = {
  workspaceId: string;
  matterId: string;
  dateIncurred: string;
  timezoneId: string;
  money: ExpenseMoney;
  category: ExpenseCategory;
  description: string;
  invoiceDescription?: string | null;
  billable?: boolean;
  markup?: number;
};

/** `sharedSubmission` is the key of the shared flight the write runs in. */
export const useCreateExpense = (sharedSubmission?: QueryKey) => {
  const t = useTranslations();
  const analytics = useAnalytics();

  const queryClient = useQueryClient();
  const create = resourceMutation({
    mutation: "createExpense",
    queryClient,
    mutationFn: async (
      { workspaceId, money, ...body }: CreateExpenseVars,
      request: IdempotentRequest,
    ) => {
      const response = await api
        .expenses({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .put(
          {
            ...body,
            ...money,
            matterId: toSafeId<"entity">(body.matterId),
          },
          request,
        );

      return unwrapApiResponse(response);
    },
  });
  return useIdempotentMutation({
    sharedSubmission,
    mutationFn: async (variables: CreateExpenseVars, request) =>
      await create(variables, request),
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useCreateExpense:failure",
        scope: { type: "handler", handlerId: "useCreateExpense:failure" },
      });
      notifyUserError(error, t(quickEntryRefusalKey(error)));
    },
  });
};

/**
 * What a write on a recorded expense says about the one the person saw. The
 * server refuses the write when it has changed since; the caller, which knows
 * what was asked for, says so once the new values are read.
 */
export type SeenExpense = {
  id: string;
  updatedAt: string | null;
};

const useRefreshChangedExpenses = () => {
  const queryClient = useQueryClient();
  return async (workspaceId: string) =>
    await queryClient.invalidateQueries({
      queryKey: expensesQueryRoot(workspaceId),
    });
};

type UpdateExpenseVars = {
  workspaceId: string;
  seen: SeenExpense;
} & NonEmptyPatch<{
  dateIncurred: string;
  money: ExpenseMoney;
  category: ExpenseCategory;
  description: string;
  invoiceDescription: string | null;
  billable: boolean;
  markup: number;
  matterId: string;
  status: "draft" | "approved";
}>;

export const useUpdateExpense = () => {
  const analytics = useAnalytics();
  const refreshChanged = useRefreshChangedExpenses();

  return useResourceMutation({
    resource: { mutation: "updateExpense" },
    mutationFn: async ({ workspaceId, ...body }: UpdateExpenseVars) => {
      const { matterId, seen, money, ...restBody } = body;
      const response = await api
        .expenses({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .patch({
          ...restBody,
          ...money,
          id: toSafeId<"expense">(seen.id),
          expectedUpdatedAt: seen.updatedAt,
          ...(matterId !== undefined && {
            matterId: toSafeId<"entity">(matterId),
          }),
        });

      return unwrapApiResponse(response);
    },
    onError: async (error, { workspaceId }) => {
      if (isRecordChanged(error)) {
        await refreshChanged(workspaceId);
        return;
      }
      analytics.captureError(error, {
        fingerprintKey: "useUpdateExpense:failure",
        scope: { type: "handler", handlerId: "useUpdateExpense:failure" },
      });
      notifyUserError(error, getCoreTranslator()("errors.actionFailed"));
    },
  });
};

type DeleteExpenseVars = {
  workspaceId: string;
  seen: SeenExpense;
};

/** Deletes a draft; one approved meanwhile is refused, never written off. */
export const useDeleteExpense = () => {
  const analytics = useAnalytics();
  const refreshChanged = useRefreshChangedExpenses();

  return useResourceMutation({
    resource: { mutation: "deleteExpense" },
    mutationFn: async ({ workspaceId, seen }: DeleteExpenseVars) => {
      const response = await api
        .expenses({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .delete({
          id: toSafeId<"expense">(seen.id),
          expectedUpdatedAt: seen.updatedAt,
          expectedStatus: BILLING_STATUS.DRAFT,
        });

      return unwrapApiResponse(response);
    },
    onError: async (error, { workspaceId }) => {
      if (isVersionConflict(error)) {
        await refreshChanged(workspaceId);
        return;
      }
      analytics.captureError(error, {
        fingerprintKey: "useDeleteExpense:failure",
        scope: { type: "handler", handlerId: "useDeleteExpense:failure" },
      });
    },
  });
};

import { useQueryClient } from "@tanstack/react-query";
import type { QueryKey } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import type { ExpenseCategory } from "@stll/api-contract";

import { quickEntryRefusalKey } from "@/components/quick-entry.logic";
import { getCoreTranslator } from "@/i18n/translator";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentMutation } from "@/lib/idempotency/use-idempotent-mutation";
import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";
import type { NonEmptyPatch } from "@/lib/mutation-command";
import { toSafeId } from "@/lib/safe-id";
import {
  resourceMutation,
  useResourceMutation,
} from "@/lib/workspace-realtime";

type CreateExpenseVars = {
  workspaceId: string;
  matterId: string;
  dateIncurred: string;
  timezoneId: string;
  amount: number;
  currency: string;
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
      { workspaceId, ...body }: CreateExpenseVars,
      request: IdempotentRequest,
    ) => {
      const response = await api
        .expenses({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .put(
          {
            ...body,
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

type UpdateExpenseVars = {
  workspaceId: string;
  id: string;
} & NonEmptyPatch<{
  dateIncurred: string;
  amount: number;
  currency: string;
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

  return useResourceMutation({
    resource: { mutation: "updateExpense" },
    mutationFn: async ({ workspaceId, ...body }: UpdateExpenseVars) => {
      const { id, matterId, ...restBody } = body;
      const response = await api
        .expenses({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .patch({
          ...restBody,
          id: toSafeId<"expense">(id),
          ...(matterId !== undefined && {
            matterId: toSafeId<"entity">(matterId),
          }),
        });

      return unwrapApiResponse(response);
    },
    onError: (error) => {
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
  id: string;
};

export const useDeleteExpense = () => {
  const analytics = useAnalytics();

  return useResourceMutation({
    resource: { mutation: "deleteExpense" },
    mutationFn: async ({ workspaceId, id }: DeleteExpenseVars) => {
      const response = await api
        .expenses({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .delete({
          id: toSafeId<"expense">(id),
        });

      return unwrapApiResponse(response);
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useDeleteExpense:failure",
        scope: { type: "handler", handlerId: "useDeleteExpense:failure" },
      });
    },
  });
};

import { useMutation, useQueryClient } from "@tanstack/react-query";

import type { ConvertibleViewLayoutType } from "@stll/api-contract";

import { getCoreTranslator } from "@/i18n/translator";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import type { ViewLayoutPatch } from "@/lib/api-contract";
import { unwrapApiResponse } from "@/lib/errors/api";
import { readQueryResult } from "@/lib/errors/query-result";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentMutation } from "@/lib/idempotency/use-idempotent-mutation";
import type { NonEmptyPatch } from "@/lib/mutation-command";
import { toSafeId } from "@/lib/safe-id";
import { propertiesKeys } from "@/lib/workspaces/queries/properties";
import { viewsKeys, viewsOptions } from "@/lib/workspaces/queries/views";
import { isWorkspaceViewAvailable } from "@/lib/workspaces/queries/views.logic";
import { useTableStore } from "@/lib/workspaces/table-store";
import { previewViewLayoutPatch } from "@/lib/workspaces/view-layout";

import {
  ensureViewMutationAvailable,
  invalidateViewDerivedQueries,
  viewOrderCache,
} from "./views.logic";

type CreateViewVars = Omit<
  Parameters<ReturnType<typeof api.views>["put"]>[0],
  "id"
>;

/** Every write here reports its own failure once; a caller adds no notice. */
export const useCreateView = (
  workspaceId: string,
  failure:
    | "errors.failedToCreateView"
    | "errors.failedToDuplicateView" = "errors.failedToCreateView",
) => {
  const analytics = useAnalytics();
  const queryClient = useQueryClient();

  return useIdempotentMutation({
    idempotencyScope: workspaceId,
    mutationFn: async (body: CreateViewVars, request) => {
      const response = await api
        .views({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .put(
          {
            ...body,
            // The view is named after its request, so a repeated request
            // names the same view.
            id: toSafeId<"workspaceView">(request.headers["Idempotency-Key"]),
          },
          request,
        );
      return unwrapApiResponse(response);
    },
    onSuccess: async (_data, variables) => {
      await Promise.all([
        invalidateViewDerivedQueries({ queryClient, workspaceId }),
        // Applying a template can create properties in this matter.
        // Without invalidating, the table renders with a stale property
        // list and TanStack silently strips the new column IDs from the
        // newly-created view's columnOrder on the next layout update.
        ...(variables.templateProperties &&
        variables.templateProperties.length > 0
          ? [
              queryClient.invalidateQueries({
                queryKey: propertiesKeys.all(workspaceId),
              }),
            ]
          : []),
      ]);
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useCreateView:failure",
        scope: { type: "handler", handlerId: "useCreateView:failure" },
      });
      notifyUserError(error, getCoreTranslator()(failure));
    },
  });
};

type UpdateViewVars = { viewId: string } & (
  | { removeUnknownFilters: true; name?: never; layout?: never }
  | ({ removeUnknownFilters?: never } & NonEmptyPatch<{
      name: string;
      /** Only the parts this edit changes: the others may have changed since. */
      layout: ViewLayoutPatch;
    }>)
);

export const useUpdateView = (
  workspaceId: string,
  failure:
    "errors.actionFailed" | "errors.failedToRenameView" = "errors.actionFailed",
) => {
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  // Optimistic reads/writes target the concrete locale-specific entry; the
  // final invalidation targets the locale-independent prefix so every cached
  // locale variant refetches.
  const localizedKey = viewsOptions(workspaceId).queryKey;

  return useMutation({
    // The rename field closes before the answer; see offline-writes.test.ts.
    networkMode: "online",
    mutationFn: async ({ viewId, ...body }: UpdateViewVars) => {
      readQueryResult(
        ensureViewMutationAvailable({
          queryClient,
          workspaceId,
          viewIds: [viewId],
        }),
      );
      const response = await api
        .views({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .view({ viewId: toSafeId<"workspaceView">(viewId) })
        .post(body);
      return unwrapApiResponse(response);
    },
    meta: { showsAhead: [{ queryKey: localizedKey, exact: true }] },
    onMutate: async ({ viewId, ...body }) => {
      // Until the server confirms, exports need the warning and the filter
      // limit still includes every saved filter.
      if (body.removeUnknownFilters === true) {
        return { previousViews: undefined };
      }
      await queryClient.cancelQueries({ queryKey: localizedKey });
      readQueryResult(
        ensureViewMutationAvailable({
          queryClient,
          workspaceId,
          viewIds: [viewId],
        }),
      );
      const previousViews = queryClient.getQueryData(localizedKey);

      queryClient.setQueryData(localizedKey, (current) => {
        if (!current) {
          return current;
        }
        return current.map((view) =>
          view.id === viewId && isWorkspaceViewAvailable(view)
            ? {
                ...view,
                ...(body.name !== undefined && { name: body.name }),
                ...(body.layout !== undefined && {
                  layout: previewViewLayoutPatch(view.layout, body.layout),
                }),
              }
            : view,
        );
      });

      return { previousViews };
    },
    onError: (error, _variables, context) => {
      if (context?.previousViews) {
        queryClient.setQueryData(localizedKey, context.previousViews);
      }
      analytics.captureError(error, {
        fingerprintKey: "useUpdateView:failure",
        scope: { type: "handler", handlerId: "useUpdateView:failure" },
      });
      notifyUserError(error, getCoreTranslator()(failure));
    },
    onSettled: async () => {
      await queryClient.invalidateQueries({
        queryKey: viewsKeys.all(workspaceId),
      });
    },
  });
};

type ConvertViewVars = {
  viewId: string;
  targetType: ConvertibleViewLayoutType;
};

export const useConvertView = (workspaceId: string) => {
  const analytics = useAnalytics();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ viewId, targetType }: ConvertViewVars) => {
      readQueryResult(
        ensureViewMutationAvailable({
          queryClient,
          workspaceId,
          viewIds: [viewId],
        }),
      );
      const response = await api
        .views({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .view({ viewId: toSafeId<"workspaceView">(viewId) })
        .convert.post({ targetType });
      return unwrapApiResponse(response);
    },
    onSuccess: async (_result, { viewId }) => {
      // A find belongs to the table layout: no other layout sends it or shows
      // its chip, so left in the store it would re-narrow the rows, unexplained,
      // when the view is converted back.
      useTableStore.getState().clearFind({ workspaceId, viewId });
      await queryClient.invalidateQueries({
        queryKey: viewsKeys.all(workspaceId),
      });
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useConvertView:failure",
        scope: { type: "handler", handlerId: "useConvertView:failure" },
      });
      notifyUserError(
        error,
        getCoreTranslator()("errors.failedToChangeViewType"),
      );
    },
  });
};

type ReorderViewsVars = {
  expectedOrder: string;
  viewIds: string[];
};

export const useReorderViews = (workspaceId: string) => {
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const cache = viewOrderCache({ queryClient, workspaceId });

  return useMutation({
    mutationFn: async ({ viewIds, expectedOrder }: ReorderViewsVars) => {
      readQueryResult(
        ensureViewMutationAvailable({ queryClient, workspaceId, viewIds }),
      );
      const response = await api
        .views({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .reorder.post({
          expectedOrder,
          viewIds: viewIds.map((viewId) => toSafeId<"workspaceView">(viewId)),
        });
      return unwrapApiResponse(response);
    },
    meta: {
      showsAhead: [
        { queryKey: viewsOptions(workspaceId).queryKey, exact: true },
      ],
    },
    onMutate: async ({ viewIds }) =>
      readQueryResult(await cache.apply(viewIds)),
    onError: (error, _variables, context) => {
      cache.restore(context);
      analytics.captureError(error, {
        fingerprintKey: "useReorderViews:failure",
        scope: { type: "handler", handlerId: "useReorderViews:failure" },
      });
      notifyUserError(
        error,
        getCoreTranslator()("errors.failedToReorderViews"),
      );
    },
    onSettled: cache.settle,
  });
};

type DeleteViewVars = {
  viewId: string;
};

export const useDeleteView = (workspaceId: string) => {
  const analytics = useAnalytics();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ viewId }: DeleteViewVars) => {
      readQueryResult(
        ensureViewMutationAvailable({
          queryClient,
          workspaceId,
          viewIds: [viewId],
        }),
      );
      const response = await api
        .views({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .view({ viewId: toSafeId<"workspaceView">(viewId) })
        .delete();
      return unwrapApiResponse(response);
    },
    onSuccess: async () => {
      await invalidateViewDerivedQueries({ queryClient, workspaceId });
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useDeleteView:failure",
        scope: { type: "handler", handlerId: "useDeleteView:failure" },
      });
      notifyUserError(error, getCoreTranslator()("errors.failedToDeleteView"));
    },
  });
};

import {
  useInfiniteQuery,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { ItemRow, RowsSection } from "@stll/ui/rows";

import { useAnalytics } from "@/lib/analytics/provider";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";
import type { MemoryScope } from "@/lib/memory-api";
import { updateMemory } from "@/lib/memory-api";
import { resourceMutation } from "@/lib/workspace-realtime";
import {
  INITIAL_MEMORY_STATUSES,
  invalidateMemories,
  memoriesOptions,
} from "@/routes/_protected.settings/-queries/memories";

export const useMemorySuggestions = (
  scope: MemoryScope,
  workspaceId: string | undefined,
  enabled: boolean,
) => {
  const activeOrganizationId = useRouteContext({
    from: "/_protected",
    select: (ctx) => ctx.user.activeOrganizationId,
  });
  const { id: userId } = useAuthenticatedUser();
  return useInfiniteQuery({
    ...memoriesOptions({
      activeOrganizationId,
      scope,
      status: INITIAL_MEMORY_STATUSES.suggestions,
      userId,
      workspaceId,
    }),
    enabled,
  });
};

export const SuggestionsQueue = ({
  query,
}: {
  query: ReturnType<typeof useMemorySuggestions>;
}) => {
  const t = useTranslations("memory");
  const commonT = useTranslations("common");
  const tErrors = useTranslations("errors");
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const activeOrganizationId = useRouteContext({
    from: "/_protected",
    select: (ctx) => ctx.user.activeOrganizationId,
  });
  const {
    data,
    fetchNextPage,
    hasNextPage,
    isError,
    isFetchingNextPage,
    refetch,
  } = query;
  const reviewSuggestion = useMutation({
    mutationFn: resourceMutation({
      mutation: "updateMemory",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async ({
        memoryId,
        status,
      }: {
        memoryId: string;
        status: "active" | "archived";
      }) => await updateMemory({ body: { status }, memoryId }),
    }),
    onSuccess: async () => {
      await invalidateMemories(queryClient, activeOrganizationId);
    },
    onError: (error: unknown) => {
      analytics.captureError(error, {
        fingerprintKey: "SuggestionsQueue:failure",
        scope: { type: "handler", handlerId: "SuggestionsQueue:failure" },
      });
      notifyUserError(error, tErrors("actionFailed"));
    },
  });

  const suggestions = data ? data.pages.flatMap((page) => page.items) : [];

  if (isError) {
    return (
      <RowsSection>
        <ItemRow
          title={t("suggestionsTitle")}
          state={{
            type: "error",
            message: tErrors("actionFailed"),
            recovery: {
              label: commonT("retry"),
              onRecover: () =>
                detached(refetch(), "memory-suggestions.refetch"),
            },
          }}
        />
      </RowsSection>
    );
  }

  if (suggestions.length === 0) {
    return null;
  }

  return (
    <div className="flex flex-col gap-3">
      {suggestions.map((suggestion) => (
        <div
          key={suggestion.id}
          className="bg-info/10 flex flex-wrap items-center justify-between gap-3 rounded-xl p-4"
        >
          <div className="min-w-0 flex-1 basis-64">
            <div className="text-info-foreground text-sm font-medium">
              {t("suggestionsTitle")}
            </div>
            <p dir="auto" className="wrap-anywhere whitespace-pre-wrap">
              {suggestion.content}
            </p>
            <p className="text-muted-foreground text-sm">
              {commonT("fromChat")}
            </p>
          </div>
          <div className="ms-auto flex flex-wrap justify-end gap-2">
            <Button
              size="sm"
              variant="ghost"
              disabled={reviewSuggestion.isPending}
              disabledReason={t("suggestions.reviewing")}
              onClick={() =>
                reviewSuggestion.mutate({
                  memoryId: suggestion.id,
                  status: "archived",
                })
              }
            >
              {commonT("dismiss")}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={reviewSuggestion.isPending}
              disabledReason={t("suggestions.reviewing")}
              onClick={() =>
                reviewSuggestion.mutate({
                  memoryId: suggestion.id,
                  status: "active",
                })
              }
            >
              {t("remember")}
            </Button>
          </div>
        </div>
      ))}
      {hasNextPage && (
        <Button
          className="self-start"
          variant="ghost"
          size="sm"
          loading={isFetchingNextPage}
          onClick={() =>
            detached(fetchNextPage(), "memory-suggestions.fetch-next-page")
          }
        >
          {commonT("loadMore")}
        </Button>
      )}
    </div>
  );
};

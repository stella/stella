import {
  useInfiniteQuery,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { ItemRow, RowsSection } from "@stll/ui/rows";

import { useAnalytics } from "@/lib/analytics/provider";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";
import { updateMemory } from "@/lib/memory-api";
import { resourceMutation } from "@/lib/workspace-realtime";
import {
  INITIAL_MEMORY_STATUSES,
  invalidateMemories,
  memoriesOptions,
} from "@/routes/_protected.settings/-queries/memories";

type SuggestionsQueueProps =
  | { scope: "user"; workspaceId?: never }
  | { scope: "workspace"; workspaceId: string };

export const SuggestionsQueue = (props: SuggestionsQueueProps) => {
  const { scope } = props;
  const t = useTranslations("memory");
  const commonT = useTranslations("common");
  const tErrors = useTranslations("errors");
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const activeOrganizationId = useRouteContext({
    from: "/_protected",
    select: (ctx) => ctx.user.activeOrganizationId,
  });
  const { id: userId } = useAuthenticatedUser();

  const workspaceId =
    props.scope === "workspace" ? props.workspaceId : undefined;

  const {
    data,
    fetchNextPage,
    hasNextPage,
    isError,
    isFetchingNextPage,
    refetch,
  } = useInfiniteQuery(
    memoriesOptions({
      activeOrganizationId,
      scope,
      status: INITIAL_MEMORY_STATUSES.suggestions,
      userId,
      ...(workspaceId !== undefined && { workspaceId }),
    }),
  );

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
    <RowsSection
      action={
        hasNextPage
          ? {
              kind: "button",
              label: commonT("loadMore"),
              onPress: () =>
                detached(fetchNextPage(), "memory-suggestions.fetch-next-page"),
              pending: isFetchingNextPage,
            }
          : undefined
      }
      title={t("suggestionsTitle")}
      description={t("suggestionsDescription")}
    >
      {suggestions.map((suggestion) => (
        <ItemRow
          key={suggestion.id}
          title={suggestion.content}
          state={
            reviewSuggestion.isPending
              ? { type: "pending", reason: t("suggestions.reviewing") }
              : undefined
          }
          actions={[
            {
              kind: "button",
              label: commonT("decline"),
              onPress: () =>
                reviewSuggestion.mutate({
                  memoryId: suggestion.id,
                  status: "archived",
                }),
            },
            {
              kind: "button",
              label: commonT("accept"),
              onPress: () =>
                reviewSuggestion.mutate({
                  memoryId: suggestion.id,
                  status: "active",
                }),
            },
          ]}
        />
      ))}
    </RowsSection>
  );
};

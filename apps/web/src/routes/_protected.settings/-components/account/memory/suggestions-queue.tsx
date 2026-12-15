import {
  useInfiniteQuery,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";

import { useAnalytics } from "@/lib/analytics/provider";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";
import { updateMemory } from "@/lib/memory-api";
import { resourceMutation } from "@/lib/workspace-realtime";
import {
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
      status: "suggested",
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
      <section
        className="border-destructive/30 bg-destructive/5 flex items-center justify-between gap-3 rounded-lg border p-3"
        role="alert"
      >
        <p className="text-sm">{tErrors("actionFailed")}</p>
        <Button
          onClick={() => {
            detached(refetch(), "memory-suggestions.refetch");
          }}
          size="sm"
          variant="outline"
        >
          {commonT("retry")}
        </Button>
      </section>
    );
  }

  if (suggestions.length === 0) {
    return null;
  }

  return (
    <section className="border-primary/20 bg-primary/5 flex flex-col gap-2 rounded-lg border p-3">
      <h3 className="text-sm font-medium">{t("suggestionsTitle")}</h3>
      <p className="text-muted-foreground text-xs">
        {t("suggestionsDescription")}
      </p>
      <ul className="flex flex-col gap-2">
        {suggestions.map((suggestion) => (
          <li
            className="bg-card flex items-start justify-between gap-3 rounded-md border p-2.5"
            key={suggestion.id}
          >
            <p className="text-sm whitespace-pre-wrap">{suggestion.content}</p>
            <div className="flex shrink-0 gap-2">
              <Button
                disabled={reviewSuggestion.isPending}
                disabledReason={t("suggestions.reviewing")}
                onClick={() =>
                  reviewSuggestion.mutate({
                    memoryId: suggestion.id,
                    status: "archived",
                  })
                }
                size="sm"
                variant="ghost"
              >
                {commonT("decline")}
              </Button>
              <Button
                disabled={reviewSuggestion.isPending}
                disabledReason={t("suggestions.reviewing")}
                onClick={() =>
                  reviewSuggestion.mutate({
                    memoryId: suggestion.id,
                    status: "active",
                  })
                }
                size="sm"
              >
                {commonT("accept")}
              </Button>
            </div>
          </li>
        ))}
      </ul>
      {hasNextPage ? (
        <Button
          className="self-start"
          disabled={isFetchingNextPage}
          disabledReason={commonT("loading")}
          onClick={() => {
            detached(fetchNextPage(), "memory-suggestions.fetch-next-page");
          }}
          size="sm"
          variant="outline"
        >
          {commonT("loadMore")}
        </Button>
      ) : null}
    </section>
  );
};

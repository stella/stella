import { createContext, use } from "react";

import { useQueryClient } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { Result } from "better-result";

import { pushEach } from "@stll/collections";

import type {
  ChatMentionOption,
  MentionCategory,
} from "@/components/chat-mention-extension";
import { buildWorkspaceMentionOptions } from "@/components/chat-mention-helpers";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { SkillReferenceIconContext } from "@/components/references/reference-chip";
import { useChromeQuery } from "@/hooks/use-chrome-query";
import { getAnalytics } from "@/lib/analytics/provider";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { useSkillIconOf } from "@/lib/knowledge/built-in-skills";
import { queryView } from "@/lib/query-view.logic";
import { workspacesNavigationOptions } from "@/lib/workspaces/queries";
import { viewsOptions } from "@/lib/workspaces/queries/views";

type MentionProviders = {
  getItems: (
    categories: MentionCategory[],
  ) => ChatMentionOption[] | Promise<ChatMentionOption[]>;
};

const MentionProvidersContext = createContext<MentionProviders>({
  getItems: () => [],
});

export const useMentionProviders = () => use(MentionProvidersContext);

type MentionWorkspace = {
  id: string;
  name: string;
};

const loadFirstViewIdsByWorkspaceId = async ({
  queryClient,
  workspaces,
}: {
  queryClient: QueryClient;
  workspaces: MentionWorkspace[];
}) => {
  const viewEntries = await Promise.all(
    workspaces.map(async (workspace) => {
      const viewsResult = await Result.tryPromise(
        async () =>
          await queryClient.query({
            ...viewsOptions(workspace.id),
            staleTime: "static",
          }),
      );

      if (Result.isError(viewsResult)) {
        getAnalytics().captureError(viewsResult.error, {
          fingerprintKey: "loadFirstViewIdsByWorkspaceId:failure",
          scope: {
            type: "handler",
            handlerId: "loadFirstViewIdsByWorkspaceId:failure",
          },
        });
        return [workspace.id, null] as const;
      }

      return [workspace.id, viewsResult.value.at(0)?.id ?? null] as const;
    }),
  );

  return Object.fromEntries(viewEntries);
};

/** Provides org-level mention sources to any ChatEditor below. */
export const ChatMentionProviders = ({
  children,
}: {
  children: React.ReactNode;
}) => {
  const queryClient = useQueryClient();
  const skillIconOf = useSkillIconOf();
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const workspacesQuery = useChromeQuery(
    workspacesNavigationOptions({
      organizationId: activeOrganizationId,
      userId,
    }),
  );
  const workspacesView = queryView(workspacesQuery);
  const workspaces =
    workspacesView.type === "items"
      ? workspacesView.items.workspaces
      : undefined;

  const value: MentionProviders = {
    getItems: async (categories) => {
      const items: ChatMentionOption[] = [];

      if (!categories.includes("workspace") || !workspaces) {
        return items;
      }

      const viewIdsByWorkspaceId = await loadFirstViewIdsByWorkspaceId({
        queryClient,
        workspaces,
      });
      pushEach(
        items,
        buildWorkspaceMentionOptions({
          firstViewIdsByWorkspaceId: viewIdsByWorkspaceId,
          workspaces,
        }),
      );

      return items;
    },
  };

  return (
    <MentionProvidersContext value={value}>
      {(workspacesView.type === "error" ||
        (workspacesView.type === "items" &&
          workspacesView.refetchError !== undefined)) && (
        <QueryViewFeedback view={workspacesView} />
      )}
      <SkillReferenceIconContext value={skillIconOf}>
        {children}
      </SkillReferenceIconContext>
    </MentionProvidersContext>
  );
};

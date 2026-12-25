import { queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract/resource-ref";

import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import type { QueryOptionsInput } from "@/lib/react-query";
import { toSafeId } from "@/lib/safe-id";
import type {
  ViewLayout,
  ViewLayoutType,
  ViewTemplateProperty,
} from "@/lib/types";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

export type WorkspaceViewTemplate = {
  version: 1;
  id: string;
  name: string;
  layout: ViewLayout;
  templateProperties: ViewTemplateProperty[];
  layoutType: ViewLayoutType;
  createdAt: string;
  updatedAt: string;
};

export type ViewTemplatesKey = {
  organizationId: string;
  userId: string;
};

export const viewTemplateKeys = {
  all: ({ organizationId, userId }: ViewTemplatesKey) =>
    ["view-templates", organizationId, userId] as const,
};

export type ViewTemplatesOptionsInput = QueryOptionsInput<
  ViewTemplatesKey,
  { workspaceId: string }
>;

export const viewTemplatesOptions = ({
  key,
  context,
}: ViewTemplatesOptionsInput) =>
  resourceQueryOptions(
    // oxlint-disable-next-line @tanstack/query/exhaustive-deps -- workspaceId is a path param to satisfy the workspace-access auth macro; the backend returns a per-user-per-organization list, so it must not be part of the cache identity.
    queryOptions({
      queryKey: viewTemplateKeys.all(key),
      queryFn: async ({ signal }): Promise<WorkspaceViewTemplate[]> => {
        const response = await api["view-templates"]({
          workspaceId: toSafeId<"workspace">(context.workspaceId),
        }).get({ fetch: { signal } });

        return unwrapApiResponse(response);
      },
    }),
    {
      resources: [RESOURCE_TYPE.WORKSPACE_VIEW_TEMPLATE],
      scope: { type: "user", userId: key.userId },
    },
  );

import { queryOptions, useQuery } from "@tanstack/react-query";
import { useMatch } from "@tanstack/react-router";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import { queryView } from "@/lib/query-view.logic";
import type { QueryOptionsInput } from "@/lib/react-query";
import { toSafeId } from "@/lib/safe-id";
import type { WorkspaceJustification } from "@/lib/types";
import {
  workspaceJustificationsQueryRoot,
  workspaceWorkflowQueryRoot,
} from "@/lib/workspaces/queries/workspace.logic";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

type JustificationsKey = {
  workspaceId: string;
  entityIds: string[];
};

type WorkflowTargetCountKey = {
  workspaceId: string;
  entityIds: string[];
};

export const workspaceKeys = {
  workflow: workspaceWorkflowQueryRoot,
  workflowTargetCount: ({ entityIds, workspaceId }: WorkflowTargetCountKey) => [
    ...workspaceKeys.workflow(workspaceId),
    "target-count",
    { entityIds },
  ],
  justifications: workspaceJustificationsQueryRoot,
  justificationsByEntities: ({ workspaceId, entityIds }: JustificationsKey) => [
    ...workspaceKeys.justifications(workspaceId),
    { entityIds },
  ],
};

type WorkflowKey = { workspaceId: string };
type WorkflowTargetCountOptionsInput =
  QueryOptionsInput<WorkflowTargetCountKey>;

export const workflowOptions = ({ key }: { key: WorkflowKey }) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: workspaceKeys.workflow(key.workspaceId),
      queryFn: async ({ signal }) => {
        const response = await api
          .workspaces({ workspaceId: toSafeId<"workspace">(key.workspaceId) })
          .workflow.get({ fetch: { signal } });

        return unwrapApiResponse(response);
      },
    }),
    {
      // An extraction run is announced as a flow run.
      resources: [RESOURCE_TYPE.FLOW_RUN],
      scope: { type: "workspace", workspaceId: key.workspaceId },
    },
  );

type RawWorkspaceJustification = Omit<
  WorkspaceJustification,
  "id" | "fieldId" | "fileFieldIds"
> & {
  id: string;
  fieldId: string;
  fileFieldIds: string[];
};

const toWorkspaceJustification = (
  justification: RawWorkspaceJustification,
): WorkspaceJustification => ({
  ...justification,
  id: toSafeId<"justification">(justification.id),
  fieldId: toSafeId<"field">(justification.fieldId),
  fileFieldIds: justification.fileFieldIds.map((fieldId) =>
    toSafeId<"field">(fieldId),
  ),
});

export const workflowTargetCountOptions = ({
  entityIds,
  workspaceId,
}: WorkflowTargetCountOptionsInput) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: workspaceKeys.workflowTargetCount({ entityIds, workspaceId }),
      queryFn: async ({ signal }) => {
        const response = await api
          .workspaces({ workspaceId: toSafeId<"workspace">(workspaceId) })
          .workflow["target-count"].post(
            {
              ...(entityIds.length > 0 && {
                entityIds: entityIds.map((id) => toSafeId<"entity">(id)),
              }),
            },
            { fetch: { signal } },
          );

        return unwrapApiResponse(response).count;
      },
    }),
    {
      resources: [RESOURCE_TYPE.ENTITY],
      scope: { type: "workspace", workspaceId },
    },
  );

export const useIsWorkflowRunning = (inputWorkspaceId?: string) => {
  const workspaceMatch = useMatch({
    from: "/_protected/workspaces/$workspaceId",
    shouldThrow: false,
  });
  const workspaceId = inputWorkspaceId ?? workspaceMatch?.params.workspaceId;

  const query = useQuery({
    ...workflowOptions({ key: { workspaceId: workspaceId ?? "" } }),
    enabled: workspaceId !== undefined,
    select: (d) => d.running,
  });

  return queryView(query);
};

export const useWorkflowStatus = (workspaceId: string) =>
  useQuery({
    ...workflowOptions({ key: { workspaceId } }),
  });

type JustificationsOptionsInput = QueryOptionsInput<JustificationsKey>;

export const justificationsOptions = ({
  workspaceId,
  entityIds,
}: JustificationsOptionsInput) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: workspaceKeys.justificationsByEntities({
        workspaceId,
        entityIds,
      }),
      queryFn: async ({ signal }) => {
        const response = await api
          .workspaces({ workspaceId: toSafeId<"workspace">(workspaceId) })
          .justifications.query.post(
            { entityIds: entityIds.map((id) => toSafeId<"entity">(id)) },
            { fetch: { signal } },
          );

        return unwrapApiResponse(response).map(toWorkspaceJustification);
      },
    }),
    {
      // A justification belongs to the value of a cell and goes with it.
      // Not refreshed by entity_version: a new or deleted version is announced for its document.
      // Organization events left out for workspace: the matter's status and members are not shown.
      resources: [
        RESOURCE_TYPE.FIELD,
        RESOURCE_TYPE.FLOW_RUN,
        RESOURCE_TYPE.WORKSPACE,
        RESOURCE_TYPE.ENTITY,
      ],
      scope: { type: "workspace", workspaceId },
    },
  );

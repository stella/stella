import { queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract/resource-ref";

import { api } from "@/lib/api";
import type { WorkspacePropertyWire } from "@/lib/api-contract";
import { unwrapApiResponse } from "@/lib/errors/api";
import { ROUTE_QUERY_STALE_TIME_MS } from "@/lib/react-query";
import { propertiesQueryRoot } from "@/lib/resource-query-roots.logic";
import { toSafeId } from "@/lib/safe-id";
import type { PropertyDependency, WorkspaceProperty } from "@/lib/types";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

export const propertiesKeys = {
  all: propertiesQueryRoot,
};

export const propertiesOptions = (workspaceId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: propertiesKeys.all(workspaceId),
      queryFn: async ({ signal }): Promise<WorkspaceProperty[]> => {
        const response = await api
          .properties({ workspaceId })
          .get({ fetch: { signal } });

        return unwrapApiResponse(response).map(toWorkspaceProperty);
      },
      refetchOnMount: false,
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    {
      resources: [RESOURCE_TYPE.PROPERTY],
      scope: { type: "workspace", workspaceId },
    },
  );

// Derived from the API response type rather than from `WorkspaceProperty`:
// a field the API projects but this file's mapping doesn't handle (or vice
// versa) surfaces as a type error here instead of silently drifting.
type RawWorkspaceProperty = Omit<
  WorkspacePropertyWire,
  "id" | "workspaceId" | "tool"
> & {
  id: string;
  workspaceId: string;
  tool: RawWorkspacePropertyTool;
};

type RawPropertyDependency = {
  dependsOnPropertyId: string;
  condition: PropertyDependency["condition"];
};

type RawWorkspacePropertyTool =
  | (Omit<
      Extract<WorkspaceProperty["tool"], { type: "manual-input" }>,
      "dependencies"
    > & {
      dependencies?: RawPropertyDependency[];
    })
  | (Omit<
      Extract<WorkspaceProperty["tool"], { type: "ai-model" }>,
      "dependencies"
    > & {
      dependencies: RawPropertyDependency[];
    })
  | (Omit<
      Extract<WorkspaceProperty["tool"], { type: "playbook-verdict" }>,
      "askPropertyId" | "dependencies"
    > & {
      askPropertyId: string;
      dependencies: RawPropertyDependency[];
    });

const toWorkspaceProperty = (
  property: RawWorkspaceProperty,
): WorkspaceProperty => {
  const id = toSafeId<"property">(property.id);
  const workspaceProperty = {
    ...property,
    id,
    workspaceId: toSafeId<"workspace">(property.workspaceId),
    tool: toWorkspacePropertyTool(property.tool),
  } satisfies WorkspaceProperty;

  return workspaceProperty;
};

const toWorkspacePropertyTool = (
  tool: RawWorkspacePropertyTool,
): WorkspaceProperty["tool"] => {
  if (tool.type === "playbook-verdict") {
    return {
      ...tool,
      askPropertyId: toSafeId<"property">(tool.askPropertyId),
      dependencies: toPropertyDependencies(tool.dependencies),
    };
  }

  if (tool.type === "ai-model") {
    return {
      ...tool,
      dependencies: toPropertyDependencies(tool.dependencies),
    };
  }

  const { dependencies, ...manualTool } = tool;
  if (dependencies === undefined) {
    return manualTool;
  }

  return {
    ...manualTool,
    dependencies: toPropertyDependencies(dependencies),
  };
};

const toPropertyDependencies = (
  dependencies: RawPropertyDependency[],
): PropertyDependency[] =>
  dependencies.map((dependency) => ({
    ...dependency,
    dependsOnPropertyId: toSafeId<"property">(dependency.dependsOnPropertyId),
  }));

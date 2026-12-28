import { queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract/resource-ref";

import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import type { QueryOptionsInput } from "@/lib/react-query";
import { toSafeId } from "@/lib/safe-id";
import type { ConditionNode } from "@/lib/types";
import { entitiesKeys } from "@/lib/workspaces/queries/entities.logic";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

export type PropertyFacetsKey = {
  workspaceId: string;
  propertyId: string;
  filters: ConditionNode[];
};

const propertyFacetsKeys = {
  facets: ({ workspaceId, propertyId, filters }: PropertyFacetsKey) => [
    ...entitiesKeys.all(workspaceId),
    "property-facets",
    { propertyId, filters },
  ],
};

type PropertyFacetsOptionsInput = QueryOptionsInput<PropertyFacetsKey>;

export type PropertyFacetCounts = {
  counts: Map<string, number>;
  truncated: boolean;
};

export const propertyFacetsOptions = (key: PropertyFacetsOptionsInput) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: propertyFacetsKeys.facets(key),
      queryFn: async ({ signal }) => {
        const entitiesApi = api.entities({
          workspaceId: toSafeId<"workspace">(key.workspaceId),
        });

        const response = await entitiesApi["property-facets"].post(
          {
            propertyId: toSafeId<"property">(key.propertyId),
            filters: key.filters,
          },
          { fetch: { signal } },
        );

        const data = unwrapApiResponse(response);

        const counts = new Map<string, number>();
        for (const entry of data.values) {
          counts.set(entry.value, entry.count);
        }

        return { counts, truncated: data.truncated };
      },
    }),
    {
      resources: [RESOURCE_TYPE.ENTITY, RESOURCE_TYPE.FIELD],
      scope: { type: "workspace", workspaceId: key.workspaceId },
    },
  );

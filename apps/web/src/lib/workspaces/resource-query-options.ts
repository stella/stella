import type { QueryKey } from "@tanstack/react-query";

import type { ResourceType } from "@stll/api-contract";

import type { ResourceMutationName } from "@/lib/workspace-realtime";
import type { ResourceQueryScopeIdentity } from "@/lib/workspaces/resource-query-identity";

export type ResourceReads =
  | {
      resources: readonly [ResourceType, ...ResourceType[]];
      scope: ResourceQueryScopeIdentity;
      organizationReads?: {
        organizationId: string;
        resources: readonly [ResourceType, ...ResourceType[]];
      };
      /**
       * Writes of this client that update the reader's cached data in place
       * (an optimistic write the server's answer confirms), so their commit
       * does not mark it stale. A write whose answer was lost still does, and
       * so does another client's, through the realtime event.
       */
      keptCurrentBy?: readonly [
        ResourceMutationName,
        ...ResourceMutationName[],
      ];
    }
  | { type: "independent" };

export type ResourceQueryMeta = Record<string, unknown> & {
  resourceReads?: ResourceReads;
};

/** Declares resource dependencies or independence without changing cache identity. */
export const resourceQueryOptions = <
  TOptions extends { queryKey: QueryKey; meta?: ResourceQueryMeta },
  TReads extends ResourceReads,
>(
  options: TOptions,
  resourceReads: TReads,
) => ({
  ...options,
  meta: { ...options.meta, resourceReads },
});

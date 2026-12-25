import type { QueryKey } from "@tanstack/react-query";

import type { ResourceType } from "@stll/api-contract";

import type { ResourceMutationName } from "@/lib/workspace-realtime";
import type { ResourceQueryScopeIdentity } from "@/lib/workspaces/resource-query-identity";

export type ResourceReads =
  | {
      resources: readonly [ResourceType, ...ResourceType[]];
      scope: ResourceQueryScopeIdentity;
      organizationReads?: {
        /** Null names none, so no change reaches the read this way. */
        organizationId: string | null;
        resources: readonly [ResourceType, ...ResourceType[]];
      };
      /**
       * Writes of this client that update the reader's cached data in place
       * (an optimistic write the server's answer confirms), so their commit
       * does not mark it stale; or writes to a resource it reads that touch
       * nothing it returns. A write whose answer was lost still does, and
       * so does another client's, through the realtime event.
       */
      keptCurrentBy?: readonly [
        ResourceMutationName,
        ...ResourceMutationName[],
      ];
    }
  | { type: "independent" }
  /** The read runs a model, starts paid work, or answers a search as it was
   *  asked: a save or a live event leaves its answer in place, and only the
   *  person asks for another one. */
  | { type: "no-live-refresh" };

export type ResourceQueryMeta = Record<string, unknown> & {
  resourceReads?: ResourceReads;
};

/** Declares resource dependencies, or why it has none, without changing cache identity. */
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

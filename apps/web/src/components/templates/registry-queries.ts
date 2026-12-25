import { queryOptions } from "@tanstack/react-query";

import type { LookupRegistryOption } from "@/components/templates/registry-options";
import { api } from "@/lib/api";
import { contactsKeys } from "@/lib/contacts/queries";
import { unwrapApiResponse } from "@/lib/errors/api";
import { ROUTE_QUERY_STALE_TIME_MS } from "@/lib/react-query";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

type BusinessRegistryQueryOptions = {
  organizationId: string;
  registry: LookupRegistryOption["slug"];
  query: string;
  purpose?: "commercial-register-extract";
};

/** Every answer the business registries gave this organization. */
export const businessRegistryKeys = {
  scoped: (organizationId: string) =>
    [...contactsKeys.scoped(organizationId), "business-registry"] as const,
};

export const businessRegistryQueryOptions = ({
  organizationId,
  registry,
  query,
  purpose,
}: BusinessRegistryQueryOptions) => {
  const request = {
    registry,
    q: query,
    detail: registry === "ares" ? "full" : undefined,
    ...(purpose === undefined ? {} : { purpose }),
  } as const;
  return resourceQueryOptions(
    queryOptions({
      queryKey: [...businessRegistryKeys.scoped(organizationId), request],
      queryFn: async ({ signal }) =>
        unwrapApiResponse(
          await api.contacts["business-registries"].get({
            query: request,
            fetch: { signal },
          }),
        ),
      retry: false,
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    { type: "no-live-refresh" },
  );
};

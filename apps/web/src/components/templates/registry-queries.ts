import { queryOptions } from "@tanstack/react-query";

import type { LookupRegistryOption } from "@/components/templates/registry-options";
import { api } from "@/lib/api";
import { contactsKeys } from "@/lib/contacts/queries";
import { unwrapApiResponse } from "@/lib/errors/api";
import { ROUTE_QUERY_STALE_TIME_MS } from "@/lib/react-query";

type BusinessRegistryQueryOptions = {
  organizationId: string;
  registry: LookupRegistryOption["slug"];
  query: string;
  purpose?: "commercial-register-extract";
};

export const businessRegistryQueryOptions = ({
  organizationId,
  registry,
  query,
  purpose,
}: BusinessRegistryQueryOptions) =>
  queryOptions({
    queryKey: [
      ...contactsKeys.scoped(organizationId),
      "business-registry",
      { registry, q: query, ...(purpose === undefined ? {} : { purpose }) },
    ],
    queryFn: async ({ signal }) =>
      unwrapApiResponse(
        await api.contacts["business-registries"].get({
          query: {
            registry,
            q: query,
            ...(purpose === undefined ? {} : { purpose }),
          },
          fetch: { signal },
        }),
      ),
    retry: false,
    staleTime: ROUTE_QUERY_STALE_TIME_MS,
  });

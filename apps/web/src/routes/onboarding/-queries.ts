import { queryOptions } from "@tanstack/react-query";

import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import { ROUTE_QUERY_STALE_TIME_MS } from "@/lib/react-query";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

type NativeToolDeployAvailabilityKey = readonly [
  "onboarding",
  "native-tool-deploy-availability",
];

const onboardingKeys = {
  nativeToolDeployAvailability: (): NativeToolDeployAvailabilityKey =>
    ["onboarding", "native-tool-deploy-availability"] as const,
};

export const nativeToolDeployAvailabilityOptions = resourceQueryOptions(
  queryOptions({
    queryKey: onboardingKeys.nativeToolDeployAvailability(),
    queryFn: async ({ signal }) => {
      const response = await api.catalogue[
        "native-tool-deploy-availability"
      ].get({
        fetch: { signal },
      });

      return unwrapApiResponse(response);
    },
    staleTime: ROUTE_QUERY_STALE_TIME_MS,
  }),
  // The deployment's configuration, which only a deploy changes.
  { type: "independent" },
);

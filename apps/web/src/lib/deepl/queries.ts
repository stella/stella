import { queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import type { QueryOptionsInput } from "@/lib/react-query";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

const DEEPL_AVAILABILITY_STALE_MS = 5 * 60 * 1000;

type DeepLAvailabilityKey = {
  organizationId: string;
};

export const deepLKeys = {
  all: ["organization-deepl"] as const,
  availability: ({ organizationId }: DeepLAvailabilityKey) => [
    ...deepLKeys.all,
    "availability",
    organizationId,
  ],
  config: ({ organizationId }: DeepLAvailabilityKey) => [
    ...deepLKeys.all,
    "config",
    organizationId,
  ],
};

type DeepLAvailabilityOptionsInput = DeepLAvailabilityKey & {
  open: boolean;
};

export const deepLAvailabilityOptions = ({
  organizationId,
  open,
}: DeepLAvailabilityOptionsInput) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: deepLKeys.availability({ organizationId }),
      staleTime: DEEPL_AVAILABILITY_STALE_MS,
      enabled: open,
      // SAFETY: TanStack deduplicates this organization-keyed read and discards
      // cancelled results. Let it populate the cache across toolbar remounts.
      queryFn: async () => {
        // oxlint-disable-next-line require-query-signal/require-query-signal -- Cached availability must survive observer teardown.
        const response = await api["organization-settings"].deepl.get();

        return unwrapApiResponse(response);
      },
    }),
    {
      resources: [RESOURCE_TYPE.ORGANIZATION],
      scope: { type: "organization", organizationId },
    },
  );

export const deepLConfigOptions = ({
  organizationId,
}: QueryOptionsInput<DeepLAvailabilityKey>) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: deepLKeys.config({ organizationId }),
      queryFn: async ({ signal }) => {
        const response = await api["organization-settings"]["deepl-config"].get(
          {
            fetch: { signal },
          },
        );

        return unwrapApiResponse(response);
      },
    }),
    {
      resources: [RESOURCE_TYPE.ORGANIZATION],
      scope: { type: "organization", organizationId },
    },
  );

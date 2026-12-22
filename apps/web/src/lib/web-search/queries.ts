import { queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import type { QueryOptionsInput } from "@/lib/react-query";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

type WebSearchKeysKey = {
  organizationId: string;
};

export const webSearchKeysKeys = {
  all: ["organization-web-search-keys"] as const,
  config: ({ organizationId }: WebSearchKeysKey) => [
    ...webSearchKeysKeys.all,
    "config",
    organizationId,
  ],
};

type WebSearchConfigOptionsInput = QueryOptionsInput<WebSearchKeysKey>;

export const webSearchConfigOptions = ({
  organizationId,
}: WebSearchConfigOptionsInput) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: webSearchKeysKeys.config({ organizationId }),
      queryFn: async ({ signal }) => {
        const response = await api["organization-settings"][
          "web-search-config"
        ].get({ fetch: { signal } });

        return unwrapApiResponse(response);
      },
    }),
    {
      resources: [RESOURCE_TYPE.ORGANIZATION],
      scope: { type: "organization", organizationId },
    },
  );

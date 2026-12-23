import { queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import type { QueryOptionsInput } from "@/lib/react-query";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

type OrganizationAnonymizationBlacklistKey = {
  organizationId: string;
};

const organizationAnonymizationBlacklistKeys = {
  byOrganization: ({ organizationId }: OrganizationAnonymizationBlacklistKey) =>
    [
      "organization-settings",
      "anonymization-blacklist",
      organizationId,
    ] as const,
};

type OrganizationAnonymizationBlacklistOptionsInput =
  QueryOptionsInput<OrganizationAnonymizationBlacklistKey>;

export const organizationAnonymizationBlacklistOptions = ({
  organizationId,
}: OrganizationAnonymizationBlacklistOptionsInput) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: organizationAnonymizationBlacklistKeys.byOrganization({
        organizationId,
      }),
      queryFn: async ({ signal }) => {
        const response = await api["organization-settings"][
          "anonymization-blacklist"
        ].get({ fetch: { signal } });

        return unwrapApiResponse(response);
      },
    }),
    {
      resources: [RESOURCE_TYPE.ORGANIZATION],
      scope: { type: "organization", organizationId },
    },
  );

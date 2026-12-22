import { queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import type { QueryOptionsInput } from "@/lib/react-query";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

type OrganizationAnonymizationBlacklistKey = {
  organizationId: string;
};

export const organizationAnonymizationBlacklistKeys = {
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

        // The terms as a save answers them, so a saved list can stand in for
        // the read; nothing here needs a row's id.
        return {
          entries: unwrapApiResponse(response).entries.map(
            ({ canonical, enabled, label, variants }) => ({
              canonical,
              enabled,
              label,
              variants,
            }),
          ),
        };
      },
    }),
    {
      resources: [RESOURCE_TYPE.ORGANIZATION],
      scope: { type: "organization", organizationId },
    },
  );

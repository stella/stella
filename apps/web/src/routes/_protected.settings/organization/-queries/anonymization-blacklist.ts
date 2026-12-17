import { queryOptions } from "@tanstack/react-query";

import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import type { QueryOptionsInput } from "@/lib/react-query";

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
  });

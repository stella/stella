import { queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import type { QueryOptionsInput } from "@/lib/react-query";
import { organizationSettingsQueryRoot } from "@/lib/resource-query-roots.logic";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

type OrganizationDataBoxesKey = {
  organizationId: string;
};

export const organizationDataBoxesKeys = {
  all: [
    ...organizationSettingsQueryRoot(),
    "correspondence-data-boxes",
  ] as const,
  byOrganization: ({ organizationId }: OrganizationDataBoxesKey) => [
    ...organizationDataBoxesKeys.all,
    organizationId,
  ],
};

export const organizationDataBoxesOptions = ({
  organizationId,
}: QueryOptionsInput<OrganizationDataBoxesKey>) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: organizationDataBoxesKeys.byOrganization({ organizationId }),
      queryFn: async ({ signal }) =>
        unwrapApiResponse(
          await api["organization-settings"].correspondence["data-boxes"].get({
            fetch: { signal },
          }),
        ),
    }),
    {
      resources: [RESOURCE_TYPE.ORGANIZATION],
      scope: { type: "organization", organizationId },
    },
  );

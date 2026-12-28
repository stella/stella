import { queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract/resource-ref";
import { ORGANIZATION_SIGN_IN_HEADER } from "@stll/api-contract/sso-entry";
import { BETTER_AUTH_ORGANIZATION_OPTIONS } from "@stll/auth-model";

import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import { toAuthClientError } from "@/lib/errors/auth";
import { visitCursorPages } from "@/lib/infinite-query";
import { ROUTE_QUERY_STALE_TIME_MS } from "@/lib/react-query";
import { organizationQueryRoot } from "@/lib/resource-query-roots.logic";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

const ORGANIZATION_KEY_ROOT = organizationQueryRoot();

export const organizationKeys = {
  root: ORGANIZATION_KEY_ROOT,
  all: [...ORGANIZATION_KEY_ROOT, "full"],
  groups: [...ORGANIZATION_KEY_ROOT, "groups"],
  byOrganization: (organizationId: string) => [
    ...organizationKeys.all,
    organizationId,
  ],
  list: (userId: string) => [...organizationKeys.root, "list", userId],
};

/** Every organization the signed-in user belongs to.
 *
 * Single source for both the sidebar's active-organization label and its
 * organization switcher: `organization/list` returns the whole membership
 * list, so keying it per organization would issue one identical request per
 * consumer and blow the per-route network baseline. Consumers narrow to the
 * active organization client-side. */
export const organizationListOptions = (userId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: organizationKeys.list(userId),
      queryFn: async () => {
        const { authClient } = await import("@/lib/auth-client");
        let throughCompany = false;
        const result = await authClient.organization.list({
          fetchOptions: {
            onSuccess: ({ response }) => {
              throughCompany =
                response.headers.get(ORGANIZATION_SIGN_IN_HEADER) === "company";
            },
          },
        });

        if (result.error) {
          throw toAuthClientError(result.error);
        }

        return result.data.map((organization) => ({
          ...organization,
          ...(throughCompany ? { signIn: "company" as const } : {}),
        }));
      },
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    {
      resources: [RESOURCE_TYPE.ORGANIZATION],
      scope: { type: "user", userId },
    },
  );

export const organizationOptions = (organizationId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: organizationKeys.byOrganization(organizationId),
      queryFn: async () => {
        const { authClient } = await import("@/lib/auth-client");
        const result = await authClient.organization.getFullOrganization({
          query: {
            membersLimit: BETTER_AUTH_ORGANIZATION_OPTIONS.membershipLimit,
          },
        });

        if (result.error) {
          throw toAuthClientError(result.error);
        }

        return result.data;
      },
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    {
      resources: [RESOURCE_TYPE.ORGANIZATION],
      scope: { type: "organization", organizationId },
    },
  );

const groupPage = async (signal: AbortSignal, cursor?: string) =>
  unwrapApiResponse(
    await api["organization-settings"].groups.get({
      query: cursor ? { cursor } : {},
      fetch: { signal },
    }),
  );

const listOrganizationGroups = async (signal: AbortSignal) => {
  // A rename during pagination can move a group to a later page.
  const groups = new Map<
    string,
    Awaited<ReturnType<typeof groupPage>>["groups"][number]
  >();
  await visitCursorPages({
    getPage: async (cursor) => await groupPage(signal, cursor),
    visit: (page) => {
      for (const group of page.groups) {
        groups.set(group.id, group);
      }
    },
  });
  return { groups: [...groups.values()] };
};

export type OrganizationGroup = Awaited<
  ReturnType<typeof listOrganizationGroups>
>["groups"][number];

export const organizationGroupsOptions = ({
  organizationId,
  userId,
}: {
  organizationId: string;
  userId: string;
}) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: [...organizationKeys.groups, organizationId, userId] as const,
      queryFn: async ({ signal }) => await listOrganizationGroups(signal),
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    {
      resources: [RESOURCE_TYPE.ORGANIZATION],
      scope: { type: "organization", organizationId, userId },
    },
  );

import { queryOptions } from "@tanstack/react-query";
import { panic } from "better-result";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import { billingCodesQueryRoot } from "@/lib/resource-query-roots.logic";
import { toSafeId } from "@/lib/safe-id";
import { RATE_OWNER_SCOPE } from "@/lib/workspaces/queries/rate-owner";
import type { BillingCodeSource } from "@/lib/workspaces/queries/rate-owner";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

const BILLING_CODE_QUERY_MODE = {
  ACTIVE: "active",
  ALL: "all",
} as const;

type BillingCodeType = "task" | "activity";

type BillingCodesListParams = {
  owner: BillingCodeSource;
  type: BillingCodeType | undefined;
  mode: (typeof BILLING_CODE_QUERY_MODE)[keyof typeof BILLING_CODE_QUERY_MODE];
};

const billingCodesKey = ({ owner, type, mode }: BillingCodesListParams) => {
  switch (owner.scope) {
    case RATE_OWNER_SCOPE.MATTER:
      return [...billingCodesQueryRoot(owner.workspaceId), type, mode];
    case RATE_OWNER_SCOPE.ORGANIZATION:
      return ["team-billing-codes", owner.organizationId, type, mode];
    default:
      owner satisfies never;
      return panic("Unknown billing code owner scope");
  }
};

const readBillingCodes = async (
  { owner, type, mode }: BillingCodesListParams,
  signal: AbortSignal,
) => {
  const query = {
    ...(type !== undefined && { type }),
    ...(mode === BILLING_CODE_QUERY_MODE.ACTIVE && { active: true }),
  };
  switch (owner.scope) {
    case RATE_OWNER_SCOPE.MATTER:
      return unwrapApiResponse(
        await api["billing-codes"]({
          workspaceId: toSafeId<"workspace">(owner.workspaceId),
        }).get({ query, fetch: { signal } }),
      ).items;
    case RATE_OWNER_SCOPE.ORGANIZATION:
      return unwrapApiResponse(
        await api["firm-billing-codes"].get({
          grant: owner.grant,
          query,
          fetch: { signal },
        }),
      ).items;
    default:
      owner satisfies never;
      return panic("Unknown billing code owner scope");
  }
};

const codeListOptions = (params: BillingCodesListParams) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: billingCodesKey(params),
      queryFn: async ({ signal }) => await readBillingCodes(params, signal),
    }),
    {
      resources: [RESOURCE_TYPE.BILLING_CODE],
      // A matter lists its own codes and the team's, whose writes reach it
      // through the organization event; the team lists only its own.
      scope:
        params.owner.scope === RATE_OWNER_SCOPE.MATTER
          ? { type: "workspace", workspaceId: params.owner.workspaceId }
          : {
              type: "organization",
              organizationId: params.owner.organizationId,
            },
      organizationReads: [RESOURCE_TYPE.BILLING_CODE],
    },
  );

export const billingCodesOptions = (
  owner: BillingCodeSource,
  type?: BillingCodeType,
) => codeListOptions({ owner, type, mode: BILLING_CODE_QUERY_MODE.ACTIVE });

export const billingCodesManagementOptions = (
  owner: BillingCodeSource,
  type: BillingCodeType,
) => codeListOptions({ owner, type, mode: BILLING_CODE_QUERY_MODE.ALL });

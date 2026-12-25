import { queryOptions } from "@tanstack/react-query";
import { panic } from "better-result";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import type {
  BillingReadGrant,
  RateCardReadGrant,
} from "@/lib/organization/permissions/permission-grant";
import { ratesQueryRoot } from "@/lib/resource-query-roots.logic";
import { toSafeId } from "@/lib/safe-id";
import { RATE_OWNER_SCOPE } from "@/lib/workspaces/queries/rate-owner";
import type {
  RateCardOwner,
  RateOwner,
} from "@/lib/workspaces/queries/rate-owner";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

const ratesKeys = {
  all: ratesQueryRoot,
  tables: (workspaceId: string) => [...ratesKeys.all(workspaceId), "tables"],
  entries: (workspaceId: string, rateTableId: string) => [
    ...ratesKeys.all(workspaceId),
    "entries",
    rateTableId,
  ],
  resolve: ({
    workspaceId,
    userId,
    date,
    activityCode,
  }: ResolvedRateLookup) => [
    ...ratesKeys.all(workspaceId),
    "resolve",
    userId,
    date,
    activityCode,
  ],
};

/** Team and client cards, under the organization that holds them. */
const rateCardKeys = {
  all: (organizationId: string) => ["rate-cards", organizationId],
  tables: (owner: RateCardOwner) => {
    switch (owner.scope) {
      case RATE_OWNER_SCOPE.ORGANIZATION:
        return [
          ...rateCardKeys.all(owner.organizationId),
          "tables",
          owner.scope,
        ];
      case RATE_OWNER_SCOPE.CLIENT:
        return [
          ...rateCardKeys.all(owner.organizationId),
          "tables",
          owner.scope,
          owner.clientId,
        ];
      default:
        owner satisfies never;
        return panic("Unknown rate card owner scope");
    }
  },
  entries: (organizationId: string, rateTableId: string) => [
    ...rateCardKeys.all(organizationId),
    "entries",
    rateTableId,
  ],
};

const rateTablesKey = (owner: RateOwner) => {
  switch (owner.scope) {
    case RATE_OWNER_SCOPE.MATTER:
      return ratesKeys.tables(owner.workspaceId);
    case RATE_OWNER_SCOPE.ORGANIZATION:
    case RATE_OWNER_SCOPE.CLIENT:
      return rateCardKeys.tables(owner);
    default:
      owner satisfies never;
      return panic("Unknown rate owner scope");
  }
};

/** The rate editors read both a matter's tables and the cards behind them. */
type RateTablesOptions = { owner: RateOwner };

const readRateTables = async (
  { grant, owner }: RateTablesOptions & { grant: RateCardReadGrant },
  signal: AbortSignal,
) => {
  switch (owner.scope) {
    case RATE_OWNER_SCOPE.MATTER:
      return unwrapApiResponse(
        await api
          .rates({ workspaceId: toSafeId<"workspace">(owner.workspaceId) })
          .get({ grant, fetch: { signal } }),
      ).items;
    case RATE_OWNER_SCOPE.ORGANIZATION:
      return unwrapApiResponse(
        await api["rate-cards"].get({
          grant,
          query: { scope: owner.scope },
          fetch: { signal },
        }),
      ).items;
    case RATE_OWNER_SCOPE.CLIENT:
      return unwrapApiResponse(
        await api["rate-cards"].get({
          grant,
          query: { scope: owner.scope, clientId: owner.clientId },
          fetch: { signal },
        }),
      ).items;
    default:
      owner satisfies never;
      return panic("Unknown rate owner scope");
  }
};

export const rateTablesOptions = (
  grant: RateCardReadGrant,
  { owner }: RateTablesOptions,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: rateTablesKey(owner),
      queryFn: async ({ signal }) =>
        await readRateTables({ grant, owner }, signal),
    }),
    {
      // Not refreshed by contact: the client of a card is only looked up, never shown.
      // Organization events left out for rate_table: a matter lists its own tables; the organization's cards are read for the organization.
      // Organization events left out for rate_entry: a matter lists its own tables; the organization's cards are read for the organization.
      resources: [RESOURCE_TYPE.RATE_TABLE, RESOURCE_TYPE.RATE_ENTRY],
      // A matter table changes with its matter; a card with its organization.
      scope:
        owner.scope === RATE_OWNER_SCOPE.MATTER
          ? { type: "workspace", workspaceId: owner.workspaceId }
          : { type: "organization", organizationId: owner.organizationId },
    },
  );

type RateEntriesOptions = {
  owner: RateOwner;
  rateTableId: string;
};

type ReadRateEntriesOptions = RateEntriesOptions & {
  grant: RateCardReadGrant;
  signal: AbortSignal;
};

const readRateEntries = async ({
  grant,
  owner,
  rateTableId,
  signal,
}: ReadRateEntriesOptions) => {
  const tableId = toSafeId<"rateTable">(rateTableId);
  switch (owner.scope) {
    case RATE_OWNER_SCOPE.MATTER:
      return unwrapApiResponse(
        await api
          .rates({ workspaceId: toSafeId<"workspace">(owner.workspaceId) })({
            rateTableId: tableId,
          })
          .entries.get({ grant, fetch: { signal } }),
      ).items;
    case RATE_OWNER_SCOPE.ORGANIZATION:
    case RATE_OWNER_SCOPE.CLIENT:
      return unwrapApiResponse(
        await api["rate-cards"]({ rateTableId: tableId }).entries.get({
          grant,
          fetch: { signal },
        }),
      ).items;
    default:
      owner satisfies never;
      return panic("Unknown rate owner scope");
  }
};

const rateEntriesKey = ({ owner, rateTableId }: RateEntriesOptions) => {
  switch (owner.scope) {
    case RATE_OWNER_SCOPE.MATTER:
      return ratesKeys.entries(owner.workspaceId, rateTableId);
    case RATE_OWNER_SCOPE.ORGANIZATION:
    case RATE_OWNER_SCOPE.CLIENT:
      return rateCardKeys.entries(owner.organizationId, rateTableId);
    default:
      owner satisfies never;
      return panic("Unknown rate owner scope");
  }
};

export const rateEntriesOptions = (
  grant: RateCardReadGrant,
  options: RateEntriesOptions,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: rateEntriesKey(options),
      queryFn: async ({ signal }) =>
        await readRateEntries({ ...options, grant, signal }),
      enabled: options.rateTableId.length > 0,
    }),
    {
      // An entry shows the code and name of its activity.
      // Organization events left out for rate_table: a matter lists its own tables; the organization's cards are read for the organization.
      // Organization events left out for rate_entry: a matter lists its own tables; the organization's cards are read for the organization.
      resources: [
        RESOURCE_TYPE.RATE_TABLE,
        RESOURCE_TYPE.RATE_ENTRY,
        RESOURCE_TYPE.BILLING_CODE,
      ],
      scope:
        options.owner.scope === RATE_OWNER_SCOPE.MATTER
          ? { type: "workspace", workspaceId: options.owner.workspaceId }
          : {
              type: "organization",
              organizationId: options.owner.organizationId,
            },
      organizationReads: [RESOURCE_TYPE.BILLING_CODE],
    },
  );

type ResolvedRateLookup = {
  workspaceId: string;
  userId: string;
  date: string;
  activityCode: string;
};

export type ResolvedRateOptions = ResolvedRateLookup & {
  grant: BillingReadGrant;
};

export const resolvedRateOptions = (
  grant: BillingReadGrant,
  { workspaceId, userId, date, activityCode }: ResolvedRateLookup,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: ratesKeys.resolve({ workspaceId, userId, date, activityCode }),
      queryFn: async ({ signal }) => {
        const response = await api
          .rates({ workspaceId: toSafeId<"workspace">(workspaceId) })
          .resolve.get({
            grant,
            query: {
              userId: toSafeId<"user">(userId),
              date,
              ...(activityCode && { activityCode }),
            },
            fetch: { signal },
          });

        return unwrapApiResponse(response);
      },
      enabled: userId.length > 0 && date.length > 0,
    }),
    {
      // The matter's client and tables, the organization's cards and the
      // person's role decide the rate.
      // Organization events left out for workspace: a matter's status and members decide no rate.
      resources: [
        RESOURCE_TYPE.RATE_TABLE,
        RESOURCE_TYPE.RATE_ENTRY,
        RESOURCE_TYPE.BILLING_CODE,
        RESOURCE_TYPE.WORKSPACE,
      ],
      scope: { type: "workspace", workspaceId },
      organizationReads: [
        RESOURCE_TYPE.RATE_TABLE,
        RESOURCE_TYPE.RATE_ENTRY,
        RESOURCE_TYPE.BILLING_CODE,
        RESOURCE_TYPE.ORGANIZATION,
      ],
    },
  );

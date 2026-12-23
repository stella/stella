import { queryOptions } from "@tanstack/react-query";
import { panic } from "better-result";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import { ratesQueryRoot } from "@/lib/resource-query-roots.logic";
import { toSafeId } from "@/lib/safe-id";
import { RATE_OWNER_SCOPE } from "@/lib/workspaces/queries/rate-owner";
import type {
  RateCardOwner,
  RateOwner,
} from "@/lib/workspaces/queries/rate-owner";
import type { RateReadGrant } from "@/lib/workspaces/queries/rate-read-grant";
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

const readRateTables = async (owner: RateOwner, signal: AbortSignal) => {
  switch (owner.scope) {
    case RATE_OWNER_SCOPE.MATTER:
      return unwrapApiResponse(
        await api
          .rates({ workspaceId: toSafeId<"workspace">(owner.workspaceId) })
          .get({ fetch: { signal } }),
      ).items;
    case RATE_OWNER_SCOPE.ORGANIZATION:
      return unwrapApiResponse(
        await api["rate-cards"].get({
          query: { scope: owner.scope },
          fetch: { signal },
        }),
      ).items;
    case RATE_OWNER_SCOPE.CLIENT:
      return unwrapApiResponse(
        await api["rate-cards"].get({
          query: { scope: owner.scope, clientId: owner.clientId },
          fetch: { signal },
        }),
      ).items;
    default:
      owner satisfies never;
      return panic("Unknown rate owner scope");
  }
};

export const rateTablesOptions = (owner: RateOwner) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: rateTablesKey(owner),
      queryFn: async ({ signal }) => await readRateTables(owner, signal),
    }),
    {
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

const readRateEntries = async (
  { owner, rateTableId }: RateEntriesOptions,
  signal: AbortSignal,
) => {
  const tableId = toSafeId<"rateTable">(rateTableId);
  switch (owner.scope) {
    case RATE_OWNER_SCOPE.MATTER:
      return unwrapApiResponse(
        await api
          .rates({ workspaceId: toSafeId<"workspace">(owner.workspaceId) })({
            rateTableId: tableId,
          })
          .entries.get({ fetch: { signal } }),
      ).items;
    case RATE_OWNER_SCOPE.ORGANIZATION:
    case RATE_OWNER_SCOPE.CLIENT:
      return unwrapApiResponse(
        await api["rate-cards"]({ rateTableId: tableId }).entries.get({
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

export const rateEntriesOptions = (options: RateEntriesOptions) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: rateEntriesKey(options),
      queryFn: async ({ signal }) => await readRateEntries(options, signal),
      enabled: options.rateTableId.length > 0,
    }),
    {
      resources: [RESOURCE_TYPE.RATE_TABLE, RESOURCE_TYPE.RATE_ENTRY],
      scope:
        options.owner.scope === RATE_OWNER_SCOPE.MATTER
          ? { type: "workspace", workspaceId: options.owner.workspaceId }
          : {
              type: "organization",
              organizationId: options.owner.organizationId,
            },
    },
  );

type ResolvedRateLookup = {
  workspaceId: string;
  userId: string;
  date: string;
  activityCode: string;
};

/** Rates are refused to members without billing access, so a lookup carries
 * the proof that this one has it (`useRateReadAccess`). */
export type ResolvedRateOptions = ResolvedRateLookup & {
  grant: RateReadGrant;
};

export const resolvedRateOptions = ({
  workspaceId,
  userId,
  date,
  activityCode,
}: ResolvedRateOptions) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: ratesKeys.resolve({ workspaceId, userId, date, activityCode }),
      queryFn: async ({ signal }) => {
        const response = await api
          .rates({ workspaceId: toSafeId<"workspace">(workspaceId) })
          .resolve.get({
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
      resources: [RESOURCE_TYPE.RATE_TABLE, RESOURCE_TYPE.RATE_ENTRY],
      scope: { type: "workspace", workspaceId },
    },
  );

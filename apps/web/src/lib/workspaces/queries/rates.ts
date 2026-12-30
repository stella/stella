import { queryOptions } from "@tanstack/react-query";
import { panic, Result } from "better-result";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { api } from "@/lib/api";
import { STALE_TIME } from "@/lib/consts";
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
  period: (
    workspaceId: string,
    rateTableId: string,
    userId: string,
    date: string,
  ) => [...ratesKeys.entries(workspaceId, rateTableId), "period", userId, date],
  suggestions: (
    viewerUserId: string,
    { workspaceId, userId, date }: Omit<ResolvedRateLookup, "activityCode">,
  ) => [
    ...ratesKeys.all(workspaceId),
    "suggestions",
    viewerUserId,
    userId,
    date,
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
      resources: [RESOURCE_TYPE.RATE_TABLE, RESOURCE_TYPE.RATE_ENTRY],
      // A matter table changes with its matter; a card with its organization.
      scope:
        owner.scope === RATE_OWNER_SCOPE.MATTER
          ? { type: "workspace", workspaceId: owner.workspaceId }
          : { type: "organization", organizationId: owner.organizationId },
    },
  );

// Bound look-ahead on unusually small tenant pages. The write still
// checks for overlapping periods when the list is incomplete.
const MAX_PERIOD_PAGES = 10;
type RateEntriesOptions = {
  period?: { userId: string; date: string };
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
  period,
  signal,
}: ReadRateEntriesOptions) => {
  const tableId = toSafeId<"rateTable">(rateTableId);
  switch (owner.scope) {
    case RATE_OWNER_SCOPE.MATTER: {
      const entries = api.rates({
        workspaceId: toSafeId<"workspace">(owner.workspaceId),
      })({ rateTableId: tableId }).entries;
      const read = async (cursor?: string) =>
        unwrapApiResponse(
          await entries.get({
            grant,
            fetch: { signal },
            query: cursor ? { cursor } : {},
          }),
        );
      if (!period) {
        return (await read()).items;
      }
      const lines: Awaited<ReturnType<typeof read>>["items"][number][] = [];
      let cursor: string | undefined;
      for (let index = 0; index < MAX_PERIOD_PAGES; index++) {
        const currentCursor = cursor;
        const next = await Result.tryPromise(
          async () => await read(currentCursor),
        );
        if (next.isErr()) {
          signal.throwIfAborted();
          break;
        }
        const page = next.value;
        for (const line of page.items) {
          lines.push(line);
        }
        if (
          !page.nextCursor ||
          page.items.some(
            (line) =>
              line.userId === period.userId &&
              line.activityCodeId === null &&
              line.effectiveFrom > period.date,
          )
        ) {
          break;
        }
        cursor = page.nextCursor;
      }
      return lines;
    }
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
      queryKey:
        options.period && options.owner.scope === RATE_OWNER_SCOPE.MATTER
          ? ratesKeys.period(
              options.owner.workspaceId,
              options.rateTableId,
              options.period.userId,
              options.period.date,
            )
          : rateEntriesKey(options),
      queryFn: async ({ signal }) =>
        await readRateEntries({ ...options, grant, signal }),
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

export type ResolvedRateOptions = ResolvedRateLookup & {
  grant: BillingReadGrant;
};

export const rateSuggestionsOptions = (
  grant: RateCardReadGrant,
  viewerUserId: string,
  lookup: Omit<ResolvedRateLookup, "activityCode">,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: ratesKeys.suggestions(viewerUserId, lookup),
      queryFn: async ({ signal }) => {
        const response = await api
          .rates({ workspaceId: toSafeId<"workspace">(lookup.workspaceId) })
          .suggestions.get({
            grant,
            query: {
              userId: toSafeId<"user">(lookup.userId),
              date: lookup.date,
            },
            fetch: { signal },
          });
        return unwrapApiResponse(response).items;
      },
      retry: false,
      gcTime: 0,
      staleTime: 0,
    }),
    {
      resources: [RESOURCE_TYPE.RATE_TABLE, RESOURCE_TYPE.RATE_ENTRY],
      scope: { type: "workspace", workspaceId: lookup.workspaceId },
    },
  );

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
      // A missing rate blocks saving, and whoever adds one may do it in another
      // tab: coming back to the form always reads it again.
      staleTime: ({ state }) =>
        state.data?.hourlyRate === null ? 0 : STALE_TIME.FIVE.MINUTES,
    }),
    {
      resources: [RESOURCE_TYPE.RATE_TABLE, RESOURCE_TYPE.RATE_ENTRY],
      scope: { type: "workspace", workspaceId },
    },
  );

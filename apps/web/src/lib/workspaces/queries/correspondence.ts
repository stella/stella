import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";
import type {
  CorrespondenceAddress,
  CorrespondenceAddressResponse,
  CorrespondenceAuthResult,
  CorrespondenceCoverings,
  CorrespondenceDetailResponse,
  CorrespondenceHandlingState,
  CorrespondenceListResponse,
} from "@stll/api-contract/correspondence";

import type { TranslationKey } from "@/i18n/types";
import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import { ROUTE_QUERY_STALE_TIME_MS } from "@/lib/react-query";
import { correspondenceQueryRoot } from "@/lib/resource-query-roots.logic";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

const getInitialCorrespondencePageParam = (): string | undefined => undefined;

export const CORRESPONDENCE_STATE_LABEL_KEYS = {
  new: "inbox.view.new",
  handled: "correspondence.states.handled",
} as const satisfies Record<CorrespondenceHandlingState, TranslationKey>;

export const CORRESPONDENCE_AUTH_LABEL_KEYS = {
  pass: "correspondence.authResults.pass",
  fail: "correspondence.authResults.fail",
  none: "correspondence.authResults.none",
  unknown: "correspondence.authResults.unknown",
} as const satisfies Record<CorrespondenceAuthResult, TranslationKey>;

export const correspondenceKeys = {
  all: correspondenceQueryRoot,
  infinite: (workspaceId: string, limit: number) =>
    [...correspondenceKeys.all(workspaceId), "infinite", { limit }] as const,
  byId: (workspaceId: string, id: string) =>
    [...correspondenceKeys.all(workspaceId), id] as const,
  address: (workspaceId: string) =>
    [...correspondenceKeys.all(workspaceId), "address"] as const,
};

export const uniqueCorrespondenceAddresses = (
  addresses: CorrespondenceAddress[],
) => {
  const seen = new Set<string>();
  return addresses.filter(({ address }) => {
    const key = address.toLowerCase();
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
};

/** Page size of the matter's correspondence list; the view loader prefetches
 *  the same first page. */
export const CORRESPONDENCE_PAGE_SIZE = 50;

const NO_COVERINGS: CorrespondenceCoverings = { total: 0, items: [] };

/**
 * A record whose answer says nothing of coverings has none. They are optional
 * while API and web revisions overlap during a rolling deploy; remove once
 * `coverings` is part of the minimum supported API contract.
 */
const withStatedCoverings = <
  TRecord extends { coverings?: CorrespondenceCoverings },
>(
  record: TRecord,
) => ({ coverings: NO_COVERINGS, ...record });

export const correspondenceInfiniteOptions = (
  workspaceId: string,
  limit: number,
) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: correspondenceKeys.infinite(workspaceId, limit),
      queryFn: async ({
        pageParam,
        signal,
      }): Promise<CorrespondenceListResponse> => {
        const response = await api
          .workspaces({ workspaceId })
          .correspondence.get({
            query: {
              limit,
              ...(pageParam === undefined ? {} : { cursor: pageParam }),
            },
            fetch: { signal },
          });
        const page = unwrapApiResponse(response);
        return { ...page, items: page.items.map(withStatedCoverings) };
      },
      initialPageParam: getInitialCorrespondencePageParam(),
      getNextPageParam: (page) => page.nextCursor ?? undefined,
    }),
    {
      resources: [RESOURCE_TYPE.CORRESPONDENCE],
      scope: { type: "workspace", workspaceId },
    },
  );

export const correspondenceByIdOptions = (
  workspaceId: string,
  correspondenceId: string,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: correspondenceKeys.byId(workspaceId, correspondenceId),
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
      queryFn: async ({ signal }): Promise<CorrespondenceDetailResponse> => {
        const response = await api
          .workspaces({ workspaceId })
          .correspondence({ correspondenceId })
          .get({ fetch: { signal } });
        const message = unwrapApiResponse(response);
        return { ...message, record: withStatedCoverings(message.record) };
      },
    }),
    {
      resources: [RESOURCE_TYPE.CORRESPONDENCE],
      scope: { type: "workspace", workspaceId },
    },
  );

export const correspondenceAddressState = (
  data: CorrespondenceAddressResponse,
) => {
  if (data.setupHint !== null) {
    return { status: "unconfigured" } as const;
  }
  return { status: "configured", address: data.address } as const;
};

export const correspondenceAddressOptions = (workspaceId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: correspondenceKeys.address(workspaceId),
      select: correspondenceAddressState,
      queryFn: async ({ signal }): Promise<CorrespondenceAddressResponse> => {
        const response = await api
          .workspaces({ workspaceId })
          .correspondence.address.get({ fetch: { signal } });
        return unwrapApiResponse(response);
      },
    }),
    {
      resources: [RESOURCE_TYPE.CORRESPONDENCE],
      scope: { type: "workspace", workspaceId },
    },
  );

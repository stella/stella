import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";

import type { ContactType } from "@stll/api-contract";
import { clampSearchQueryParam } from "@stll/api-contract/limits";

import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import { stringCursorSeed } from "@/lib/infinite-query";
import { ROUTE_QUERY_STALE_TIME_MS } from "@/lib/react-query";
import { contactsQueryRoot } from "@/lib/resource-query-roots.logic";

type ContactsListKey = {
  type?: ContactType | undefined;
  q?: string | undefined;
};

export const contactsKeys = {
  all: contactsQueryRoot(),
  scoped: (activeOrganizationId: string) => [
    ...contactsKeys.all,
    activeOrganizationId,
  ],
  lists: (activeOrganizationId: string) => [
    ...contactsKeys.scoped(activeOrganizationId),
    "list",
  ],
  list: (activeOrganizationId: string, { type, q }: ContactsListKey) => [
    ...contactsKeys.lists(activeOrganizationId),
    { type, q },
  ],
  byId: (activeOrganizationId: string, contactId: string) => [
    ...contactsKeys.scoped(activeOrganizationId),
    contactId,
  ],
};

export const contactsOptions = (
  activeOrganizationId: string,
  filters: ContactsListKey = {},
) =>
  infiniteQueryOptions({
    queryKey: contactsKeys.list(activeOrganizationId, filters),
    initialPageParam: stringCursorSeed(),
    staleTime: ROUTE_QUERY_STALE_TIME_MS,
    queryFn: async ({ signal, pageParam }) => {
      const response = await api.contacts.get({
        query: {
          limit: 50,
          ...(pageParam !== undefined && { cursor: pageParam }),
          ...(filters.type !== undefined && { type: filters.type }),
          ...(filters.q !== undefined && {
            q: clampSearchQueryParam(filters.q),
          }),
        },
        fetch: { signal },
      });

      return unwrapApiResponse(response);
    },
    getNextPageParam: ({ nextCursor }) => nextCursor ?? undefined,
  });

export const contactOptions = (
  activeOrganizationId: string,
  contactId: string,
) =>
  queryOptions({
    queryKey: contactsKeys.byId(activeOrganizationId, contactId),
    staleTime: ROUTE_QUERY_STALE_TIME_MS,
    queryFn: async ({ signal }) => {
      const response = await api
        .contacts({ contactId })
        .get({ fetch: { signal } });

      return unwrapApiResponse(response);
    },
  });

import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { INBOX_ITEM_TYPE } from "@stll/api-contract/inbox";
import type { InboxList } from "@stll/api-contract/inbox";
import type { SignalView } from "@stll/api-contract/signals";

import { api } from "@/lib/api";
import { STALE_TIME } from "@/lib/consts";
import { unwrapApiResponse } from "@/lib/errors/api";
import { stringCursorSeed } from "@/lib/infinite-query";
import { toSafeId } from "@/lib/safe-id";
import { myWorkKeys } from "@/lib/workspaces/queries/my-work";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

export type InboxView = SignalView;

const INBOX_STALE_TIME_MS = 60 * 1000;

// Lives outside the route slice so every surface that mutates a signal
// (feed, inspector view, sidebar badge) invalidates the same root. It nests
// under the work root because the badge counts due tasks too: every task
// mutation already invalidates `myWorkKeys.all`.
export const inboxKeys = {
  all: (organizationId: string, userId: string) =>
    [...myWorkKeys.all, "inbox", organizationId, userId] as const,
  count: (organizationId: string, userId: string) =>
    [...inboxKeys.all(organizationId, userId), "count"] as const,
  detail: (organizationId: string, userId: string, signalId: string) =>
    [...inboxKeys.all(organizationId, userId), "detail", signalId] as const,
};

/** Tabs and menu share one count on the organization's calendar day. */
export const inboxCountOptions = (organizationId: string, userId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: inboxKeys.count(organizationId, userId),
      queryFn: async ({ signal }) =>
        unwrapApiResponse(
          await api.inbox.count.get({ query: {}, fetch: { signal } }),
        ),
      staleTime: INBOX_STALE_TIME_MS,
      refetchInterval: STALE_TIME.FIVE.MINUTES,
    }),
    {
      // A deleted matter takes its signals along.
      resources: [
        RESOURCE_TYPE.ENTITY,
        RESOURCE_TYPE.SIGNAL,
        RESOURCE_TYPE.WORKSPACE,
      ],
      scope: { type: "organization", organizationId, userId },
    },
  );

export const inboxSignalOptions = (
  organizationId: string,
  userId: string,
  signalId: string,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: inboxKeys.detail(organizationId, userId, signalId),
      queryFn: async ({ signal }) =>
        unwrapApiResponse(
          await api
            .signals({ signalId: toSafeId<"signal">(signalId) })
            .get({ fetch: { signal } }),
        ),
      staleTime: INBOX_STALE_TIME_MS,
    }),
    {
      // It names its assignee while they are a member.
      resources: [
        RESOURCE_TYPE.SIGNAL,
        RESOURCE_TYPE.ENTITY,
        RESOURCE_TYPE.WORKSPACE,
        RESOURCE_TYPE.USER,
        RESOURCE_TYPE.ORGANIZATION,
      ],
      scope: { type: "organization", organizationId, userId },
    },
  );

/** Derived from the API client's response type. */
type DetailQueryFn = NonNullable<
  ReturnType<typeof inboxSignalOptions>["queryFn"]
>;
export type InboxSignalDetail = NonNullable<Awaited<ReturnType<DetailQueryFn>>>;

/** A signal as lists carry it: without what only its own read answers. */
export type InboxSignal = Omit<InboxSignalDetail, "waitsForComputerUntil">;

const readPage = async (
  view: InboxList,
  cursor: string | undefined | null,
  signal: AbortSignal,
) =>
  unwrapApiResponse(
    await api.inbox.get({
      query: { view, ...(cursor ? { cursor } : {}) },
      fetch: { signal },
    }),
  );

export type InboxItem = Awaited<ReturnType<typeof readPage>>["items"][number];

export const inboxItemRef = (row: Pick<InboxItem, "id" | "type">) =>
  row.type === INBOX_ITEM_TYPE.TASK
    ? { type: INBOX_ITEM_TYPE.TASK, taskId: toSafeId<"entity">(row.id) }
    : { type: INBOX_ITEM_TYPE.SIGNAL, signalId: toSafeId<"signal">(row.id) };

/** One item as its list shows it now; null once the list does not hold it. */
export const inboxItemOptions = ({
  organizationId,
  userId,
  list,
  item,
}: {
  organizationId: string;
  userId: string;
  list: InboxList;
  item: Pick<InboxItem, "id" | "type">;
}) => {
  const ref = inboxItemRef(item);
  return resourceQueryOptions(
    queryOptions({
      queryKey: [
        ...inboxKeys.all(organizationId, userId),
        "item",
        list,
        ref,
      ] as const,
      queryFn: async ({ signal }) =>
        unwrapApiResponse(
          await api.inbox.item.get({
            query: { ...ref, view: list },
            fetch: { signal },
          }),
        ),
      staleTime: INBOX_STALE_TIME_MS,
      refetchInterval: STALE_TIME.FIVE.MINUTES,
    }),
    {
      resources: [
        RESOURCE_TYPE.ENTITY,
        RESOURCE_TYPE.SIGNAL,
        RESOURCE_TYPE.WORKSPACE,
        RESOURCE_TYPE.USER,
        RESOURCE_TYPE.ORGANIZATION,
      ],
      scope: { type: "organization", organizationId, userId },
    },
  );
};

export const inboxRecipientOptions = (
  organizationId: string,
  userId: string,
  { type, id }: Pick<InboxItem, "id" | "type">,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: [
        ...inboxKeys.all(organizationId, userId),
        "recipients",
        type,
        id,
      ] as const,
      queryFn: async ({ signal }) =>
        unwrapApiResponse(
          await api.inbox.recipients.get({
            query: inboxItemRef({ type, id }),
            fetch: { signal },
          }),
        ),
      gcTime: 0,
    }),
    {
      resources: [
        RESOURCE_TYPE.SIGNAL,
        RESOURCE_TYPE.ENTITY,
        RESOURCE_TYPE.WORKSPACE,
        RESOURCE_TYPE.USER,
        RESOURCE_TYPE.ORGANIZATION,
      ],
      scope: { type: "organization", organizationId, userId },
    },
  );

export const inboxPageOptions = (
  organizationId: string,
  userId: string,
  view: InboxList,
) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: [
        ...inboxKeys.all(organizationId, userId),
        "list",
        view,
      ] as const,
      initialPageParam: stringCursorSeed(),
      queryFn: async ({ signal, pageParam }) =>
        await readPage(view, pageParam, signal),
      getNextPageParam: ({ nextCursor }) => nextCursor ?? undefined,
      staleTime: INBOX_STALE_TIME_MS,
      refetchInterval: STALE_TIME.FIVE.MINUTES,
    }),
    {
      resources: [
        RESOURCE_TYPE.ENTITY,
        RESOURCE_TYPE.SIGNAL,
        RESOURCE_TYPE.WORKSPACE,
        RESOURCE_TYPE.USER,
        RESOURCE_TYPE.ORGANIZATION,
      ],
      scope: { type: "organization", organizationId, userId },
    },
  );

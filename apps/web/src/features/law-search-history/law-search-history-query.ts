import {
  CancelledError,
  type QueryClient,
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useMatch } from "@tanstack/react-router";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { RESOURCE_TYPE } from "@stll/api-contract";
import type { SafeId } from "@stll/api-contract/safe-id";
import {
  searchHistoryEntryMatch,
  searchHistoryPathCountry,
} from "@stll/api-contract/search-history-identity";
import { buildSearchHistoryTitle } from "@stll/api-contract/search-history-title";
import type { SearchHistoryTitleParts } from "@stll/api-contract/search-history-title";
import { Temporal } from "@stll/time";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import { useHydrated } from "@/hooks/use-hydrated";
import { browserStateStorage } from "@/lib/account/browser-storage";
import { userStorageKey } from "@/lib/account/user-scoped-storage";
import { api } from "@/lib/api";
import { fetchSession } from "@/lib/auth-queries";
import { sessionOptions } from "@/lib/auth-query-options";
import {
  APIError,
  shouldRetryAPIRequest,
  unwrapApiResponse,
} from "@/lib/errors/api";
import { readQueryResult } from "@/lib/errors/query-result";
import { notifyUserError } from "@/lib/errors/user-toast";
import { migrateLocalLawHistory } from "@/lib/law-search-history/law-search-history-import.logic";
import {
  LAW_HISTORY_DISPLAY_LIMIT,
  LAW_HISTORY_STORAGE_KEY,
  type LawRecentFilter,
  readLawRecent,
} from "@/lib/law-search-history/law-search-history.logic";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { useResourceQuery } from "@/lib/workspace-realtime";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

type HistoryInput = Parameters<(typeof api)["search-history"]["post"]>[0];
type SearchRecordInput = Extract<HistoryInput, { kind: "search" }>;
/** The jurisdiction a query is typed under, and the one Recent lists. */
export type LawHistoryCountry = SearchRecordInput["country"];
type LawHistoryList = {
  filter: LawRecentFilter;
  /** Omitted only where nothing reads the list (opened-document recording). */
  country: LawHistoryCountry | undefined;
};
type OpenedDocumentKind = Exclude<HistoryInput["kind"], "search">;
/** A decision or statute opened; the page that renders it supplies its path. */
type OpenedDocumentInput = {
  [Kind in OpenedDocumentKind]: Omit<
    Extract<HistoryInput, { kind: Kind }>,
    "title" | "path"
  > & { title: SearchHistoryTitleParts };
}[OpenedDocumentKind];
type HistoryRecordInput =
  SearchRecordInput | (OpenedDocumentInput & { path: string });
type LawHistoryScope = {
  userId: string | undefined;
  organizationId: string | null | undefined;
};
type LawHistoryOwner = {
  readonly userId: string;
  readonly organizationId: string;
};

/** Every history write names the account and organization that initiated it. */
const historyMutationRequest = (
  scope: LawHistoryOwner,
  signal?: AbortSignal,
) => ({
  query: {
    expectedUserId: scope.userId,
    expectedOrganizationId: scope.organizationId,
  },
  ...(signal === undefined ? {} : { fetch: { signal } }),
});
const historyScopeMatches = ({
  actual,
  expected,
}: {
  actual: LawHistoryOwner;
  expected: LawHistoryOwner;
}) =>
  actual.userId === expected.userId &&
  actual.organizationId === expected.organizationId;

export const lawHistoryKeys = {
  owner: (scope: LawHistoryScope) => ["law-search-history", scope],
  import: (scope: LawHistoryScope) => [
    ...lawHistoryKeys.owner(scope),
    "import",
  ],
  lists: (scope: LawHistoryScope) => [...lawHistoryKeys.owner(scope), "list"],
  list: ({
    scope,
    filter,
    country,
  }: { scope: LawHistoryScope } & LawHistoryList) => [
    ...lawHistoryKeys.lists(scope),
    filter,
    country ?? null,
  ],
};

/** The owner-scoped TanStack query shares this import across mounted readers. */
type ImportLocalLawHistoryOptions = {
  scope: LawHistoryOwner;
  signal: AbortSignal;
  isCurrentScope: () => boolean;
};

const importLocalLawHistory = async ({
  scope,
  signal,
  isCurrentScope,
}: ImportLocalLawHistoryOptions) => {
  const storage = browserStateStorage("local");
  const scopedKey = userStorageKey(LAW_HISTORY_STORAGE_KEY, {
    kind: "user",
    userId: scope.userId,
  });
  await migrateLocalLawHistory({
    storage,
    userKey: scopedKey,
    canRemove: () => !signal.aborted && isCurrentScope(),
    importEntries: async (entries) => {
      const clock = unwrapApiResponse(
        await api["search-history"]["import-clock"].get(
          historyMutationRequest(scope, signal),
        ),
      );
      unwrapApiResponse(
        await api["search-history"].import.post(
          {
            entries,
            clock,
            clientNow: Temporal.Now.instant().toString({
              fractionalSecondDigits: 3,
            }),
          },
          historyMutationRequest(scope, signal),
        ),
      );
    },
  });
};

const resolveLawHistoryOwner = ({ userId, organizationId }: LawHistoryScope) =>
  userId === undefined ||
  organizationId === null ||
  organizationId === undefined
    ? null
    : ({ userId, organizationId } as const);

const localLawHistoryImportOptions = (
  keyScope: LawHistoryScope,
  queryClient: QueryClient,
) => {
  const scope = resolveLawHistoryOwner(keyScope);
  return resourceQueryOptions(
    queryOptions({
      queryKey: lawHistoryKeys.import(scope ?? keyScope),
      enabled: scope !== null,
      retry: shouldRetryAPIRequest,
      staleTime: Infinity,
      queryFn: async ({ signal }) => {
        if (scope === null) {
          return null;
        }
        await importLocalLawHistory({
          scope: { userId: scope.userId, organizationId: scope.organizationId },
          signal,
          isCurrentScope: () => {
            const current = queryClient.getQueryData(sessionOptions.queryKey);
            return (
              current?.user.id === scope.userId &&
              current.session.activeOrganizationId === scope.organizationId
            );
          },
        });
        await queryClient.invalidateQueries({
          queryKey: lawHistoryKeys.lists(scope),
        });
        return null;
      },
    }),
    // Hands the entries this browser kept to the account, once.
    { type: "independent" },
  );
};

type HistoryWrite = { scope: LawHistoryOwner } & (
  | { type: "record"; entry: HistoryInput }
  | {
      type: "remove";
      entry: Parameters<typeof searchHistoryEntryMatch>[0] & {
        id: SafeId<"searchHistoryEntry">;
      };
    }
  | { type: "clear"; country: LawHistoryCountry }
);

type CoordinateHistoryWriteOptions = {
  write: HistoryWrite;
  queryClient: QueryClient;
  onError: (error: unknown) => void;
};

/** All interactive writes settle the shared import before changing its captured entries. */
const coordinateHistoryWrite = async ({
  write,
  queryClient,
  onError,
}: CoordinateHistoryWriteOptions) => {
  const storage = browserStateStorage("local");
  const snapshots = [
    userStorageKey(LAW_HISTORY_STORAGE_KEY, {
      kind: "user",
      userId: write.scope.userId,
    }),
    LAW_HISTORY_STORAGE_KEY,
  ].map((key) => ({ key, entries: readLawRecent(storage.getItem(key)) }));
  const localIdentity = (
    entry: (typeof snapshots)[number]["entries"][number],
  ) =>
    `${entry.kind}:${searchHistoryEntryMatch(entry.kind === "search" ? entry : { kind: entry.kind, documentId: entry.id })}`;
  const target =
    write.type === "clear"
      ? null
      : `${write.entry.kind}:${searchHistoryEntryMatch(write.entry)}`;
  const capturedMatches = new Set(
    write.type === "record"
      ? []
      : snapshots.flatMap(({ entries }) =>
          entries
            .filter(
              (entry) =>
                write.type !== "clear" ||
                entry.kind === "search" ||
                searchHistoryPathCountry(entry.path) === write.country,
            )
            .map(localIdentity)
            .filter((key) => target === null || key === target),
        ),
  );
  const importKey = localLawHistoryImportOptions(
    write.scope,
    queryClient,
  ).queryKey;
  const pendingImport = queryClient
    .getQueryCache()
    .find({ queryKey: importKey, exact: true })?.promise;
  // Aborting a request does not guarantee that its server write was aborted.
  if (pendingImport !== undefined) {
    const imported = await Result.tryPromise(async () => pendingImport);
    // Leaving the page cancels the import; it retries with the next read.
    if (
      Result.isError(imported) &&
      !(imported.error.cause instanceof CancelledError)
    ) {
      onError(imported.error);
    }
  }
  await sendHistoryWrite(write);
  // A rejected server write must leave the local batch available for import retry.
  for (const { key } of snapshots) {
    const current = readLawRecent(storage.getItem(key));
    const remaining = current.filter(
      (entry) => !capturedMatches.has(localIdentity(entry)),
    );
    if (remaining.length === current.length && write.type !== "clear") {
      continue;
    }
    if (remaining.length === 0) {
      storage.removeItem(key);
    } else {
      storage.setItem(key, JSON.stringify(remaining));
    }
  }
  // Retain failed imports with unrelated local entries so their retry remains available.
  if (snapshots.every(({ key }) => storage.getItem(key) === null)) {
    queryClient.setQueryData(importKey, null);
  }
};

const sendHistoryWrite = async (write: HistoryWrite) => {
  const request = historyMutationRequest(write.scope);
  switch (write.type) {
    case "record":
      unwrapApiResponse(await api["search-history"].post(write.entry, request));
      return;
    case "remove":
      unwrapApiResponse(
        await api["search-history"]({ entryId: write.entry.id }).delete(
          {},
          request,
        ),
      );
      return;
    case "clear":
      unwrapApiResponse(
        await api["search-history"].delete(
          {},
          { ...request, query: { ...request.query, country: write.country } },
        ),
      );
      return;
    default:
      write satisfies never;
      panic("Unhandled law history write");
  }
};

const useLawHistoryState = ({ filter, country }: LawHistoryList) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  // The public server render has no session. A list that hydrates after the
  // browser read it must render that same unknown visitor first.
  const hydrated = useHydrated();
  const sessionView = queryView(useQuery(sessionOptions));
  useQueryViewError(sessionView, "useLawHistory:query");
  const session =
    hydrated && sessionView.type === "items" ? sessionView.items : null;
  const userId = session?.user.id;
  const organizationId = session?.session.activeOrganizationId;
  const keyScope = { userId, organizationId };
  const scope = resolveLawHistoryOwner(keyScope);
  const enabled = scope !== null;
  const importQuery = useQuery(
    localLawHistoryImportOptions(keyScope, queryClient),
  );
  const importView = queryView(importQuery);
  useQueryViewError(importView, "useLawHistory:query-2");
  const query = useResourceQuery({
    // The person's own list. The page keeps it current after each entry.
    resourceReads: {
      resources: [RESOURCE_TYPE.USER],
      scope: { type: "user", userId: userId ?? "" },
    },
    queryKey: lawHistoryKeys.list({
      scope: scope ?? keyScope,
      filter,
      country,
    }),
    enabled,
    retry: false,
    queryFn: async ({ signal }) => {
      if (scope === null) {
        return [];
      }
      const originatingScope = {
        userId: scope.userId,
        organizationId: scope.organizationId,
      };
      const readPage = async () =>
        unwrapApiResponse(
          await api["search-history"].get({
            query: {
              limit: LAW_HISTORY_DISPLAY_LIMIT,
              ...(filter === "all" ? {} : { kind: filter }),
              ...(country === undefined ? {} : { country }),
            },
            fetch: { signal },
          }),
        );
      const page = await readPage();
      if (
        historyScopeMatches({ actual: page.scope, expected: originatingScope })
      ) {
        return page.items;
      }

      // Refresh the authoritative session once; foreign rows never enter this cache.
      const authoritativeSession = await fetchSession({
        bypassCookieCache: true,
      });
      signal.throwIfAborted();
      queryClient.setQueryData(sessionOptions.queryKey, authoritativeSession);
      if (
        authoritativeSession?.user.id !== originatingScope.userId ||
        authoritativeSession.session.activeOrganizationId !==
          originatingScope.organizationId
      ) {
        return readQueryResult(
          Result.err(
            new APIError({
              status: 409,
              message: t("lawHome.recentLoadFailed"),
            }),
          ),
        );
      }
      const refreshedPage = await readPage();
      if (
        !historyScopeMatches({
          actual: refreshedPage.scope,
          expected: originatingScope,
        })
      ) {
        return readQueryResult(
          Result.err(
            new APIError({
              status: 409,
              message: t("lawHome.recentLoadFailed"),
            }),
          ),
        );
      }
      return refreshedPage.items;
    },
  });
  const view = queryView(query);
  useQueryViewError(view, "useLawHistory:query-3");
  const onError = (error: unknown) => {
    notifyUserError(error, t("lawHome.recentUpdateFailed"));
  };
  const mutation = useMutation({
    mutationFn: async (write: HistoryWrite) =>
      coordinateHistoryWrite({ write, queryClient, onError }),
    onError,
    onSuccess: async (_, { scope: originatingScope }) => {
      await queryClient.invalidateQueries({
        queryKey: lawHistoryKeys.lists(originatingScope),
      });
    },
  });
  const recordEntry = useLatestCallback((entry: HistoryRecordInput) => {
    if (scope === null) {
      return;
    }
    switch (entry.kind) {
      case "search":
        mutation.mutate({ type: "record", scope, entry });
        return;
      case "decision":
      case "statute":
        mutation.mutate({
          type: "record",
          scope,
          entry: { ...entry, title: buildSearchHistoryTitle(entry.title) },
        });
        return;
      default:
        entry satisfies never;
        panic("Unhandled history record kind");
    }
  });
  const removeEntry = useLatestCallback(
    (entry: Extract<HistoryWrite, { type: "remove" }>["entry"]) => {
      if (scope === null) {
        return;
      }
      mutation.mutate({ type: "remove", scope, entry });
    },
  );
  const clearEntries = useLatestCallback(
    (capturedScope: LawHistoryOwner, options: { onSuccess: () => void }) => {
      mutation.mutate(
        {
          type: "clear",
          scope: capturedScope,
          country: country ?? panic("Country is required to clear history"),
        },
        options,
      );
    },
  );
  const list = (() => {
    switch (view.type) {
      case "items":
        return { status: "ready", entries: view.items } as const;
      case "empty":
        return { status: "ready", entries: [] } as const;
      case "pending":
        return { status: "pending" } as const;
      case "error":
        return { status: "error", error: view.error } as const;
      default:
        view satisfies never;
        return panic("Unhandled law history list state");
    }
  })();
  // Until the session says who is visiting (always so in the server render),
  // their history is unknown, not empty.
  const visitorList =
    !hydrated || sessionView.type === "pending"
      ? ({ status: "pending" } as const)
      : ({ status: "ready", entries: [] } as const);
  return {
    enabled,
    scope,
    list: enabled ? list : visitorList,
    importStatus: importView,
    record: { mutate: recordEntry },
    remove: { mutate: removeEntry, isPending: mutation.isPending },
    clear: { mutate: clearEntries, isPending: mutation.isPending },
  };
};

/** Opened documents record through `useRecordOpenedLawDocument` only. */
export const useLawHistory = (list: {
  filter: LawRecentFilter;
  country: LawHistoryCountry;
}) => {
  const { record, ...history } = useLawHistoryState(list);
  const searchRecord: { mutate: (entry: SearchRecordInput) => void } = record;
  return { ...history, record: searchRecord };
};

/**
 * Records a decision or statute as opened, under the path of the route match
 * that renders it. The router's location moves to the next URL as soon as a
 * navigation starts, while this page is still mounted, so reading it here
 * would file the document under the page being navigated to.
 */
export const useRecordOpenedLawDocument = (entry: OpenedDocumentInput) => {
  const { enabled, record } = useLawHistoryState({
    filter: "all",
    country: undefined,
  });
  const renderedPath = useMatch({
    strict: false,
    select: (match) => match.pathname,
  });
  const entryKey = JSON.stringify(entry);
  const recordOpened = useLatestCallback((path: string) => {
    record.mutate({ ...entry, path });
  });
  useExternalSyncEffect(() => {
    if (enabled) {
      recordOpened(renderedPath);
    }
  }, [enabled, recordOpened, renderedPath, entryKey]);
};

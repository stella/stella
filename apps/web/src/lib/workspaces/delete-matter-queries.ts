import { hashKey } from "@tanstack/react-query";
import type { Query, QueryClient } from "@tanstack/react-query";
import { Result } from "better-result";

import { VISIBLE_WORKSPACE_STATUSES } from "@stll/api-contract/workspace-status";

import { rootKeys } from "@/lib/account/auth-query-keys.logic";
import { detached } from "@/lib/detached";
import { APIError, toAPIError } from "@/lib/errors/api";
import { noteWithdrawnAnswer } from "@/lib/errors/use-visible-data";
import { isWorkspaceQueryKey } from "@/lib/workspace-realtime";
import {
  workspaceOptions,
  workspacesNavigationOptions,
  workspacesOptions,
  workspacesRouteOptions,
} from "@/lib/workspaces/queries";
import { isQueryInUse } from "@/lib/workspaces/queries-in-use";
import type { WorkspaceNavigationCaller } from "@/lib/workspaces/queries.logic";

const AUTH_QUERY_HASHES: ReadonlySet<string> = new Set(
  Object.values(rootKeys).map((queryKey) => hashKey(queryKey)),
);

const isPlainObject = (value: object): boolean => {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

/** Whether an answer names the matter. Files and class instances are opaque. */
const answerMentions = (answer: unknown, workspaceId: string): boolean => {
  const seen = new WeakSet<object>();
  const waiting: unknown[] = [answer];
  while (waiting.length > 0) {
    const value = waiting.pop();
    if (typeof value === "string" && value.includes(workspaceId)) {
      return true;
    }
    if (typeof value !== "object" || value === null || seen.has(value)) {
      continue;
    }
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) {
        waiting.push(item);
      }
    } else if (isPlainObject(value)) {
      for (const [key, item] of Object.entries(value)) {
        waiting.push(key, item);
      }
    }
  }
  return false;
};

const declaredScope = (query: Query) => {
  const reads = query.meta?.resourceReads;
  return reads === undefined || "type" in reads ? undefined : reads.scope;
};

const belongsToAnotherMatter = (query: Query, workspaceId: string): boolean => {
  const scope = declaredScope(query);
  return scope?.type === "workspace" && scope.workspaceId !== workspaceId;
};

/**
 * Whether the query reads the matter itself, as the matter's own views do. A
 * list that only takes the matter as its filter declares a wider scope.
 */
const readsTheMatter = (query: Query, workspaceId: string): boolean => {
  const scope = declaredScope(query);
  return scope === undefined
    ? isWorkspaceQueryKey(query.queryKey, workspaceId)
    : scope.type === "workspace" && scope.workspaceId === workspaceId;
};

const empty = (query: Query) => {
  // Not `reset()`: that cancels a read a page may be waiting for, and brings
  // back the data a restored query was created with.
  query.setState({
    data: undefined,
    dataUpdatedAt: 0,
    error: null,
    status: "pending",
  });
};

/** The matter list the query holds, if it holds one. */
const matterListIn = (queryClient: QueryClient, query: Query) => {
  const scope = declaredScope(query);
  if (scope?.type !== "organization") {
    return undefined;
  }
  for (const status of VISIBLE_WORKSPACE_STATUSES) {
    const { queryKey } = workspacesRouteOptions(scope.organizationId, status);
    if (hashKey(queryKey) === query.queryHash) {
      return queryClient.getQueryData(queryKey);
    }
  }
  return undefined;
};

/**
 * Takes the ended matter out of an answer at once. The matter list keeps its
 * other matters: the matters page suspends on it, and React hides a suspended
 * page together with the focus in it. The list is built field by field, so a
 * new field has to be judged here. `creationCapacity` is the organization's
 * limit and whether it is reached; it tells nothing of a single matter. Any
 * other answer may tell of the matter without naming it, and is emptied.
 */
const takeOut = (
  queryClient: QueryClient,
  query: Query,
  workspaceId: string,
) => {
  const list = matterListIn(queryClient, query);
  if (list !== undefined) {
    const rest = {
      creationCapacity: list.creationCapacity,
      workspaces: list.workspaces.filter(({ id }) => id !== workspaceId),
    } satisfies typeof list;
    if (!answerMentions(rest, workspaceId)) {
      query.setState({ data: rest, isInvalidated: true });
      return;
    }
  }
  empty(query);
};

const MATTER_NOT_FOUND_STATUS = 404;

/** A matter's pages on screen; "ended" once the matter closed under them. */
type MatterPage = { status: "open" | "ended" };

const matterPages = new WeakMap<QueryClient, Map<string, MatterPage>>();

/**
 * The matter's own queries no view holds. The page that is leaving held them,
 * or they were only cached.
 */
const removeUnheldMatterQueries = async (
  queryClient: QueryClient,
  workspaceId: string,
): Promise<void> => {
  const filters = {
    predicate: (query: Query) =>
      query.getObserversCount() === 0 && readsTheMatter(query, workspaceId),
  };
  await queryClient.cancelQueries(filters);
  queryClient.removeQueries(filters);
};

/**
 * Gives a view outside the matter's pages, such as a preview or a link, the
 * answer the server has for the matter now, without asking: a removed or an
 * emptied query would be read again by every view that holds it.
 */
const refuse = (query: Query): void => {
  detached(
    query.cancel({ revert: true, silent: true }),
    "ended-matters.stop-read",
  );
  // A suspense view has no state of its own for a refusal: it would hand its
  // whole page to the error screen. It keeps what it shows until it reads.
  const keepsAnswer = query.observers.some(
    ({ options }) => options.suspense === true,
  );
  const error = toAPIError({ status: MATTER_NOT_FOUND_STATUS, value: null });
  noteWithdrawnAnswer(error, query);
  query.setState({
    ...(keepsAnswer ? {} : { data: undefined, dataUpdatedAt: 0 }),
    error,
    // Counted as an answer: a view still waiting for its first one has it now.
    errorUpdateCount: query.state.errorUpdateCount + 1,
    isInvalidated: true,
    status: "error",
  });
};

/**
 * Settles the matter's own queries that views still hold. While the matter's
 * page is on screen nobody can tell its views from the others; they stay as
 * they are, and the rest is settled once the page has left.
 */
const settleHeldMatterQueries = (
  queryClient: QueryClient,
  workspaceId: string,
): void => {
  const page = matterPages.get(queryClient)?.get(workspaceId);
  if (page !== undefined) {
    page.status = "ended";
    return;
  }
  for (const query of queryClient.getQueryCache().getAll()) {
    if (query.getObserversCount() > 0 && readsTheMatter(query, workspaceId)) {
      refuse(query);
    }
  }
};

/**
 * A matter's page is on screen. The returned function tells that it left; if
 * the matter ended meanwhile, what the page held goes with it.
 */
export const showMatterPage = (
  queryClient: QueryClient,
  workspaceId: string,
): (() => void) => {
  const pages = matterPages.get(queryClient) ?? new Map<string, MatterPage>();
  matterPages.set(queryClient, pages);
  const page: MatterPage = { status: "open" };
  pages.set(workspaceId, page);
  const settleOnceLeft = async () => {
    // The views inside the page let go of their queries right after it does.
    await Promise.resolve();
    await removeUnheldMatterQueries(queryClient, workspaceId);
    settleHeldMatterQueries(queryClient, workspaceId);
  };
  return () => {
    if (pages.get(workspaceId) === page) {
      pages.delete(workspaceId);
    }
    if (page.status === "ended") {
      detached(settleOnceLeft(), "ended-matters.page-left");
    }
  };
};

/**
 * A view whose question changed shows the answer before it until its own is
 * in. It holds that answer itself and does not look at it again, so each such
 * view computes it once more here. The answer may have left the cache.
 */
const dropKeptAnswers = (
  queries: readonly Query[],
  workspaceId: string,
): void => {
  for (const query of queries) {
    if (readsTheMatter(query, workspaceId)) {
      continue;
    }
    for (const observer of query.observers) {
      const options = observer.options;
      if (
        typeof options.placeholderData !== "function" ||
        !observer.getCurrentResult().isPlaceholderData
      ) {
        continue;
      }
      let source: Query | undefined;
      observer.setOptions({
        ...options,
        placeholderData: (_answer: unknown, previous: Query | undefined) => {
          source = previous;
          return undefined;
        },
      });
      if (
        source !== undefined &&
        answerMentions(source.state.data, workspaceId)
      ) {
        empty(source);
      }
      observer.setOptions(options);
    }
  }
};

/**
 * Drops the answers that can still name a matter closed to the reader.
 *
 * Search, mentions and lists read across matters under keys that name none, so
 * no list of queries is kept here. An answer nobody is looking at goes unless
 * it is declared to belong to another matter: it is only a cache, and a new
 * query is covered without being registered. One that work under way still
 * needs stays, unless it tells of the matter. An answer on screen that names the
 * matter is emptied and read again, so its view loads instead of showing the
 * old one; the matter list only loses the matter meanwhile. The others stay, so
 * the reader's open work is left alone. A view of the matter itself is refused
 * instead: reading it again would only meet that.
 */
export const dropEndedMatterAnswers = (
  queryClient: QueryClient,
  workspaceId: string,
): void => {
  settleHeldMatterQueries(queryClient, workspaceId);
  const cache = queryClient.getQueryCache();
  const judgeOnceAnswered = async (query: Query) => {
    await Promise.allSettled([query.promise]);
    if (!answerMentions(query.state.data, workspaceId)) {
      return;
    }
    takeOut(queryClient, query, workspaceId);
    await queryClient.refetchQueries({
      type: "active",
      predicate: (candidate) => candidate === query,
    });
  };
  const restarted = new Set<Query>();
  for (const query of cache.getAll()) {
    const observed = query.getObserversCount() > 0;
    if (
      AUTH_QUERY_HASHES.has(query.queryHash) ||
      (observed && readsTheMatter(query, workspaceId))
    ) {
      continue;
    }
    const mentions = answerMentions(query.state.data, workspaceId);
    if (query.state.fetchStatus !== "idle") {
      // Asked before the matter ended, perhaps: judged again once it answers.
      if (mentions) {
        takeOut(queryClient, query, workspaceId);
      }
      detached(judgeOnceAnswered(query), "ended-matters.judge-answer");
    } else if (observed) {
      if (mentions) {
        takeOut(queryClient, query, workspaceId);
        restarted.add(query);
      }
    } else if (
      mentions ||
      readsTheMatter(query, workspaceId) ||
      (!belongsToAnotherMatter(query, workspaceId) &&
        !isQueryInUse(queryClient, query))
    ) {
      if (mentions) {
        // A view that moved on to another key may still hold this query.
        empty(query);
      }
      cache.remove(query);
    }
  }
  dropKeptAnswers(cache.getAll(), workspaceId);
  detached(
    queryClient.refetchQueries({
      type: "active",
      predicate: (query) => restarted.has(query),
    }),
    "ended-matters.read-again",
  );
};

/**
 * Follows the reader's matter list and drops the answers of a matter that left
 * it, in every tab and wherever the reader is. A matter also leaves the list
 * when it is archived, so the matter itself is asked first.
 */
export const watchEndedMatters = (
  queryClient: QueryClient,
  caller: WorkspaceNavigationCaller,
): (() => void) => {
  const { queryKey } = workspacesNavigationOptions(caller);
  const queryHash = hashKey(queryKey);
  const listedIds = () =>
    queryClient.getQueryData(queryKey)?.workspaces.map(({ id }) => id);
  // Undefined until the list was read once: nothing can have left it before.
  let known = listedIds();
  const dropIfEnded = async (workspaceId: string) => {
    const read = await Result.tryPromise({
      try: async () =>
        await queryClient.query({
          ...workspaceOptions(workspaceId),
          retry: false,
          staleTime: 0,
        }),
      catch: (error) => error,
    });
    if (
      read.isErr() &&
      APIError.is(read.error) &&
      read.error.status === MATTER_NOT_FOUND_STATUS
    ) {
      dropEndedMatterAnswers(queryClient, workspaceId);
    }
  };
  return queryClient.getQueryCache().subscribe((event) => {
    if (
      event.type !== "updated" ||
      event.action.type !== "success" ||
      event.query.queryHash !== queryHash
    ) {
      return;
    }
    const before = known;
    const listed = listedIds();
    known = listed;
    if (before === undefined || listed === undefined) {
      return;
    }
    for (const workspaceId of before.filter((id) => !listed.includes(id))) {
      detached(dropIfEnded(workspaceId), "ended-matters.drop-answers");
    }
  });
};

/** Drops everything cached from a matter that was deleted or closed to the reader. */
export const removeMatterQueries = async (
  queryClient: QueryClient,
  workspaceId: string,
): Promise<void> => {
  await removeUnheldMatterQueries(queryClient, workspaceId);
  dropEndedMatterAnswers(queryClient, workspaceId);
};

type DeleteMatterQueriesOptions = {
  activeOrganizationId: string;
  queryClient: QueryClient;
  userId: string;
  workspaceId: string;
};

export const deleteMatterQueries = async ({
  activeOrganizationId,
  queryClient,
  userId,
  workspaceId,
}: DeleteMatterQueriesOptions): Promise<void> => {
  await removeMatterQueries(queryClient, workspaceId);
  await Promise.all(
    [
      workspacesOptions(activeOrganizationId).queryKey,
      workspacesNavigationOptions({
        organizationId: activeOrganizationId,
        userId,
      }).queryKey,
    ].map(async (queryKey) => {
      await queryClient.invalidateQueries({ exact: true, queryKey });
    }),
  );
};

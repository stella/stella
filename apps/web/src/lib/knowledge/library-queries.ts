import { infiniteQueryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { styleSetsKeys } from "@/features/style-sets/style-set-queries";
import { api } from "@/lib/api";
import { STALE_TIME } from "@/lib/consts";
import { unwrapApiResponse } from "@/lib/errors/api";
import { installedSkillMetadata, knowledgeKeys } from "@/lib/knowledge/queries";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

/*
 * The Intelligence library's reads: each kind's whole collection, not its
 * first page, so the library's counts, search and order cover every item.
 * No list endpoint returns a total, and each kind's per-organization cap
 * fits in one page of the endpoint's largest size, so one request usually
 * reads a kind whole. A tenant policy can lower the page size, so a read
 * follows the cursor, up to `LIBRARY_PAGE_BOUND` requests at a time; a
 * collection longer than that ends its batch with the cursor to go on from,
 * and the library shows a load-more row and claims no count until the last
 * batch is in.
 */

/** The most requests one batch of the library's read makes. */
const LIBRARY_PAGE_BOUND = 20;

/** One batch of a kind's collection. */
export type LibraryBatch<TItem> = {
  items: readonly TItem[];
  /** Where the next batch starts; `null` once the last page is read. */
  nextCursor: string | null;
};

type Page<TItem> = { items: readonly TItem[]; nextCursor: string | null };

/** Reads page after page from `cursor` until the last page or the bound. */
const readPagesFrom = async <TItem>(
  readPage: (cursor: string | undefined) => Promise<Page<TItem>>,
  cursor: string | undefined,
  bound: number = LIBRARY_PAGE_BOUND,
): Promise<LibraryBatch<TItem>> => {
  const readFrom = async (
    from: string | undefined,
    read: readonly TItem[],
    requestsLeft: number,
  ): Promise<LibraryBatch<TItem>> => {
    const page = await readPage(from);
    const items = [...read, ...page.items];
    if (page.nextCursor === null || requestsLeft <= 1) {
      return { items, nextCursor: page.nextCursor };
    }
    return readFrom(page.nextCursor, items, requestsLeft - 1);
  };
  return readFrom(cursor, [], bound);
};

/**
 * One kind's read, batch by batch: the options its infinite query takes. Each
 * kind wraps them in its own query, beside the resources it declares it
 * reads, so the cache's invalidation knows what each one holds.
 */
const libraryRead = <TItem>({
  queryKey,
  readPage,
}: {
  queryKey: readonly unknown[];
  readPage: (
    cursor: string | undefined,
    signal: AbortSignal,
  ) => Promise<Page<TItem>>;
}) => ({
  queryKey,
  queryFn: async ({
    pageParam,
    signal,
  }: {
    pageParam: string;
    signal: AbortSignal;
  }): Promise<LibraryBatch<TItem>> =>
    await readPagesFrom(
      async (cursor) => await readPage(cursor, signal),
      pageParam === "" ? undefined : pageParam,
    ),
  // The first batch starts at no cursor, as the sections' reads do.
  initialPageParam: "",
  getNextPageParam: (batch: LibraryBatch<TItem>) => batch.nextCursor,
  staleTime: STALE_TIME.FIVE.MINUTES,
});

// Each endpoint's largest page: one request covers a kind's whole cap.
const TEMPLATES_LIMIT = 100;
const CLAUSES_LIMIT = 200;
const PLAYBOOKS_LIMIT = 100;
const SKILLS_LIMIT = 250;
const STYLE_SETS_LIMIT = 100;

const withCursor = <TQuery extends { limit: number }>(
  query: TQuery,
  cursor: string | undefined,
): TQuery & { cursor?: string } =>
  cursor === undefined ? query : { ...query, cursor };

export const libraryTemplatesOptions = (organizationId: string) =>
  resourceQueryOptions(
    infiniteQueryOptions(
      libraryRead({
        queryKey: [...knowledgeKeys.templates.all(organizationId), "library"],
        readPage: async (cursor, signal) =>
          unwrapApiResponse(
            await api.templates.get({
              query: withCursor({ limit: TEMPLATES_LIMIT }, cursor),
              fetch: { signal },
            }),
          ),
      }),
    ),
    {
      resources: [RESOURCE_TYPE.TEMPLATE],
      scope: { type: "organization", organizationId },
    },
  );

export const libraryClausesOptions = (organizationId: string) =>
  resourceQueryOptions(
    infiniteQueryOptions(
      libraryRead({
        queryKey: [...knowledgeKeys.clauses.all(organizationId), "library"],
        readPage: async (cursor, signal) =>
          unwrapApiResponse(
            await api.clauses.get({
              query: withCursor({ limit: CLAUSES_LIMIT }, cursor),
              fetch: { signal },
            }),
          ),
      }),
    ),
    {
      resources: [RESOURCE_TYPE.CLAUSE],
      scope: { type: "organization", organizationId },
    },
  );

export const libraryPlaybooksOptions = (organizationId: string) =>
  resourceQueryOptions(
    infiniteQueryOptions(
      libraryRead({
        queryKey: [...knowledgeKeys.playbooks.all(organizationId), "library"],
        readPage: async (cursor, signal) =>
          unwrapApiResponse(
            await api.playbooks.get({
              query: withCursor({ limit: PLAYBOOKS_LIMIT }, cursor),
              fetch: { signal },
            }),
          ),
      }),
    ),
    {
      resources: [RESOURCE_TYPE.PLAYBOOK],
      scope: { type: "organization", organizationId },
    },
  );

export const libraryStyleSetsOptions = (organizationId: string) =>
  resourceQueryOptions(
    infiniteQueryOptions(
      libraryRead({
        queryKey: [...styleSetsKeys.all(organizationId), "library"],
        readPage: async (cursor, signal) => {
          const page = unwrapApiResponse(
            await api["style-sets"].get({
              query: withCursor({ limit: STYLE_SETS_LIMIT }, cursor),
              fetch: { signal },
            }),
          );
          const saved = page.items.map((styleSet) => ({
            type: "saved" as const,
            styleSet,
          }));
          return {
            // The built-in stella style has no row of its own: the first
            // page leads with it and its use.
            items:
              cursor === undefined
                ? [
                    {
                      type: "built-in" as const,
                      usage: page.builtInStyleUsage,
                    },
                    ...saved,
                  ]
                : saved,
            nextCursor: page.nextCursor,
          };
        },
      }),
    ),
    {
      resources: [RESOURCE_TYPE.STYLE_SET],
      scope: { type: "organization", organizationId },
    },
  );

export const librarySkillsOptions = (organizationId: string, userId: string) =>
  resourceQueryOptions(
    infiniteQueryOptions(
      libraryRead({
        queryKey: [
          ...knowledgeKeys.skills.user(organizationId, userId),
          "library",
        ],
        readPage: async (cursor, signal) => {
          const page = unwrapApiResponse(
            await api.skills.get({
              query: withCursor({ limit: SKILLS_LIMIT }, cursor),
              fetch: { signal },
            }),
          );
          return {
            items: page.installed.map(installedSkillMetadata),
            nextCursor: page.nextCursor,
          };
        },
      }),
    ),
    {
      resources: [RESOURCE_TYPE.AGENT_SKILL],
      scope: { type: "organization", organizationId, userId },
    },
  );

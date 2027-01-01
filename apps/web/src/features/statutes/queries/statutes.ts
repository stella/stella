import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import * as v from "valibot";

import {
  LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT_CODE,
  LEGISLATION_WINDOW_DISPOSITION_BASES,
} from "@stll/api-contract/legislation-expression";
import { isLegislationWindowStatus } from "@stll/api-contract/legislation-status";
import type {
  LegislationDocumentStatus,
  LegislationListValidity,
} from "@stll/api-contract/legislation-status";
import {
  clampSearchQueryParam,
  STATUTE_TITLE_QUERY_MAX_BYTES,
} from "@stll/api-contract/limits";
import { legalToday } from "@stll/api-contract/public-country-legal-day";
import { PUBLIC_STATUTE_SEARCH_PAGE_SIZE_MAX } from "@stll/api-contract/search";
import type { StatuteListSort } from "@stll/api-contract/statute-list-sort";
import { pushEach } from "@stll/collections";
import { DOCUMENT_WINDOW_KIND } from "@stll/legal-ast/document-window";

import { DEFAULT_PUBLIC_LAW_PAGE_SIZE } from "@/components/public-law-table/public-law-pagination.logic";
import type { PublicLawPageSize } from "@/components/public-law-table/public-law-pagination.logic";
import type { StatuteWindowGap } from "@/features/statutes/statute-expression";
import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { ClientOperationError } from "@/lib/errors/client";
import { captureQueryError } from "@/lib/errors/query-result";
import { nullableStringCursorSeed } from "@/lib/infinite-query";
import {
  isPublicLawMiss,
  PUBLIC_LAW_READ_TIMEOUT_MS,
  unwrapPublicLawResponse,
} from "@/lib/public-law-api";
import { ROUTE_QUERY_STALE_TIME_MS } from "@/lib/react-query";
import { toSafeId } from "@/lib/safe-id";
import { normalizeClaimCutoff } from "@/lib/statutes/statute-format";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

const VERSIONS_PAGE_SIZE = 200;
/**
 * Consolidated versions are read as a whole, because the switcher offers the
 * whole set. The walk is still bounded: a work that needs more pages than
 * this is a corpus fault, reported rather than silently cut short.
 */
const VERSIONS_MAX_PAGES = 5;

export type StatuteListFilters = {
  /** Narrows an act-number lookup to one publisher collection (`sb`, `zz`). */
  collection?: string;
  country: string;
  /** The kind of act, exactly as the publisher names it (`zákon`). */
  documentType?: string;
  language?: string;
  /** An act number, `<number>/<year>`: the list resolves that work. */
  number?: string;
  query?: string;
  /** A column order; the API serves one only with `year`. */
  sort?: StatuteListSort;
  /** Works in force, or works no longer in force; both when absent. */
  validity?: LegislationListValidity;
  year?: string;
};

type StatuteListKey = StatuteListFilters & { pageSize: PublicLawPageSize };

/**
 * A Work addressed the way its public URL addresses it: a jurisdiction and
 * the readable segment, plus the consolidation opening when the URL names
 * one. Absent `asOf` reads the latest consolidation the corpus holds.
 */
export type StatuteSlugKey = {
  asOf?: string;
  country: string;
  slug: string;
};

export const statuteKeys = {
  all: ["statutes"],
  list: (key: StatuteListKey) => [
    ...statuteKeys.all,
    "list",
    {
      collection: key.collection,
      country: key.country,
      documentType: key.documentType,
      language: key.language,
      number: key.number,
      pageSize: key.pageSize,
      query: key.query,
      sort: key.sort,
      validity: key.validity,
      year: key.year,
    },
  ],
  shelf: (country: string) => [...statuteKeys.all, "shelf", { country }],
  facets: (country: string) => [...statuteKeys.all, "facets", { country }],
  byId: (documentId: string) => [...statuteKeys.all, "detail", documentId],
  publicById: (documentId: string) => [
    ...statuteKeys.all,
    "public-detail",
    documentId,
  ],
  bySlug: (key: StatuteSlugKey) => [
    ...statuteKeys.all,
    "bySlug",
    { asOf: key.asOf, country: key.country, slug: key.slug },
  ],
  versions: (documentId: string) => [
    ...statuteKeys.all,
    "detail",
    documentId,
    "versions",
  ],
};

type ReadStatutesPageOptions = {
  cursor: string | null;
  filters: StatuteListFilters;
  pageSize: PublicLawPageSize;
  signal: AbortSignal;
};

const readStatutesPage = async ({
  cursor,
  filters,
  pageSize,
  signal,
}: ReadStatutesPageOptions) => {
  const response = await api.law.statutes.get({
    query: {
      country: filters.country,
      limit: pageSize,
      ...(cursor !== null && { cursor }),
      ...(filters.collection !== undefined && {
        collection: filters.collection,
      }),
      ...(filters.documentType !== undefined && {
        documentType: filters.documentType,
      }),
      ...(filters.language !== undefined && { language: filters.language }),
      ...(filters.number !== undefined && { number: filters.number }),
      ...(filters.query !== undefined && {
        query: clampSearchQueryParam(
          filters.query,
          STATUTE_TITLE_QUERY_MAX_BYTES,
        ),
      }),
      ...(filters.sort !== undefined && { sort: filters.sort }),
      ...(filters.validity !== undefined && { validity: filters.validity }),
      ...(filters.year !== undefined && { year: Number(filters.year) }),
    },
    fetch: {
      signal: AbortSignal.any([
        signal,
        AbortSignal.timeout(PUBLIC_LAW_READ_TIMEOUT_MS),
      ]),
    },
  });

  const data = unwrapPublicLawResponse(response, "listPublicStatutes");
  return { ...data, items: data.items.map(normalizeClaimCutoff) };
};

/** One Work as the statute list shows it: its latest wording, summarised. */
export type StatuteListItem = Awaited<
  ReturnType<typeof readStatutesPage>
>["items"][number];

export const statutesInfiniteOptions = (
  filters: StatuteListFilters,
  pageSize: PublicLawPageSize = DEFAULT_PUBLIC_LAW_PAGE_SIZE,
) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: statuteKeys.list({ ...filters, pageSize }),
      queryFn: async ({ pageParam, signal }) =>
        await readStatutesPage({
          cursor: pageParam,
          filters,
          pageSize,
          signal,
        }),
      initialPageParam: nullableStringCursorSeed(),
      getNextPageParam: (lastPage) => lastPage.nextCursor,
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    { type: "independent" },
  );

/** Public section search stays bounded independently of the Work list. */
const PUBLIC_STATUTE_SEARCH_PAGE_SIZE = PUBLIC_STATUTE_SEARCH_PAGE_SIZE_MAX;

export type StatuteSearchFilters = {
  asOf?: string;
  country: string;
  query: string;
  documentType?: string;
};

const readStatuteSearchPage = async ({
  cursor,
  filters,
  signal,
}: {
  cursor: string | null;
  filters: StatuteSearchFilters;
  signal: AbortSignal;
}) =>
  await invokeAppOnlyWrite("law.statutes.search.read", async () => {
    const response = await api.law.statutes.search.post(
      {
        ...filters,
        limit: PUBLIC_STATUTE_SEARCH_PAGE_SIZE,
        ...(cursor === null ? {} : { cursor }),
      },
      {
        fetch: {
          signal: AbortSignal.any([
            signal,
            AbortSignal.timeout(PUBLIC_LAW_READ_TIMEOUT_MS),
          ]),
        },
      },
    );
    const data = unwrapPublicLawResponse(response, "searchPublicStatutes");
    return {
      ...data,
      items: data.items.map((item) => ({
        ...normalizeClaimCutoff(item),
        windowDispositionBasis: item.windowDispositionBasis ?? null,
      })),
    };
  });

export type StatuteSearchHit = Awaited<
  ReturnType<typeof readStatuteSearchPage>
>["items"][number];

export const statuteSearchInfiniteOptions = (filters: StatuteSearchFilters) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: [...statuteKeys.all, "full-text", filters],
      queryFn: async ({ pageParam, signal }) =>
        await readStatuteSearchPage({ cursor: pageParam, filters, signal }),
      initialPageParam: nullableStringCursorSeed(),
      getNextPageParam: (lastPage) => lastPage.nextCursor,
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    { type: "independent" },
  );

/**
 * The kinds of act a jurisdiction holds, with how many Works each has: the
 * statute list's type filter.
 */
export const statuteFacetsOptions = (country: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: statuteKeys.facets(country),
      queryFn: async ({ signal }) => {
        const response = await api.law.statutes.facets.get({
          query: { country },
          fetch: { signal },
        });

        const data = unwrapPublicLawResponse(
          response,
          "readPublicStatuteFacets",
        );

        return data;
      },
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    { type: "independent" },
  );

/**
 * The law home's legislation shelf: what came into force lately and what
 * comes into force next, for one jurisdiction.
 */
export const legislationShelfOptions = (country: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: statuteKeys.shelf(country),
      queryFn: async ({ signal }) => {
        const response = await api.law.statutes.shelf.get({
          query: { country },
          fetch: { signal },
        });

        const data = unwrapPublicLawResponse(
          response,
          "readPublicLegislationShelf",
        );

        return data;
      },
      // A shelf that could not be read is asked for again.
      staleTime: ({ state }) =>
        state.data?.unavailableReason !== undefined
          ? 0
          : ROUTE_QUERY_STALE_TIME_MS,
    }),
    { type: "independent" },
  );

/**
 * Each answer carries the day its status was read for. One from a server that
 * predates the field proves no status, and its text is read for the day this
 * clock gives the law's country. Goes once every API sends the day.
 */
const normalizeStatusDay = <
  T extends {
    country: string;
    status: LegislationDocumentStatus;
    statusDay?: string;
  },
>({
  status,
  statusDay,
  ...version
}: T) => ({
  ...version,
  status:
    statusDay === undefined && isLegislationWindowStatus(status)
      ? ("unknown" as const)
      : status,
  statusDay: statusDay ?? legalToday(version.country),
});

const readStatute = async (documentId: string, signal: AbortSignal) => {
  const response = await api.law
    .statutes({ documentId: toSafeId<"legislationDocument">(documentId) })
    .get({ fetch: { signal } });

  return normalizeStatusDay(
    normalizeClaimCutoff(
      unwrapPublicLawResponse(response, "readPublicStatute"),
    ),
  );
};

/** One consolidation of a statute, as the public reader sees it. */
export type PublicStatute = Awaited<ReturnType<typeof readStatute>>;

/**
 * A statute without its document: what a page's head and chrome read. The
 * document is the one part of a statute that grows with the act.
 */
export type PublicStatuteHeader = Omit<
  PublicStatute,
  "documentAst" | "documentWindow" | "fulltext" | "sections"
>;

export const statuteOptions = (documentId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: statuteKeys.byId(documentId),
      queryFn: async ({ signal }) => await readStatute(documentId, signal),
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    // The public law corpus: no workspace or organization data.
    { type: "independent" },
  );

/**
 * Where a statute page's read sits: the legacy document-id address reads by
 * id, every other address by its readable segment.
 */
export type StatutePageSource =
  { kind: "id"; documentId: string } | { kind: "slug"; key: StatuteSlugKey };

/**
 * A page read's answer: the statute's head (`documentWindow`), or null when
 * nothing answers to the address, or the versions a publisher's inconsistent
 * dates leave without an in-force reading on the day asked about.
 */
export type StatutePageRead = PublicStatute | StatuteWindowGap | null;

const statutePageKey = (source: StatutePageSource) =>
  source.kind === "id"
    ? statuteKeys.publicById(source.documentId)
    : statuteKeys.bySlug(
        source.key.asOf === undefined
          ? { country: source.key.country, slug: source.key.slug }
          : source.key,
      );

const readStatutePageById = async (
  documentId: string,
  signal: AbortSignal,
): Promise<PublicStatute | null> => {
  const response = await api.law
    .statutes({ documentId: toSafeId<"legislationDocument">(documentId) })
    .get({
      query: { window: DOCUMENT_WINDOW_KIND.head },
      fetch: { signal },
    });

  if (response.error && isPublicLawMiss(response.error, "readPublicStatute")) {
    return null;
  }

  return normalizeStatusDay(
    normalizeClaimCutoff(
      unwrapPublicLawResponse(response, "readPublicStatute"),
    ),
  );
};

const windowGapBodySchema = v.object({
  code: v.literal(LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT_CODE),
  versions: v.array(
    v.object({
      id: v.string(),
      language: v.string(),
      versionValidFrom: v.nullable(v.string()),
      versionValidTo: v.nullable(v.string()),
      claimCutoff: v.optional(v.nullable(v.string()), null),
      basis: v.nullable(
        v.picklist(Object.values(LEGISLATION_WINDOW_DISPOSITION_BASES).flat()),
      ),
    }),
  ),
});

const readStatutePageBySlug = async (
  { asOf, country, slug }: StatuteSlugKey,
  signal: AbortSignal,
): Promise<StatutePageRead> => {
  const response = await api.law.statutes["by-slug"]({ slug }).get({
    query: {
      country,
      window: DOCUMENT_WINDOW_KIND.head,
      ...(asOf === undefined ? {} : { asOf }),
    },
    fetch: { signal },
  });

  if (
    response.error &&
    isPublicLawMiss(response.error, "readPublicStatuteBySlug")
  ) {
    const gap = v.safeParse(windowGapBodySchema, response.error.value);
    if (!gap.success) {
      return null;
    }
    const windowGap: StatuteWindowGap = { windowGap: gap.output.versions };
    return windowGap;
  }

  return normalizeStatusDay(
    normalizeClaimCutoff(
      unwrapPublicLawResponse(response, "readPublicStatuteBySlug"),
    ),
  );
};

/**
 * The statute a legacy document-id URL names, or null when the corpus no
 * longer holds it. The public reader answers that miss by sending the reader
 * to the law home, so it reads as a value rather than a failure — unlike
 * `statuteOptions`, whose callers render an "unavailable" state instead.
 *
 * A page read: it carries the act's head (`documentWindow`), so a server
 * render holds a bounded document; `useStatuteDocument` reads the rest.
 */
export const publicStatuteOptions = (documentId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: statutePageKey({ kind: "id", documentId }),
      queryFn: async ({ signal }) =>
        await readStatutePageById(documentId, signal),
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    // The public law corpus: no workspace or organization data.
    { type: "independent" },
  );

/**
 * The statute a public URL names, or null when nothing answers to it: an
 * unknown segment, or a date no consolidation of the Work covers. Both are
 * answers the route acts on (not found, or the empty reader), not failures.
 * A date the publisher's inconsistent dates leave unanswered is an answer
 * too, carried with the versions responsible so the reader can say why.
 *
 * A page read: it carries the act's head (`documentWindow`), so a server
 * render holds a bounded document; `useStatuteDocument` reads the rest.
 */
export const statuteBySlugOptions = (key: StatuteSlugKey) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: statutePageKey({ kind: "slug", key }),
      queryFn: async ({ signal }) => await readStatutePageBySlug(key, signal),
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    // The public law corpus: no workspace or organization data.
    { type: "independent" },
  );

/**
 * A page read by where it sits, as the page component reads it back: the
 * route's loader filled the same entry, and its data reaches the browser in
 * the dehydrated query cache, never in the route's loader data.
 */
export const statutePageOptions = (source: StatutePageSource) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: statutePageKey(source),
      queryFn: async ({ signal }): Promise<StatutePageRead> =>
        source.kind === "id"
          ? await readStatutePageById(source.documentId, signal)
          : await readStatutePageBySlug(source.key, signal),
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    // The public law corpus: no workspace or organization data.
    { type: "independent" },
  );

type ReadVersionsPageOptions = {
  cursor: string | null;
  documentId: string;
  signal: AbortSignal;
};

const readStatuteVersionsPage = async ({
  cursor,
  documentId,
  signal,
}: ReadVersionsPageOptions) => {
  const response = await api.law
    .statutes({ documentId: toSafeId<"legislationDocument">(documentId) })
    .versions.get({
      query: {
        limit: VERSIONS_PAGE_SIZE,
        ...(cursor === null ? {} : { cursor }),
      },
      fetch: { signal },
    });

  const data = unwrapPublicLawResponse(response, "listPublicStatuteVersions");
  return {
    ...data,
    items: data.items.map((item) =>
      normalizeStatusDay(normalizeClaimCutoff(item)),
    ),
  };
};

type StatuteVersionsPage = Awaited<ReturnType<typeof readStatuteVersionsPage>>;

type ReadVersionsWalkOptions = ReadVersionsPageOptions & {
  collected: StatuteVersionsPage["items"];
  pagesLeft: number;
};

/**
 * A keyset walk is sequential by construction: each request needs the cursor
 * the previous one returned.
 */
const readStatuteVersionsFrom = async ({
  collected,
  cursor,
  documentId,
  pagesLeft,
  signal,
}: ReadVersionsWalkOptions): Promise<StatuteVersionsPage["items"]> => {
  const data = await readStatuteVersionsPage({ cursor, documentId, signal });

  pushEach(collected, data.items);

  if (data.nextCursor === null) {
    return collected;
  }

  if (pagesLeft <= 1) {
    captureQueryError(
      new ClientOperationError({
        action: "statutes.versions-walk",
        message: "Statute version walk stopped at the page cap",
      }),
      {
        fingerprintKey: "readStatuteVersionsFrom:ClientOperationError",
        scope: {
          type: "handler",
          handlerId: "readStatuteVersionsFrom:ClientOperationError",
        },
      },
    );

    return collected;
  }

  return await readStatuteVersionsFrom({
    collected,
    cursor: data.nextCursor,
    documentId,
    pagesLeft: pagesLeft - 1,
    signal,
  });
};

/** One entry of a Work's version list. */
export type PublicStatuteVersion = StatuteVersionsPage["items"][number];

/** Every consolidated version of the work, newest window first. */
export const statuteVersionsOptions = (documentId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: statuteKeys.versions(documentId),
      queryFn: async ({ signal }) =>
        await readStatuteVersionsFrom({
          collected: [],
          cursor: null,
          documentId,
          pagesLeft: VERSIONS_MAX_PAGES,
          signal,
        }),
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    { type: "independent" },
  );

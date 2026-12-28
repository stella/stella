import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";

import type {
  LIBRARY_UNFILED,
  LibraryWorkShelf,
  LibraryWorkSort,
} from "@stll/api-contract/library";
import { clampSearchQueryParam } from "@stll/api-contract/limits";

import { collectAnnotationPages } from "@/components/legal-reader/annotations/reader-annotations-query";
import type { StatedLinkFile } from "@/features/library/stated-link-file";
import type { WebRoutes } from "@/generated/api-routes.gen";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { STALE_TIME } from "@/lib/consts";
import { unwrapApiResponse } from "@/lib/errors/api";
import { type SafeId, toSafeId } from "@/lib/safe-id";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

type SectionRoutes =
  WebRoutes["v1"]["library"]["editions"][":editionId"]["sections"][":sectionId"];
export type LibrarySection = SectionRoutes["get"]["response"][200];
export type LibrarySectionCitations =
  SectionRoutes["citations"]["get"]["response"][200];

/** The edition files are about to be imported into. */
export type LibraryImportTarget =
  | { type: "existing_edition"; editionId: SafeId<"libraryEdition"> }
  | { type: "new_edition"; editorialCutoffDate: string | null };

/** Which books a list holds and in what order. */
export type LibraryWorksRequest = {
  sort: LibraryWorkSort;
  /** Trimmed; empty asks for every book. */
  search?: string;
  shelf?: LibraryWorkShelf;
  jurisdiction?: string;
  collection?: SafeId<"libraryCollection"> | typeof LIBRARY_UNFILED;
};

/** The list as the library opens with it. */
export const LIBRARY_OPENING_WORKS = {
  sort: "updated",
} as const satisfies LibraryWorksRequest;

export const libraryKeys = {
  all: (organizationId: string) => ["library", organizationId] as const,
  collections: (organizationId: string) =>
    [...libraryKeys.all(organizationId), "collections"] as const,
  works: (organizationId: string, request: LibraryWorksRequest) =>
    [...libraryKeys.all(organizationId), "works", request] as const,
  workChoices: (organizationId: string, search: string) =>
    [...libraryKeys.all(organizationId), "work-choices", search] as const,
  counts: (organizationId: string) =>
    [...libraryKeys.all(organizationId), "counts"] as const,
  work: (organizationId: string, workId: string) =>
    [...libraryKeys.all(organizationId), "work", workId] as const,
  edition: (organizationId: string, editionId: string) =>
    [...libraryKeys.all(organizationId), "edition", editionId] as const,
  section: (organizationId: string, editionId: string, sectionId: string) =>
    [
      ...libraryKeys.all(organizationId),
      "section",
      editionId,
      sectionId,
    ] as const,
  editionSearch: (organizationId: string, editionId: string, q: string) =>
    [...libraryKeys.all(organizationId), "search", editionId, q] as const,
  editionAnnotations: (
    organizationId: string,
    userId: string,
    editionId: string,
  ) =>
    [
      ...libraryKeys.all(organizationId),
      "annotations",
      userId,
      editionId,
    ] as const,
  sectionAnnotations: (
    organizationId: string,
    userId: string,
    editionId: string,
    sectionId: string,
  ) =>
    [
      ...libraryKeys.editionAnnotations(organizationId, userId, editionId),
      sectionId,
    ] as const,
  sectionCitations: (
    organizationId: string,
    editionId: string,
    sectionId: string,
  ) =>
    [
      ...libraryKeys.all(organizationId),
      "citations",
      editionId,
      sectionId,
    ] as const,
  provisionBacklinks: (
    organizationId: string,
    jurisdiction: string,
    eli: string,
    anchor: string,
  ) =>
    [
      ...libraryKeys.all(organizationId),
      "backlinks",
      "provision",
      jurisdiction,
      eli,
      anchor,
    ] as const,
  importLinks: (
    organizationId: string,
    files: readonly string[],
    target: LibraryImportTarget,
  ) =>
    [
      ...libraryKeys.all(organizationId),
      "import-links",
      files,
      target,
    ] as const,
  decisionBacklinks: (organizationId: string, decisionId: string) =>
    [
      ...libraryKeys.all(organizationId),
      "backlinks",
      "decision",
      decisionId,
    ] as const,
};

export const libraryCollectionsOptions = (organizationId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: libraryKeys.collections(organizationId),
      queryFn: async ({ signal }) =>
        unwrapApiResponse(
          await api.library.collections.get({ fetch: { signal } }),
        ),
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    { type: "independent" },
  );

type InspectedFile =
  WebRoutes["v1"]["library"]["imports"]["inspect"]["post"]["response"][200]["files"][number];

/** What an inspection says of the links of the files that can state them. */
export const statedLinkFiles = (
  files: readonly InspectedFile[],
): StatedLinkFile[] =>
  files.flatMap(({ filename, frontMatterProblems, statedLinks }, fileIndex) =>
    statedLinks === null
      ? []
      : [
          {
            fileIndex,
            filename,
            problems: frontMatterProblems,
            report: statedLinks,
          },
        ],
  );

type LibraryImportLinksArgs = {
  organizationId: string;
  files: readonly File[];
  target: LibraryImportTarget;
  enabled: boolean;
};

/** The links of files about to be imported, checked for one edition's day. */
export const libraryImportLinksOptions = ({
  organizationId,
  files,
  target,
  enabled,
}: LibraryImportLinksArgs) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: libraryKeys.importLinks(
        organizationId,
        files.map(
          ({ name, size, lastModified }) =>
            `${name}:${String(size)}:${String(lastModified)}`,
        ),
        target,
      ),
      queryFn: async ({ signal }) => {
        const inspected = await invokeCapability(
          "library.imports.previews.create",
          async (request) =>
            unwrapApiResponse(
              await api.library.imports.inspect.post(
                { files: [...files], target },
                { ...request, fetch: { signal } },
              ),
            ),
        );
        return statedLinkFiles(inspected.files);
      },
      enabled: enabled && files.length > 0,
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    { type: "independent" },
  );

const worksQueryOf = ({
  sort,
  search = "",
  ...filters
}: LibraryWorksRequest) => ({
  sort,
  ...filters,
  ...(search === "" ? {} : { query: clampSearchQueryParam(search) }),
});

/** The books of the library, page after page. */
export const libraryWorksOptions = (
  organizationId: string,
  request: LibraryWorksRequest,
) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: libraryKeys.works(organizationId, request),
      queryFn: async ({ pageParam, signal }) =>
        unwrapApiResponse(
          await api.library.works.get({
            query: {
              ...worksQueryOf(request),
              ...(pageParam === "" ? {} : { cursor: pageParam }),
            },
            fetch: { signal },
          }),
        ),
      initialPageParam: "",
      getNextPageParam: ({ nextCursor }) => nextCursor,
      // The list stays on screen while another order or filter is read, but
      // never as another collection's: a book is moved out of the one shown.
      placeholderData: (previous, previousQuery) =>
        previousQuery?.queryKey[3].collection === request.collection
          ? previous
          : undefined,
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    { type: "independent" },
  );

/** Books offered at once where one of them is chosen. */
const WORK_CHOICES = 20;

/** The first books that match a search, to choose one from. */
export const libraryWorkChoicesOptions = (
  organizationId: string,
  search: string,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: libraryKeys.workChoices(organizationId, search),
      queryFn: async ({ signal }) => {
        const { items } = unwrapApiResponse(
          await api.library.works.get({
            query: {
              ...worksQueryOf({ ...LIBRARY_OPENING_WORKS, search }),
              limit: WORK_CHOICES,
            },
            fetch: { signal },
          }),
        );
        return items.map(({ id, title }) => ({ id, title }));
      },
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    { type: "independent" },
  );

/** How many books the library, its parts and its collections hold. */
export const libraryCountsOptions = (organizationId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: libraryKeys.counts(organizationId),
      queryFn: async ({ signal }) =>
        unwrapApiResponse(await api.library.counts.get({ fetch: { signal } })),
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    { type: "independent" },
  );

/** One book with its editions. */
export const libraryWorkOptions = (organizationId: string, workId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: libraryKeys.work(organizationId, workId),
      queryFn: async ({ signal }) =>
        unwrapApiResponse(
          await api.library
            .works({ workId: toSafeId<"libraryWork">(workId) })
            .get({ fetch: { signal } }),
        ),
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    { type: "independent" },
  );

export const libraryEditionOptions = (
  organizationId: string,
  editionId: string,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: libraryKeys.edition(organizationId, editionId),
      queryFn: async ({ signal }) =>
        unwrapApiResponse(
          await api.library
            .editions({ editionId: toSafeId<"libraryEdition">(editionId) })
            .get({ fetch: { signal } }),
        ),
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    { type: "independent" },
  );

export const librarySectionOptions = ({
  organizationId,
  editionId,
  sectionId,
}: {
  organizationId: string;
  editionId: string;
  sectionId: string;
}) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: libraryKeys.section(organizationId, editionId, sectionId),
      queryFn: async ({ signal }) =>
        unwrapApiResponse(
          await api.library
            .editions({ editionId: toSafeId<"libraryEdition">(editionId) })
            .sections({ sectionId: toSafeId<"librarySection">(sectionId) })
            .get({ fetch: { signal } }),
        ),
      staleTime: STALE_TIME.FIVETEEN.MINUTES,
    }),
    { type: "independent" },
  );

export const libraryEditionSearchOptions = ({
  organizationId,
  editionId,
  q,
}: {
  organizationId: string;
  editionId: string;
  q: string;
}) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: libraryKeys.editionSearch(organizationId, editionId, q),
      queryFn: async ({ signal }) =>
        unwrapApiResponse(
          await api.library
            .editions({ editionId: toSafeId<"libraryEdition">(editionId) })
            .search.get({ query: { query: q }, fetch: { signal } }),
        ),
      enabled: q.trim().length > 0,
      staleTime: STALE_TIME.ONE.MINUTE,
    }),
    { type: "independent" },
  );

export const librarySectionAnnotationsOptions = ({
  organizationId,
  userId,
  editionId,
  sectionId,
  enabled = true,
}: {
  organizationId: string;
  userId: string;
  editionId: string;
  sectionId: string;
  enabled?: boolean;
}) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: libraryKeys.sectionAnnotations(
        organizationId,
        userId,
        editionId,
        sectionId,
      ),
      queryFn: async ({ signal }) =>
        collectAnnotationPages(async (cursor) =>
          unwrapApiResponse(
            await api.library
              .editions({ editionId: toSafeId<"libraryEdition">(editionId) })
              .sections({ sectionId: toSafeId<"librarySection">(sectionId) })
              .annotations.get({
                query: cursor === undefined ? {} : { cursor },
                fetch: { signal },
              }),
          ),
        ),
      enabled,
      staleTime: STALE_TIME.ONE.MINUTE,
    }),
    { type: "independent" },
  );

export const librarySectionCitationsOptions = ({
  organizationId,
  editionId,
  sectionId,
}: {
  organizationId: string;
  editionId: string;
  sectionId: string;
}) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: libraryKeys.sectionCitations(
        organizationId,
        editionId,
        sectionId,
      ),
      queryFn: async ({ signal }) =>
        unwrapApiResponse(
          await api.library
            .editions({ editionId: toSafeId<"libraryEdition">(editionId) })
            .sections({ sectionId: toSafeId<"librarySection">(sectionId) })
            .citations.get({ fetch: { signal } }),
        ),
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    { type: "independent" },
  );

export const libraryProvisionBacklinksOptions = ({
  organizationId,
  jurisdiction,
  eli,
  anchor,
}: {
  organizationId: string;
  jurisdiction: string;
  eli: string;
  anchor: string;
}) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: libraryKeys.provisionBacklinks(
        organizationId,
        jurisdiction,
        eli,
        anchor,
      ),
      queryFn: async ({ signal }) =>
        unwrapApiResponse(
          await api.library.backlinks.provision.get({
            query: { jurisdiction, eli, anchor },
            fetch: { signal },
          }),
        ),
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    { type: "independent" },
  );

export const libraryDecisionBacklinksOptions = ({
  organizationId,
  decisionId,
}: {
  organizationId: string;
  decisionId: string;
}) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: libraryKeys.decisionBacklinks(organizationId, decisionId),
      queryFn: async ({ signal }) =>
        unwrapApiResponse(
          await api.library.backlinks
            .decision({ decisionId })
            .get({ query: {}, fetch: { signal } }),
        ),
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    { type: "independent" },
  );

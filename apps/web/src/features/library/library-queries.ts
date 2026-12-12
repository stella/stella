import { queryOptions } from "@tanstack/react-query";

import { api } from "@/lib/api";
import { STALE_TIME } from "@/lib/consts";
import { unwrapApiResponse } from "@/lib/errors/api";
import { toSafeId } from "@/lib/safe-id";

export const libraryKeys = {
  all: (organizationId: string) => ["library", organizationId] as const,
  works: (organizationId: string, q?: string) =>
    [...libraryKeys.all(organizationId), "works", q ?? ""] as const,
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
  sectionAnnotations: (
    organizationId: string,
    userId: string,
    editionId: string,
    sectionId: string,
  ) =>
    [
      ...libraryKeys.all(organizationId),
      "annotations",
      userId,
      editionId,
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
  decisionBacklinks: (organizationId: string, decisionId: string) =>
    [
      ...libraryKeys.all(organizationId),
      "backlinks",
      "decision",
      decisionId,
    ] as const,
};

export const libraryWorksOptions = (organizationId: string, q?: string) =>
  queryOptions({
    queryKey: libraryKeys.works(organizationId, q),
    queryFn: async ({ signal }) =>
      unwrapApiResponse(
        await api.library.works.get({
          query: q && q.trim().length > 0 ? { q: q.trim() } : {},
          fetch: { signal },
        }),
      ),
    staleTime: STALE_TIME.FIVE.MINUTES,
  });

export const libraryWorkOptions = (organizationId: string, workId: string) =>
  queryOptions({
    queryKey: libraryKeys.work(organizationId, workId),
    queryFn: async ({ signal }) =>
      unwrapApiResponse(
        await api.library
          .works({ workId: toSafeId<"libraryWork">(workId) })
          .get({ fetch: { signal } }),
      ),
    staleTime: STALE_TIME.FIVE.MINUTES,
  });

export const libraryEditionOptions = (
  organizationId: string,
  editionId: string,
) =>
  queryOptions({
    queryKey: libraryKeys.edition(organizationId, editionId),
    queryFn: async ({ signal }) =>
      unwrapApiResponse(
        await api.library
          .editions({ editionId: toSafeId<"libraryEdition">(editionId) })
          .get({ fetch: { signal } }),
      ),
    staleTime: STALE_TIME.FIVE.MINUTES,
  });

export const librarySectionOptions = ({
  organizationId,
  editionId,
  sectionId,
}: {
  organizationId: string;
  editionId: string;
  sectionId: string;
}) =>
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
  });

export const libraryEditionSearchOptions = ({
  organizationId,
  editionId,
  q,
}: {
  organizationId: string;
  editionId: string;
  q: string;
}) =>
  queryOptions({
    queryKey: libraryKeys.editionSearch(organizationId, editionId, q),
    queryFn: async ({ signal }) =>
      unwrapApiResponse(
        await api.library
          .editions({ editionId: toSafeId<"libraryEdition">(editionId) })
          .search.get({ query: { q }, fetch: { signal } }),
      ),
    enabled: q.trim().length > 0,
    staleTime: STALE_TIME.ONE.MINUTE,
  });

export const librarySectionAnnotationsOptions = ({
  organizationId,
  userId,
  editionId,
  sectionId,
}: {
  organizationId: string;
  userId: string;
  editionId: string;
  sectionId: string;
}) =>
  queryOptions({
    queryKey: libraryKeys.sectionAnnotations(
      organizationId,
      userId,
      editionId,
      sectionId,
    ),
    queryFn: async ({ signal }) =>
      unwrapApiResponse(
        await api.library
          .editions({ editionId: toSafeId<"libraryEdition">(editionId) })
          .sections({ sectionId: toSafeId<"librarySection">(sectionId) })
          .annotations.get({ query: {}, fetch: { signal } }),
      ),
    staleTime: STALE_TIME.ONE.MINUTE,
  });

export const librarySectionCitationsOptions = ({
  organizationId,
  editionId,
  sectionId,
}: {
  organizationId: string;
  editionId: string;
  sectionId: string;
}) =>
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
  });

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
  });

export const libraryDecisionBacklinksOptions = ({
  organizationId,
  decisionId,
}: {
  organizationId: string;
  decisionId: string;
}) =>
  queryOptions({
    queryKey: libraryKeys.decisionBacklinks(organizationId, decisionId),
    queryFn: async ({ signal }) =>
      unwrapApiResponse(
        await api.library.backlinks
          .decision({ decisionId })
          .get({ query: {}, fetch: { signal } }),
      ),
    staleTime: STALE_TIME.FIVE.MINUTES,
  });

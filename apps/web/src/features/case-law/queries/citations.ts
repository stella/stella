import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";

import type { CitationTreatment } from "@/features/case-law/citation-treatment";
import { api } from "@/lib/api";
import { nullableStringCursorSeed } from "@/lib/infinite-query";
import { unwrapPublicLawResponse } from "@/lib/public-law-api";
import { ROUTE_QUERY_STALE_TIME_MS } from "@/lib/react-query";
import { toSafeId } from "@/lib/safe-id";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

/** The graph direction accepted by the decision citations endpoint. */
export type CitationDirection = NonNullable<
  Parameters<ReturnType<typeof api.case.decisions>["citations"]["get"]>[0]
>["query"]["direction"];

const decisionCitationKeys = {
  all: ["case-law-decisions", "citations"],
  forDecision: (decisionId: string, direction: CitationDirection) => [
    ...decisionCitationKeys.all,
    decisionId,
    direction,
  ],
  inText: (decisionId: string) => [
    ...decisionCitationKeys.all,
    decisionId,
    "in-text",
  ],
  summary: (decisionId: string) => [
    ...decisionCitationKeys.all,
    decisionId,
    "summary",
  ],
  leading: (decisionId: string, direction: CitationDirection) => [
    ...decisionCitationKeys.all,
    decisionId,
    "leading",
    direction,
  ],
};

/** One direction of a decision's citations, a page at a time. */
export const decisionCitationsInfiniteOptions = (
  decisionId: string,
  direction: CitationDirection,
) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: decisionCitationKeys.forDecision(decisionId, direction),
      queryFn: async ({ pageParam, signal }) => {
        const response = await api.case
          .decisions({ decisionId: toSafeId<"caseLawDecision">(decisionId) })
          .citations.get({
            query: {
              direction,
              ...(pageParam !== null && { cursor: pageParam }),
            },
            fetch: { signal },
          });

        const data = unwrapPublicLawResponse(
          response,
          "listPublicDecisionCitations",
        );

        return data;
      },
      initialPageParam: nullableStringCursorSeed(),
      getNextPageParam: (lastPage) => lastPage.nextCursor,
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    { type: "independent" },
  );

/**
 * Every citation a decision's text makes, for linking that text. The kind of
 * a citation decides what it counts for, never whether the reader links it.
 */
export const decisionInTextCitationsInfiniteOptions = (decisionId: string) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: decisionCitationKeys.inText(decisionId),
      queryFn: async ({ pageParam, signal }) => {
        const response = await api.case
          .decisions({ decisionId: toSafeId<"caseLawDecision">(decisionId) })
          .citations.get({
            query: {
              direction: "outgoing",
              kinds: "all",
              ...(pageParam !== null && { cursor: pageParam }),
            },
            fetch: { signal },
          });

        return unwrapPublicLawResponse(response, "listPublicDecisionCitations");
      },
      initialPageParam: nullableStringCursorSeed(),
      getNextPageParam: (lastPage) => lastPage.nextCursor,
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    { type: "independent" },
  );

/** The few most authoritative decisions per treatment, one direction. */
export const decisionLeadingCitationsOptions = (
  decisionId: string,
  direction: CitationDirection,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: decisionCitationKeys.leading(decisionId, direction),
      queryFn: async ({ signal }) => {
        const response = await api.case
          .decisions({ decisionId: toSafeId<"caseLawDecision">(decisionId) })
          .citations.leading.get({ query: { direction }, fetch: { signal } });

        const data = unwrapPublicLawResponse(
          response,
          "listLeadingDecisionCitations",
        );

        return data.items;
      },
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    { type: "independent" },
  );

export type LeadingCitation = Awaited<
  ReturnType<
    NonNullable<ReturnType<typeof decisionLeadingCitationsOptions>["queryFn"]>
  >
>[number];

/** Charts need a dense series even when the response only names recorded treatments. */
const chartCounts = (counts: Partial<Record<CitationTreatment, number>>) =>
  ({
    negative: counts.negative ?? 0,
    neutral: counts.neutral ?? 0,
    positive: counts.positive ?? 0,
    supportive: counts.supportive ?? 0,
    mixed: counts.mixed ?? 0,
    unclassified: counts.unclassified ?? 0,
  }) satisfies Record<CitationTreatment, number>;

/** How many citations each direction holds, by treatment. */
export const decisionCitationSummaryOptions = (decisionId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: decisionCitationKeys.summary(decisionId),
      queryFn: async ({ signal }) => {
        const response = await api.case
          .decisions({ decisionId: toSafeId<"caseLawDecision">(decisionId) })
          .citations.summary.get({ fetch: { signal } });

        const data = unwrapPublicLawResponse(
          response,
          "summarizePublicDecisionCitations",
        );

        return {
          ...data,
          incoming: chartCounts(data.incoming),
          outgoing: chartCounts(data.outgoing),
          incomingByYear: data.incomingByYear.map((row) => ({
            year: row.year,
            ...chartCounts(row),
          })),
        };
      },
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    { type: "independent" },
  );

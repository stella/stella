import { queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";
import type { ReaderDocumentTargetType } from "@stll/api-contract/legal-reader-annotations";
import { pushEach } from "@stll/collections";

import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import { ROUTE_QUERY_STALE_TIME_MS } from "@/lib/react-query";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

export type ReaderAnnotationsKey = {
  activeOrganizationId: string;
  targetId: string;
  targetType: ReaderDocumentTargetType;
  userId: string;
};

type AnnotationPage<T> = {
  items: readonly T[];
  nextCursor: string | null;
};

type FetchAnnotationPage<T> = (
  cursor: string | undefined,
) => Promise<AnnotationPage<T>>;

export const collectAnnotationPages = async <T>(
  fetchPage: FetchAnnotationPage<T>,
): Promise<T[]> => {
  const items: T[] = [];
  const collectPage = async (cursor: string | undefined): Promise<T[]> => {
    const page = await fetchPage(cursor);
    pushEach(items, page.items);

    return page.nextCursor === null ? items : collectPage(page.nextCursor);
  };

  return collectPage(undefined);
};

const ANNOTATIONS_PAGE_SIZE = 100;

export const readerAnnotationKeys = {
  all: ["legal-reader", "annotations"],
  forTarget: ({
    activeOrganizationId,
    targetId,
    targetType,
    userId,
  }: ReaderAnnotationsKey) => [
    ...readerAnnotationKeys.all,
    { activeOrganizationId, userId, targetId, targetType },
  ],
};

/**
 * The reader's own marks on one document and what colleagues shared. Keyed by
 * organization as well as document: the same decision or statute carries
 * different notes in each organization the reader belongs to.
 */
export const readerAnnotationsOptions = (key: ReaderAnnotationsKey) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: readerAnnotationKeys.forTarget(key),
      queryFn: async ({ signal }) => {
        const annotations = await collectAnnotationPages(async (cursor) => {
          const response = await api.reader.annotations.get({
            query: {
              limit: ANNOTATIONS_PAGE_SIZE,
              targetId: key.targetId,
              targetType: key.targetType,
              ...(cursor === undefined ? {} : { cursor }),
            },
            fetch: { signal },
          });
          return unwrapApiResponse(response);
        });
        return annotations;
      },
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    {
      // A mark lies on the text of its document and names its author, who is
      // listed while a member.
      resources: [
        RESOURCE_TYPE.CASE_LAW_DECISION,
        RESOURCE_TYPE.LEGISLATION_DOCUMENT,
        RESOURCE_TYPE.USER,
        RESOURCE_TYPE.ORGANIZATION,
      ],
      scope: {
        type: "organization",
        organizationId: key.activeOrganizationId,
        userId: key.userId,
      },
    },
  );

export type ReaderAnnotation = Awaited<
  ReturnType<
    NonNullable<ReturnType<typeof readerAnnotationsOptions>["queryFn"]>
  >
>[number];

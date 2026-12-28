import { panic } from "better-result";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { workspaceIsVisible } from "@stll/api-contract/workspace-status";
import { sha256Hex } from "@stll/sha256/bun";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { searchFacetsHandler } from "@/api/handlers/search/facets";
import {
  searchAggregationsHandler,
  searchHitsHandler,
} from "@/api/handlers/search/search";
import { readSearchPreview } from "@/api/lib/search/preview";
import type { GlobalSearchResultType } from "@/api/lib/search/types";
import { readAuthorizedWorkspaces } from "@/api/lib/workspaces/authorized-workspace-ids";

import type { GlobalSearchCallShape } from "./global-search-cases";
import {
  GLOBAL_SEARCH_FIXTURE,
  GLOBAL_SEARCH_TEXT,
  globalSearchFixtureLabel,
} from "./global-search-seed";

const PAGE_SIZE = 20;
/** Three pages of a hundred: past what anyone scrolls, still a cursor away. */
const FAR_PAGE = { size: 100, count: 3 } as const;
const FACET_BUCKETS = 20;

/**
 * What a call answered, in order, as fixture labels: hits, or the counts a
 * facet shows. `nextCursor` is null where no page follows.
 */
type GlobalSearchAnswer = { page: string[]; nextCursor: string | null };

const {
  bigMatterId,
  organizationId,
  previewIds,
  updatedFrom,
  updatedTo,
  userIds,
} = GLOBAL_SEARCH_FIXTURE;

const filtersOf = ({
  surface,
  query,
  result,
  filter,
}: GlobalSearchCallShape) => {
  const oneMatter =
    surface === "inMatter" || filter === "matter" || filter === "matterAndDate";
  const dated = filter === "date" || filter === "matterAndDate";
  const types: GlobalSearchResultType[] = result === "any" ? [] : [result];
  return {
    query: GLOBAL_SEARCH_TEXT[query],
    workspaceIds: oneMatter ? [bigMatterId] : [],
    types,
    kinds: [],
    editedByUserIds: filter === "editor" ? [userIds.owner] : [],
    mimeTypes: filter === "mimeType" ? [PDF_MIME_TYPE] : [],
    ...(dated ? { updatedFrom, updatedTo } : {}),
  };
};

/** The matters a request lists for its caller, as authentication reads them. */
const readActiveMatters = async (scopedDb: ScopedDb) =>
  (
    await scopedDb(
      async (tx) => await readAuthorizedWorkspaces(tx, { organizationId }),
    )
  )
    .unwrap("The caller's matters could not be read")
    .workspaces.filter(({ status }) => workspaceIsVisible(status))
    .map(({ id }) => id);

const previewIdOf = ({ result, role }: GlobalSearchCallShape) => {
  switch (result) {
    case "document":
    case "matter":
    case "contact":
      return previewIds[result];
    case "chat":
      return previewIds.chat[role];
    case "any":
      return panic("A preview names one result");
    default:
      result satisfies never;
      return panic("Unknown result type");
  }
};

const FACET_OF = {
  facetWorkspace: "workspace",
  facetEditor: "editor",
  facetMimeType: "mimeType",
} as const;

type CallOptions = {
  shape: GlobalSearchCallShape;
  scopedDb: ScopedDb;
  cursor?: string | undefined;
  limit?: number | undefined;
};

/** One call from the matters its caller may open to the answer it returns. */
export const callGlobalSearch = async ({
  shape,
  scopedDb,
  cursor,
  limit = PAGE_SIZE,
}: CallOptions): Promise<GlobalSearchAnswer> => {
  const { surface, result } = shape;
  const userId = userIds[shape.role];
  const caller = {
    organizationId,
    accessibleWorkspaceIds: await readActiveMatters(scopedDb),
    grantedScopes: undefined,
    scopedDb,
  };
  const body = filtersOf(shape);
  switch (surface) {
    case "hits":
    case "inMatter": {
      const answer = await searchHitsHandler({
        ...caller,
        userId,
        body: { ...body, limit, cursor },
      });
      return "hits" in answer
        ? {
            page: answer.hits.map(({ resource }) =>
              globalSearchFixtureLabel(resource.id),
            ),
            nextCursor: answer.nextCursor,
          }
        : panic("The search refused its call");
    }
    case "counts": {
      const answer = await searchAggregationsHandler({
        ...caller,
        userId,
        body,
      });
      return "facets" in answer
        ? {
            page: [
              `total=${String(answer.totalCount)}`,
              ...Object.entries(answer.facets).flatMap(([facet, buckets]) =>
                buckets.map(
                  ({ value, count }) =>
                    `${globalSearchFixtureLabel(value)}@${facet}=${String(count)}`,
                ),
              ),
            ],
            nextCursor: null,
          }
        : panic("The counts refused their call");
    }
    case "facetWorkspace":
    case "facetEditor":
    case "facetMimeType": {
      const answer = await searchFacetsHandler({
        ...caller,
        body: {
          ...body,
          facet: FACET_OF[surface],
          search: "",
          limit: FACET_BUCKETS,
        },
      });
      return "buckets" in answer
        ? {
            page: answer.buckets.map(
              ({ value, count }) =>
                `${globalSearchFixtureLabel(value)}=${String(count)}`,
            ),
            nextCursor: null,
          }
        : panic("The facet refused its call");
    }
    case "preview": {
      const preview = (
        await readSearchPreview(
          {
            query: body.query,
            resultId: previewIdOf(shape),
            type:
              result === "any" ? panic("A preview names one result") : result,
            organizationId,
            userId,
            accessibleWorkspaceIds: caller.accessibleWorkspaceIds,
          },
          scopedDb,
        )
      ).unwrap("The preview could not be read");
      return {
        page:
          preview === null
            ? []
            : [`preview=${sha256Hex(JSON.stringify(preview)).slice(0, 12)}`],
        nextCursor: null,
      };
    }
    default:
      surface satisfies never;
      return panic("Unknown search surface");
  }
};

/**
 * The cursor a later page starts at, read the way a caller reaches it, or
 * null when the results end before it.
 */
export const globalSearchPageCursor = async ({
  shape,
  scopedDb,
}: Pick<CallOptions, "shape" | "scopedDb">): Promise<string | null> => {
  const { count, size } =
    shape.page === "far" ? FAR_PAGE : { count: 1, size: PAGE_SIZE };
  let cursor: string | undefined;
  for (let read = 0; read < count; read += 1) {
    // db-await-in-loop: each page starts at the cursor of the one before.
    const { nextCursor } = await callGlobalSearch({
      shape,
      scopedDb,
      cursor,
      limit: size,
    });
    if (nextCursor === null) {
      return null;
    }
    cursor = nextCursor;
  }
  return cursor ?? null;
};

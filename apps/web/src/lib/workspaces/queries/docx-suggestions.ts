import { queryOptions } from "@tanstack/react-query";
import { panic } from "better-result";

import {
  DOCX_SUGGESTIONS_PAGE_SIZE_MAX,
  DOCX_SUGGESTIONS_PENDING_MAX,
  RESOURCE_TYPE,
} from "@stll/api-contract";
import { pushEach } from "@stll/collections";

import {
  readOnCurrentPage,
  retryOnCurrentPage,
} from "@/lib/account/read-on-current-page";
import { api } from "@/lib/api";
import type { WebApiRoutes } from "@/lib/api";
import { parseDeterministicDate } from "@/lib/deterministic-date";
import { unwrapApiResponse } from "@/lib/errors/api";
import { captureQueryError } from "@/lib/errors/query-result";
import { visitCursorPages } from "@/lib/infinite-query";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

import { draftHolderIn } from "./docx-suggestion-answers.logic";
import { entityReadKey } from "./entity-keys.logic";

/**
 * Responses carry timestamps as ISO strings. Hydration, the pending-list cache
 * and the review store need real Dates, so every response carrying a
 * suggestion `createdAt` is read through here.
 */
export const readDocxSuggestionCreatedAt = (value: string): Date =>
  parseDeterministicDate(value) ??
  panic("The DOCX suggestion API returned an invalid createdAt");

type SerializedDocxSuggestion =
  WebApiRoutes["docx-suggestions"][":workspaceId"]["entity"][":entityId"]["get"]["response"][200]["items"][number];

const readDocxSuggestionItem = ({
  createdAt,
  ...item
}: SerializedDocxSuggestion) => ({
  ...item,
  draftHolder: draftHolderIn(item),
  createdAt: readDocxSuggestionCreatedAt(createdAt),
});

// Each hydration fetch requests a full page.
// Page ALL pending rows up to DOCX_SUGGESTIONS_PENDING_MAX: pending drives the
// actionable panel and must never be crowded out of hydration by resolved
// history. A capped pending hydration is reported (never silently truncated)
// so the missing tail is observable.

type DocxSuggestionsKey = {
  workspaceId: string;
  entityId: string;
};

const docxSuggestionsKeys = {
  all: ({ workspaceId, entityId }: DocxSuggestionsKey) =>
    entityReadKey(workspaceId, entityId, "docx-suggestions"),
};

export const docxSuggestionsOptions = ({
  workspaceId,
  entityId,
}: DocxSuggestionsKey) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: docxSuggestionsKeys.all({ workspaceId, entityId }),
      retry: retryOnCurrentPage,
      queryFn: async ({ signal }) => {
        const endpoint = api["docx-suggestions"]({ workspaceId }).entity({
          entityId,
        });

        // Page through one status (oldest first) up to `max` rows. Returns the
        // accumulated items and the live `nextCursor` so the caller can tell a
        // fully-drained status apart from one truncated by its cap.
        const pageStatus = async (
          status: "pending" | "accepted" | "rejected",
          max: number,
        ) => {
          const result: {
            items: SerializedDocxSuggestion[];
            nextCursor: string | null;
          } = { items: [], nextCursor: null };
          await visitCursorPages({
            getPage: async (cursor) =>
              await readOnCurrentPage(async () =>
                unwrapApiResponse(
                  await endpoint.get({
                    query: {
                      status,
                      limit: DOCX_SUGGESTIONS_PAGE_SIZE_MAX,
                      ...(cursor === undefined ? {} : { cursor }),
                    },
                    fetch: { signal },
                  }),
                ),
              ),
            visit: (page) => {
              pushEach(result.items, page.items);
              result.nextCursor = page.nextCursor;
            },
            shouldContinue: () => result.items.length < max,
          });
          return result;
        };

        // Hydrate only the PENDING rows — the actionable set — and page them
        // completely so history can never crowd them out. Resolved rows are
        // deliberately not re-fetched on reload: accepted changes already live
        // in the document (as tracked changes) and rejected ones are gone, so
        // the reviewed section simply starts empty. This also keeps hydration to
        // a single request per document open (the route network budget), rather
        // than fanning out to a request per status.
        const pending = await pageStatus(
          "pending",
          DOCX_SUGGESTIONS_PENDING_MAX,
        );

        // A live cursor after the pending loop means the cap stopped us short
        // with more pending rows still available. Surface it so a truncated
        // pending hydration is never silent.
        if (pending.nextCursor !== null) {
          captureQueryError(
            new Error(
              `docx-suggestions pending hydration capped at ${DOCX_SUGGESTIONS_PENDING_MAX} rows for entity ${entityId}; newer pending suggestions were not loaded`,
            ),
            {
              fingerprintKey: "docxSuggestionsOptions.queryFn:Error",
              scope: {
                type: "handler",
                handlerId: "docxSuggestionsOptions.queryFn:Error",
              },
            },
          );
        }

        return {
          items: pending.items.map(readDocxSuggestionItem),
        };
      },
    }),
    // A suggestion belongs to its document.
    {
      resources: [RESOURCE_TYPE.ENTITY],
      scope: { type: "workspace", workspaceId },
    },
  );

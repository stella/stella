import * as v from "valibot";

import { listDecisionCitationsQuerySchema } from "@/api/handlers/case-law/decisions/citation-graph";
import {
  completeDecisionCitations,
  prepareDecisionCitations,
} from "@/api/handlers/case-law/decisions/citation-passages";
import type { DecisionCitationsRead } from "@/api/handlers/case-law/decisions/citation-passages";
import { createSafePublicSubjectFollowUpHandler } from "@/api/handlers/case-law/decisions/public-subject";
import { citationsResponseSchema } from "@/api/handlers/case-law/public-response-schemas";
import { status } from "@/api/http/status";
import {
  ACCOUNT_ACCESS,
  safePublicHandlerResponseSchemasWithStatusText,
} from "@/api/lib/api-handlers";
import type { PublicHandlerConfig } from "@/api/lib/api-handlers";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { LIMITS } from "@/api/lib/limits";
import { projectResponseText } from "@/api/lib/search/project-response-text";

const unreadablePageStatus = (
  read: Exclude<DecisionCitationsRead, { type: "page" }>,
) =>
  read.type === "invalid_cursor"
    ? status(400, { message: "Invalid cursor" })
    : status(422, { message: "Doctrine filtering is unavailable" });

/** One page of the decisions a decision cites, or is cited by. */
const listDecisionCitations = createSafePublicSubjectFollowUpHandler({
  config: {
    effect: "unverified",
    contract: "patch",
    cache: { kind: "none" },
    response: safePublicHandlerResponseSchemasWithStatusText(
      citationsResponseSchema,
    ),
    accountAccess: ACCOUNT_ACCESS.sandbox,
    contentDelivery: {
      type: "public",
      reason: "Returns citation text from published court decisions.",
    },
    mcp: { type: "internal", reason: "public_indexing" },
    params: v.object({ decisionId: resourceIdSchema("caseLawDecision") }),
    query: listDecisionCitationsQuerySchema,
  } satisfies PublicHandlerConfig,
  caseLawDb: caseLawPublicReadDb,
  locate: ({ params: { decisionId } }) => ({ kind: "id", id: decisionId }),
  read: async (subject, { query }) =>
    await prepareDecisionCitations({
      subject,
      cursor: query.cursor,
      direction: query.direction === "incoming" ? "cited_by" : "cites",
      ...(query.doctrine === undefined ? {} : { doctrine: query.doctrine }),
      ...(query.polarity === undefined ? {} : { polarity: query.polarity }),
      limit: LIMITS.caseLawDecisionCitationPageSize,
    }),
  followUp: async (prepared) => {
    if (prepared.type !== "page") {
      return unreadablePageStatus(prepared);
    }
    const read = await completeDecisionCitations({
      caseLawDb: caseLawPublicReadDb,
      prepared,
    });
    if (read.type !== "page") {
      return unreadablePageStatus(read);
    }
    return projectResponseText(
      {
        tracking: read.page.tracking,
        unlinkedJurisdictions: [...read.page.unlinkedJurisdictions],
        doctrineAvailability: read.page.doctrineAvailability,
        items: read.page.items.map(({ passage: _passage, ...item }) => item),
        limit: prepared.page.limit,
        nextCursor: read.page.nextCursor,
      },
      citationsResponseSchema,
    );
  },
});

export default listDecisionCitations;

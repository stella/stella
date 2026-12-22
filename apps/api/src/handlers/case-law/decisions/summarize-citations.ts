import * as v from "valibot";

import { summarizeDecisionCitationsHandler } from "@/api/handlers/case-law/decisions/citation-graph";
import type { DecisionCitationSummary } from "@/api/handlers/case-law/decisions/citation-graph";
import { createSafePublicSubjectHandler } from "@/api/handlers/case-law/decisions/public-subject";
import { citationSummaryResponseSchema } from "@/api/handlers/case-law/public-response-schemas";
import {
  ACCOUNT_ACCESS,
  safePublicHandlerResponseSchemasWithStatusText,
} from "@/api/lib/api-handlers";
import type { PublicHandlerConfig } from "@/api/lib/api-handlers";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { occurringTreatments } from "@/api/lib/case-law/citation-vocabulary";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { projectResponseText } from "@/api/lib/search/project-response-text";

const config = {
  effect: "unverified",
  contract: "patch",
  cache: { kind: "none" },
  response: safePublicHandlerResponseSchemasWithStatusText(
    citationSummaryResponseSchema,
  ),
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "public_indexing" },
  params: v.object({ decisionId: resourceIdSchema("caseLawDecision") }),
} satisfies PublicHandlerConfig;

export const citationSummaryResponse = ({
  incoming,
  outgoing,
  incomingByYear,
  ...metadata
}: DecisionCitationSummary) =>
  projectResponseText(
    {
      ...metadata,
      incoming: occurringTreatments(incoming),
      outgoing: occurringTreatments(outgoing),
      incomingByYear: incomingByYear.map((row) => ({
        year: row.year,
        ...occurringTreatments(row),
      })),
    },
    citationSummaryResponseSchema,
  );

/** Citation counts per direction and treatment, and incoming counts by year. */
const summarizeDecisionCitations = createSafePublicSubjectHandler({
  config,
  caseLawDb: caseLawPublicReadDb,
  locate: ({ params: { decisionId } }) => ({ kind: "id", id: decisionId }),
  read: async (subject) =>
    citationSummaryResponse(
      await summarizeDecisionCitationsHandler({ subject }),
    ),
});

export default summarizeDecisionCitations;

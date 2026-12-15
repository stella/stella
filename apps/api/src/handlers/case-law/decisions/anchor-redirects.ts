import * as v from "valibot";

import {
  DECISION_ANCHOR_MAX_LENGTH,
  DECISION_ANCHOR_REDIRECT_MAX_ANCHORS,
  decisionAnchorRedirectsResponseSchema,
} from "@stll/api-contract/case-law-anchor-redirects";

import { createSafePublicSubjectHandler } from "@/api/handlers/case-law/decisions/public-subject";
import {
  ACCOUNT_ACCESS,
  safePublicHandlerResponseSchemasWithStatusText,
} from "@/api/lib/api-handlers";
import type { PublicHandlerConfig } from "@/api/lib/api-handlers";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import type { CaseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { readDecisionAnchorRedirects } from "@/api/lib/case-law/decision-anchor-redirects";
import { decisionIdOf } from "@/api/lib/case-law/public-subject";
import { resourceIdSchema } from "@/api/lib/custom-schema";

/**
 * The anchors a reader holds, one batch. A batch of publisher anchors runs
 * past what a query string carries, so the batch is a body.
 */
const anchorsBodySchema = v.object({
  anchors: v.pipe(
    v.array(
      v.pipe(
        v.string(),
        v.trim(),
        v.minLength(1, "An anchor is not empty"),
        v.maxLength(
          DECISION_ANCHOR_MAX_LENGTH,
          `An anchor is at most ${String(DECISION_ANCHOR_MAX_LENGTH)} characters`,
        ),
      ),
    ),
    v.minLength(1, "Name at least one anchor"),
    v.maxLength(
      DECISION_ANCHOR_REDIRECT_MAX_ANCHORS,
      `Name at most ${String(DECISION_ANCHOR_REDIRECT_MAX_ANCHORS)} anchors`,
    ),
    v.transform((anchors) => [...new Set(anchors)]),
  ),
});

const config = {
  effect: "unverified",
  contract: "patch",
  cache: { kind: "none" },
  response: safePublicHandlerResponseSchemasWithStatusText(
    decisionAnchorRedirectsResponseSchema,
  ),
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "public_indexing" },
  params: v.object({ decisionId: resourceIdSchema("caseLawDecision") }),
  aggregateMutation: {
    type: "independent",
    reason:
      "Reads a decision's anchor redirects from the public corpus; writes nothing.",
  },
  body: anchorsBodySchema,
} satisfies PublicHandlerConfig;

/**
 * Where block anchors of an earlier version of the decision's document went.
 * The caller combines each answer with the document it holds
 * (`resolveDecisionAnchor` in the API contract).
 */
export const createReadDecisionAnchorRedirectsHandler = (
  caseLawDb: CaseLawPublicReadDb = caseLawPublicReadDb,
) =>
  createSafePublicSubjectHandler({
    config,
    caseLawDb,
    locate: ({ params: { decisionId } }) => ({ kind: "id", id: decisionId }),
    read: async ({ id, tx }, { body: { anchors } }) => ({
      items: await readDecisionAnchorRedirects(tx, {
        decisionId: decisionIdOf(id),
        anchors,
      }),
    }),
  });

const readDecisionAnchorRedirectsRoute =
  createReadDecisionAnchorRedirectsHandler();

export default readDecisionAnchorRedirectsRoute;

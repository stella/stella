import { DECISION_BODY_UNAVAILABLE_REASON } from "@stll/api-contract/case-law-text-field";
import { hasReadableAst } from "@stll/legal-ast/document-ast";

import type { ReadableDecision } from "@/api/handlers/case-law/decisions/get-deferred-document";
import { transientDecisionAstProjection } from "@/api/handlers/case-law/decisions/served-ast";
import {
  resolveDecisionBodyPayload,
  withResolvedDecisionBody,
} from "@/api/lib/case-law/decision-body-payload";

/**
 * A read that serves `document` in place of the stored one, for one response.
 * Only a document whose body is empty gains the plaintext.
 */
export const withTransientDocument = async (
  decision: ReadableDecision,
  document: { documentAst: unknown; fulltext: string | null },
): Promise<ReadableDecision> => {
  // The document is already chosen, so its paragraphs and anchors stay as they
  // are through body resolution.
  const ast = hasReadableAst(document.documentAst)
    ? document.documentAst
    : null;
  const selected = await resolveDecisionBodyPayload({
    textFields: decision.textFields,
    ast,
    readFulltext: () => ({
      payload: document.fulltext,
      unavailable: false,
    }),
  });
  const projection =
    ast !== null
      ? await transientDecisionAstProjection(ast)
      : {
          documentAst: null,
          projectionDigest: null,
          documentAstSource: null,
          sections: decision.sections,
        };
  if (
    selected.projection.supplementDiagnostic !== null ||
    selected.projection.content.type === "ast" ||
    (projection.documentAst === null && Boolean(document.fulltext))
  ) {
    // This branch's response carries no body-state field.
    const { bodyUnavailableReason: _bodyUnavailableReason, ...withoutState } =
      decision;
    return withResolvedDecisionBody(
      {
        ...withoutState,
        documentAst: projection.documentAst,
        projectionDigest: projection.projectionDigest,
        documentAstSource: projection.documentAstSource,
        sections: projection.sections,
        documentPending: false,
        hasDocument: true,
        fulltext: projection.documentAst === null ? document.fulltext : null,
      },
      selected,
    );
  }
  return withResolvedDecisionBody(
    {
      ...decision,
      documentAst: projection.documentAst,
      projectionDigest: projection.projectionDigest,
      documentAstSource: projection.documentAstSource,
      sections: projection.sections,
      documentPending: false,
      hasDocument: true,
      bodyUnavailableReason:
        selected.projection.content.type === "absent"
          ? DECISION_BODY_UNAVAILABLE_REASON.emptyPayload
          : null,
      fulltext: selected.fulltext,
    },
    selected,
  );
};

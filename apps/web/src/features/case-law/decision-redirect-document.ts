import type { QueryClient } from "@tanstack/react-query";

import { DECISION_READ_RESOLUTION } from "@stll/api-contract/case-law-decision-resolution";
import { DOCUMENT_WINDOW_KIND } from "@stll/legal-ast/document-window";

import type { PublicCaseLawDecision } from "@/features/case-law/public-decision";
import { decisionOptions } from "@/features/case-law/queries/decisions";

type RedirectDocumentOptions = {
  queryClient: QueryClient;
  /** The decision a page read answered with: possibly only its head. */
  decision: Pick<
    PublicCaseLawDecision,
    "documentAst" | "documentWindow" | "id" | "resolution"
  >;
  caseFileCursor: string | undefined;
};

/**
 * The document a canonical redirect resolves its fragment against (see
 * `anchorAfterResolution`). A page read carries the decision's head, and
 * reasons absorbed into a long judgment can sit past it, so a redirect that
 * must find them reads the whole decision. Only that redirect does: it renders
 * nothing, so the whole read never reaches a server render. Another
 * publisher's row of the same document needs no whole read: its anchors name
 * the decision's own blocks.
 */
export const redirectDocumentAst = async ({
  queryClient,
  decision,
  caseFileCursor,
}: RedirectDocumentOptions): Promise<unknown> => {
  if (
    decision.documentWindow.kind === DOCUMENT_WINDOW_KIND.whole ||
    decision.resolution.type !== DECISION_READ_RESOLUTION.ABSORBED_SUPPLEMENT
  ) {
    return decision.documentAst;
  }
  const whole = await queryClient.query(
    decisionOptions(decision.id, caseFileCursor),
  );
  return whole.documentAst;
};

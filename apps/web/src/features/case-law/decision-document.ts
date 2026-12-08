import { useMemo } from "react";

import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { panic } from "better-result";

import { parseDocumentAst } from "@stll/legal-ast/document-ast";
import { DOCUMENT_WINDOW_KIND } from "@stll/legal-ast/document-window";

import {
  DOCUMENT_REST_COMPLETE,
  type DocumentRest,
} from "@/components/legal-reader/document-rest-status";
import type { PublicCaseLawDecision } from "@/features/case-law/public-decision";
import {
  decisionOptions,
  decisionPageOptions,
} from "@/features/case-law/queries/decisions";
import type { DecisionPageSource } from "@/features/case-law/queries/decisions";
import { detached } from "@/lib/detached";
import { queryView } from "@/lib/query-view.logic";

/**
 * The decision a page's loader resolved, read back from the query cache the
 * loader filled. A server render dehydrates that entry once; were it also in
 * the loader data, the page would carry the document twice.
 */
export const usePublicDecisionPage = (
  source: DecisionPageSource,
): PublicCaseLawDecision => useSuspenseQuery(decisionPageOptions(source)).data;

export type DecisionDocument = {
  /**
   * The decision as far as it has been read: its opening blocks while only
   * its head is on screen, then all of it.
   */
  decision: PublicCaseLawDecision;
  /** How the rest of the decision is coming in. */
  rest: DocumentRest;
};

/**
 * A head read's decision with its opening blocks alone. The read also
 * carries the headings after the cut, for an outline; a decision reader
 * shows blocks in document order, so those wait for the whole decision.
 */
export const decisionHead = (
  decision: PublicCaseLawDecision,
): PublicCaseLawDecision => {
  const window = decision.documentWindow;
  if (window.kind === DOCUMENT_WINDOW_KIND.whole) {
    return decision;
  }
  const ast = parseDocumentAst(decision.documentAst);
  return ast === null
    ? decision
    : {
        ...decision,
        documentAst: {
          ...ast,
          blocks: ast.blocks.slice(0, window.headBlockCount),
        },
      };
};

/**
 * The document a decision page shows. A page read carries the decision's
 * head; when that is not the whole decision, the browser reads the whole one
 * once the page is on screen and the reader swaps it in below the head it
 * already shows. A server render never runs that read (queries do not fetch
 * while a server renders), so a server renders the head alone, whatever the
 * decision's length.
 */
export const useDecisionDocument = (
  decision: PublicCaseLawDecision,
  caseFileCursor: string | undefined,
): DecisionDocument => {
  const head = decision.documentWindow.kind === DOCUMENT_WINDOW_KIND.head;
  // One head per read: the reader lands a fragment once per AST it is handed,
  // so a new one on every render would pull the reader back to it.
  // oxlint-disable-next-line no-manual-memo/no-manual-memo -- an effect dependency must stay stable: the paragraph landing keys on this AST's identity
  const shownHead = useMemo(() => decisionHead(decision), [decision]);
  const whole = useQuery({
    ...decisionOptions(decision.id, caseFileCursor),
    enabled: head,
  });

  if (!head) {
    return { decision, rest: DOCUMENT_REST_COMPLETE };
  }
  // A decision read is never empty: it answers the decision or fails.
  const view = queryView(whole, { isEmpty: () => false });
  switch (view.type) {
    case "items":
      return { decision: view.items, rest: DOCUMENT_REST_COMPLETE };
    case "pending":
      return { decision: shownHead, rest: { type: "loading" } };
    case "error":
      return {
        decision: shownHead,
        rest: {
          type: "failed",
          retry: () => {
            detached(view.retry(), "case-law.reader-rest-retry");
          },
        },
      };
    case "empty":
      return panic("A whole decision read answered empty");
    default:
      view satisfies never;
      return panic("Unhandled whole decision read state");
  }
};

/** The case-file page a page read was made for, which the whole read keeps. */
export const pageSourceCaseFileCursor = (
  source: DecisionPageSource,
): string | undefined =>
  source.kind === "id" ? source.caseFileCursor : source.key.caseFileCursor;

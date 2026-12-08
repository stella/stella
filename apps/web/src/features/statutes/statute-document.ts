import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { panic } from "better-result";

import { parseDocumentAst } from "@stll/legal-ast/document-ast";
import type { Block, HeadingBlock } from "@stll/legal-ast/document-ast";
import {
  DOCUMENT_WINDOW_KIND,
  documentHeadParts,
} from "@stll/legal-ast/document-window";

import {
  statuteOptions,
  statutePageOptions,
} from "@/features/statutes/queries/statutes";
import type {
  PublicStatute,
  StatutePageSource,
} from "@/features/statutes/queries/statutes";
import { isStatuteWindowGap } from "@/features/statutes/statute-expression";
import { detached } from "@/lib/detached";
import { queryView } from "@/lib/query-view.logic";

/**
 * The statute a page's loader resolved, read back from the query cache the
 * loader filled. A server render dehydrates that entry once; were it also
 * in the loader data, the page would carry the act twice.
 *
 * Null when a later read of the same address no longer answers with a
 * consolidation (the cache entry was refetched after the corpus changed).
 */
export const usePublicStatutePage = (
  source: StatutePageSource,
): PublicStatute | null => {
  const { data } = useSuspenseQuery(statutePageOptions(source));
  return data === null || isStatuteWindowGap(data) ? null : data;
};

export type StatuteDocumentRest =
  | { type: "complete" }
  | { type: "loading" }
  | { type: "failed"; retry: () => void };

export type StatuteDocument = {
  /** The consolidation as far as it has been read: its head, then all of it. */
  statute: PublicStatute;
  /**
   * The blocks read so far, in document order; null when the consolidation
   * has no usable AST and the reader shows its plain text.
   */
  blocks: Block[] | null;
  /**
   * The headings after the head while only the head is on screen, so the
   * outline shows the act's whole structure from the first paint. Empty once
   * the whole act is.
   */
  laterHeadings: readonly HeadingBlock[];
  /** How the rest of the act is coming in. */
  rest: StatuteDocumentRest;
};

const COMPLETE: StatuteDocumentRest = { type: "complete" };

const documentOf = (
  statute: PublicStatute,
  rest: StatuteDocumentRest,
): StatuteDocument => {
  const ast = parseDocumentAst(statute.documentAst);
  if (ast === null) {
    return { statute, blocks: null, laterHeadings: [], rest };
  }
  const { head, laterHeadings } = documentHeadParts(
    ast.blocks,
    statute.documentWindow,
  );
  return { statute, blocks: head, laterHeadings, rest };
};

/**
 * The document a statute reader shows. A page read carries the act's head;
 * when that is not the whole act, the browser reads the whole consolidation
 * once the page is on screen and the reader swaps it in below the head it
 * already shows. A server render never runs that read (queries do not fetch
 * while a server renders), so a server renders the head alone, whatever the
 * act's length. Null without a consolidation to read.
 */
export const useStatuteDocument = (
  statute: PublicStatute | null,
): StatuteDocument | null => {
  const window = statute?.documentWindow ?? null;
  const whole = useQuery({
    ...statuteOptions(statute?.id ?? ""),
    enabled: window?.kind === DOCUMENT_WINDOW_KIND.head,
  });

  if (statute === null || window === null) {
    return null;
  }
  if (window.kind === DOCUMENT_WINDOW_KIND.whole) {
    return documentOf(statute, COMPLETE);
  }
  // A consolidation is never empty: the read answers the act or fails.
  const view = queryView(whole, { isEmpty: () => false });
  switch (view.type) {
    case "items":
      return documentOf(view.items, COMPLETE);
    case "pending":
      return documentOf(statute, { type: "loading" });
    case "error":
      return documentOf(statute, {
        type: "failed",
        retry: () => {
          detached(view.retry(), "statutes.reader-rest-retry");
        },
      });
    case "empty":
      return panic("A whole consolidation read answered empty");
    default:
      view satisfies never;
      return panic("Unhandled whole statute read state");
  }
};

/**
 * Unified citation primitives shared by:
 *  - extraction-cell justifications (table + metadata peek)
 *  - chat assistant messages
 *
 * The frontend always works with `Citation` regardless of where the
 * citation came from. The renderer emits chips, the workspace store
 * dispatches clicks, and the file-viewer wiring consumes them. A new
 * source (e.g. case-law decisions citing paragraphs) just needs to
 * map into this type.
 */

import { panic } from "better-result";

import type { JustificationContent } from "@/lib/types";

type PdfBatesCitation = {
  kind: "pdf-bates";
  fileFieldId: string;
  bates: string;
  pageNumber: number;
};

/**
 * A DOCX citation, discriminated by whether its quote was grounded
 * against an allow-listed source block server-side.
 *
 * - `verified`: the quote matched a real block. It carries the block's
 *   literal `text` (shown as the quote) and the `blockId` the renderer
 *   navigates to; click-to-scroll is a navigation extra, not a
 *   prerequisite to seeing the source.
 * - `unverified`: the model's quote matched no source block. There is no
 *   navigable block, so the renderer shows the raw `text` as a
 *   non-clickable hint — an unverified citation is a hint, not a source.
 */
type DocxFolioCitation =
  | {
      kind: "docx-folio";
      citationStatus: "verified";
      fileFieldId: string;
      blockId: string;
      text: string;
    }
  | {
      kind: "docx-folio";
      citationStatus: "unverified";
      fileFieldId: string;
      text: string;
    };

/**
 * One passage of a court decision. It names no file field: the corpus is
 * public and a decision is addressed by its own id, so the target is the
 * anchor the reader scrolls to rather than a page of a workspace file.
 */
type DecisionPassageCitation = {
  kind: "decision-passage";
  anchorId: string;
  /** The number the court printed on the cited block; null when none. */
  courtParagraphNumber: number | null;
  excerpt: string;
};

export type Citation =
  PdfBatesCitation | DocxFolioCitation | DecisionPassageCitation;

/**
 * The workspace file a citation points into, or null when it points at
 * something that is not one. Exhaustive, so a new citation kind has to say
 * which it is rather than defaulting into a file filter it does not belong to.
 */
export const citationFileFieldId = (citation: Citation): string | null => {
  switch (citation.kind) {
    case "pdf-bates":
    case "docx-folio":
      return citation.fileFieldId;
    case "decision-passage":
      return null;
    default:
      citation satisfies never;
      return panic(`Unhandled citation kind: ${String(citation)}`);
  }
};

/** Where in a file an answer was read: a page, or a passage of a Word file. */
export type CitedPlace =
  { kind: "page"; pageNumber: number } | { kind: "passage" };

/**
 * The place in `fileFieldId` its viewer opens for an answer, or null when the
 * answer cites none there. An answer read from several pages opens at the
 * first of them. A Word file has no fixed pages, so its answer opens at the
 * quoted passage; a quote that was not found in the file is not a place.
 */
export const answerSourceIn = ({
  content,
  fileFieldId,
}: {
  content: JustificationContent;
  fileFieldId: string;
}): CitedPlace | null => {
  let pageNumber: number | null = null;
  let hasPassage = false;
  for (const citation of iterateJustificationCitations(content)) {
    if (citationFileFieldId(citation) !== fileFieldId) {
      continue;
    }
    if (citation.kind === "pdf-bates") {
      pageNumber = Math.min(
        pageNumber ?? citation.pageNumber,
        citation.pageNumber,
      );
    }
    if (
      citation.kind === "docx-folio" &&
      citation.citationStatus === "verified"
    ) {
      hasPassage = true;
    }
  }
  if (pageNumber !== null) {
    return { kind: "page", pageNumber };
  }
  return hasPassage ? { kind: "passage" } : null;
};

// Walk a justification content and yield every Citation in document
// order. `JustificationContent` already groups by `fileFieldId`, so
// we only flatten statements + cites.
export const iterateJustificationCitations = function* (
  content: JustificationContent,
): Generator<Citation> {
  for (const block of content.blocks) {
    switch (block.kind) {
      case "pdf-bates": {
        for (const statement of block.statements) {
          for (const citation of statement.citations) {
            yield {
              kind: "pdf-bates",
              fileFieldId: block.fileFieldId,
              bates: citation.bates,
              pageNumber: citation.pageNumber,
            };
          }
        }
        break;
      }
      // Verdict blocks carry a rationale, not document citations.
      case "playbook-verdict":
        break;
      case "decision-passage": {
        yield {
          kind: "decision-passage",
          anchorId: block.anchorId,
          courtParagraphNumber: block.courtParagraphNumber,
          excerpt: block.excerpt,
        };
        break;
      }
      case "docx-folio": {
        for (const statement of block.statements) {
          for (const citation of statement.citations) {
            // Legacy justifications persisted before the verified/unverified
            // split have no `citationStatus`; they were allow-listed at write
            // time, so treat the absence as verified.
            if (citation.citationStatus === "unverified") {
              yield {
                kind: "docx-folio",
                citationStatus: "unverified",
                fileFieldId: block.fileFieldId,
                text: citation.text,
              };
              continue;
            }
            yield {
              kind: "docx-folio",
              citationStatus: "verified",
              fileFieldId: block.fileFieldId,
              blockId: citation.blockId,
              text: citation.text,
            };
          }
        }
        break;
      }
      default:
        block satisfies never;
        panic(`Unhandled justification block: ${String(block)}`);
    }
  }
};

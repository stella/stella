import type { ComponentProps, RefObject } from "react";

import { statuteAnchorSchemeFor } from "@stll/api-contract/statute-anchor-schemes";
import type { AnnotationAnchorSource } from "@stll/decision-reader/annotation-anchors";
import { readerAnchorPiecesOf } from "@stll/legal-ast/case-law-reader";
import { provisionNumberingOf } from "@stll/legal-ast/statute-anchor-scheme";

import { AnnotationToolbar } from "@/components/legal-reader/annotations/annotation-toolbar";
import { GuestAnnotationPrompt } from "@/components/legal-reader/annotations/guest-annotation-prompt";
import { OrphanedAnnotationsNotice } from "@/components/legal-reader/annotations/orphaned-annotations-notice";
import { placeReaderAnnotations } from "@/components/legal-reader/annotations/reader-annotation-placement.logic";
import type { ReaderAnnotationTarget } from "@/components/legal-reader/annotations/reader-annotation-target";
import { useActiveReaderAnnotation } from "@/components/legal-reader/annotations/use-active-reader-annotation";
import { useReaderAnnotations } from "@/components/legal-reader/annotations/use-reader-annotations";
import {
  statuteAnnotationBlocks,
  StatuteText,
} from "@/features/statutes/components/statute-text";
import { provisionByBlockAnchor } from "@/features/statutes/statute-reader-blocks";
import { detached } from "@/lib/detached";

type AnnotatedStatuteTextProps = Omit<
  ComponentProps<typeof StatuteText>,
  "annotationAnchors" | "statuteAnchors"
> & {
  country: string;
  documentType: string | null;
  eli: string;
  /** The title as the publisher prints it; `statuteTitle` is the reader's. */
  officialTitle: string;
  scrollContainerRef: RefObject<HTMLElement | null>;
};

/**
 * The statute's text with the reader's own marks on it, and the mark-up bar
 * that puts them there. The same bar, store and API the decision reader uses:
 * only the document it names differs.
 *
 * The consolidation's own id is the target, so a mark always belongs to the
 * exact wording it was placed on and a later amendment cannot move it.
 */
export const AnnotatedStatuteText = ({
  country,
  documentType,
  eli,
  officialTitle,
  scrollContainerRef,
  ...statuteText
}: AnnotatedStatuteTextProps) => {
  const scheme = statuteAnchorSchemeFor(country);
  const target = {
    type: "statute",
    country,
    documentType,
    eli,
    id: statuteText.documentId,
    officialTitle,
    provisionByAnchorId: provisionByBlockAnchor(
      statuteText.blocks,
      provisionNumberingOf(scheme),
    ),
    title: statuteText.statuteTitle,
    versionValidFrom: statuteText.versionValidFrom,
  } as const satisfies ReaderAnnotationTarget;
  const annotations = useReaderAnnotations(target);
  // Every mark is drawn where its words are in this consolidation's text,
  // which a re-parse since it was made may have moved, or listed apart.
  const { orphaned, placed } = placeReaderAnnotations(
    annotations.annotations,
    statuteAnnotationBlocks(statuteText.blocks, statuteText.fulltext).flatMap(
      readerAnchorPiecesOf,
    ),
  );
  const { activeAnnotation, activeSpans, clearActive, setActiveAnnotationId } =
    useActiveReaderAnnotation({
      annotations: placed,
      scrollContainerRef,
    });
  const annotationAnchors: AnnotationAnchorSource[] = placed.map((item) => ({
    blockAnchorId: item.blockAnchorId,
    color: item.color,
    endOffset: item.endOffset,
    id: item.id,
    kind: item.kind,
    quote: item.quote,
    startOffset: item.startOffset,
    style: item.style,
  }));

  return (
    <>
      {/* Sticky rather than above the scroll container: the statutes reader
          scrolls the whole column, so a banner outside it would sit under the
          shell's own chrome. */}
      <GuestAnnotationPrompt
        className="sticky top-0 z-20"
        count={annotations.guestCount}
      />
      <OrphanedAnnotationsNotice
        orphaned={orphaned}
        removal={{
          type: "undoable",
          run: (id) => {
            detached(
              annotations.controller.remove(id),
              "legal-reader.annotation-remove",
            );
          },
        }}
      />
      <StatuteText
        {...statuteText}
        annotationAnchors={annotationAnchors}
        statuteAnchors={scheme}
      />

      <AnnotationToolbar
        activeAnnotation={activeAnnotation}
        activeSpans={activeSpans}
        controller={annotations.controller}
        mode={annotations.mode}
        onActivateAnnotation={setActiveAnnotationId}
        onClearActive={clearActive}
        scrollContainerRef={scrollContainerRef}
        target={target}
      />
    </>
  );
};

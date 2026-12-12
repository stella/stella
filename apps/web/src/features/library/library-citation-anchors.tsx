import type { MouseEvent, ReactNode } from "react";

import { Link } from "@tanstack/react-router";

import { createCaseLawDecisionRouteParams } from "@stll/api-contract/case-law-decision-route";
import type { AnnotationAnchorSource } from "@stll/decision-reader/annotation-anchors";
import { annotationTextAnchors } from "@stll/decision-reader/annotation-anchors";
import { isPlainPrimaryClick } from "@stll/decision-reader/citation-click";
import { LEGAL_CITATION_LINK_CLASS_NAME } from "@stll/decision-reader/citation-link";
import type { TextAnchor } from "@stll/decision-reader/document-ast-text";
import { readerAnchorPiecesOf } from "@stll/legal-ast/case-law-reader";
import type { Block } from "@stll/legal-ast/document-ast";

import { createCaseDecisionViewTab } from "@/components/inspector/case-decision-view";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { createStatuteLinkTarget } from "@/lib/statutes/statute-route";

export type LibraryStatuteTarget = {
  documentId: string;
  country: string;
  eli: string;
  slug: string | null;
  title: string;
  versionValidFrom: string | null;
};

export type LibraryDecisionTarget = {
  id: string;
  caseNumber: string;
  court: string;
  country: string;
  language: string | null;
  slug: string | null;
};

export type LibraryCitationOccurrenceItem = {
  id: string;
  targetKind: string;
  targetEli: string | null;
  targetProvisionAnchor: string | null;
  targetDecisionId: string | null;
  rawText: string;
  blockAnchorId: string;
  startOffset: number;
  endOffset: number;
  statuteTarget?: LibraryStatuteTarget | null;
  decisionTarget?: LibraryDecisionTarget | null;
};

export const useOpenLibraryCitation = () => {
  const openView = useInspectorTabsStore((s) => s.openView);

  const openStatute = (
    target: LibraryStatuteTarget,
    anchorId?: string | null,
  ) => {
    openView({
      type: "statute",
      id: `statute:${target.documentId}`,
      label: target.title,
      payload: {
        country: target.country,
        documentId: target.documentId,
        eli: target.eli,
        slug: target.slug,
        statuteTitle: target.title,
        versionValidFrom: target.versionValidFrom,
        citedAnchorIds: [],
        ...(anchorId ? { anchorId } : {}),
      },
    });
  };

  const openDecision = (target: LibraryDecisionTarget) => {
    openView(
      createCaseDecisionViewTab({
        decisionId: target.id,
        caseNumber: target.caseNumber,
        court: target.court,
        country: target.country,
        language: target.language,
        slug: target.slug,
        languageAlternates: null,
      }),
    );
  };

  return { openStatute, openDecision };
};

/**
 * Merges two sets of non-overlapping TextAnchors (e.g. clickable citation links
 * and highlight/comment annotation marks) into a single sorted, non-overlapping
 * array by splitting at every boundary and nesting the annotation mark inside
 * the citation link when both cover the same text span.
 */
export const mergeNonOverlappingTextAnchors = (
  citations: readonly TextAnchor[],
  annotations: readonly TextAnchor[],
): TextAnchor[] => {
  if (citations.length === 0) {
    return [...annotations];
  }
  if (annotations.length === 0) {
    return [...citations];
  }

  const points = new Set<number>();
  for (const a of citations) {
    points.add(a.start);
    points.add(a.end);
  }
  for (const a of annotations) {
    points.add(a.start);
    points.add(a.end);
  }
  const sorted = [...points].toSorted((x, y) => x - y);

  const merged: TextAnchor[] = [];
  for (let i = 0; i + 1 < sorted.length; i += 1) {
    const start = sorted[i];
    const end = sorted[i + 1];
    if (start === undefined || end === undefined || end <= start) {
      continue;
    }
    const cite = citations.find((c) => c.start <= start && c.end >= end);
    const ann = annotations.find((a) => a.start <= start && a.end >= end);
    if (!cite && !ann) {
      continue;
    }
    if (cite && !ann) {
      merged.push({
        start,
        end,
        key: `${cite.key}:${String(start)}`,
        render: (children): ReactNode =>
          cite.render(children, { isRangeStart: start === cite.start }),
      });
    } else if (!cite && ann) {
      merged.push({
        start,
        end,
        key: `${ann.key}:${String(start)}`,
        render: (children): ReactNode =>
          ann.render(children, { isRangeStart: start === ann.start }),
      });
    } else if (cite && ann) {
      merged.push({
        start,
        end,
        key: `${cite.key}+${ann.key}:${String(start)}`,
        render: (children): ReactNode =>
          cite.render(
            ann.render(children, { isRangeStart: start === ann.start }),
            { isRangeStart: start === cite.start },
          ),
      });
    }
  }
  return merged;
};

const renderInlineCitationLink = ({
  occ,
  children,
  onOpenStatute,
  onOpenDecision,
}: {
  occ: LibraryCitationOccurrenceItem;
  children: ReactNode;
  onOpenStatute: (
    target: LibraryStatuteTarget,
    anchorId?: string | null,
  ) => void;
  onOpenDecision: (target: LibraryDecisionTarget) => void;
}): ReactNode => {
  const statuteTarget = occ.statuteTarget ?? null;
  if (statuteTarget) {
    const linkTarget = createStatuteLinkTarget({
      country: statuteTarget.country,
      documentId: statuteTarget.documentId,
      eli: statuteTarget.eli,
      slug: statuteTarget.slug,
      versionValidFrom: statuteTarget.versionValidFrom,
    });
    const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
      if (!isPlainPrimaryClick(event)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      onOpenStatute(statuteTarget, occ.targetProvisionAnchor);
    };
    return (
      <Link
        {...linkTarget}
        aria-label={statuteTarget.title}
        className={LEGAL_CITATION_LINK_CLASS_NAME}
        data-library-citation={occ.id}
        onClick={handleClick}
      >
        {children}
      </Link>
    );
  }

  const decisionTarget = occ.decisionTarget ?? null;
  if (decisionTarget) {
    const routeParams = createCaseLawDecisionRouteParams({
      decisionId: decisionTarget.id,
      caseNumber: decisionTarget.caseNumber,
      court: decisionTarget.court,
      country: decisionTarget.country,
      language: decisionTarget.language,
      slug: decisionTarget.slug,
      languageAlternates: null,
    });
    const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
      if (!isPlainPrimaryClick(event)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      onOpenDecision(decisionTarget);
    };
    return (
      <Link
        aria-label={`${decisionTarget.caseNumber} (${decisionTarget.court})`}
        className={LEGAL_CITATION_LINK_CLASS_NAME}
        data-library-citation={occ.id}
        onClick={handleClick}
        params={{
          country: routeParams.country,
          court: routeParams.court,
          slug: routeParams.slug,
        }}
        to="/law/$country/cases/$court/$slug"
      >
        {children}
      </Link>
    );
  }

  return children;
};

const buildPieceCitationAnchors = ({
  occurrences,
  textLength,
  onOpenStatute,
  onOpenDecision,
}: {
  occurrences: readonly LibraryCitationOccurrenceItem[];
  textLength: number;
  onOpenStatute: (
    target: LibraryStatuteTarget,
    anchorId?: string | null,
  ) => void;
  onOpenDecision: (target: LibraryDecisionTarget) => void;
}): TextAnchor[] => {
  const sorted = [...occurrences]
    .filter(
      (occ) =>
        occ.startOffset >= 0 &&
        occ.endOffset > occ.startOffset &&
        occ.endOffset <= textLength &&
        (Boolean(occ.statuteTarget) || Boolean(occ.decisionTarget)),
    )
    .toSorted(
      (a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset,
    );

  const result: TextAnchor[] = [];
  let cursor = 0;
  for (const occ of sorted) {
    if (occ.startOffset < cursor) {
      continue;
    }
    result.push({
      start: occ.startOffset,
      end: occ.endOffset,
      key: `cite:${occ.id}:${String(occ.startOffset)}`,
      render: (children: ReactNode): ReactNode =>
        renderInlineCitationLink({
          occ,
          children,
          onOpenStatute,
          onOpenDecision,
        }),
    });
    cursor = occ.endOffset;
  }
  return result;
};

export const buildLibraryReaderTextAnchors = ({
  blocks,
  annotations,
  occurrences,
  onOpenStatute,
  onOpenDecision,
}: {
  blocks: readonly Block[];
  annotations: readonly AnnotationAnchorSource[];
  occurrences: readonly LibraryCitationOccurrenceItem[];
  onOpenStatute: (
    target: LibraryStatuteTarget,
    anchorId?: string | null,
  ) => void;
  onOpenDecision: (target: LibraryDecisionTarget) => void;
}): Record<string, TextAnchor[]> => {
  const pieceByAnchorId = new Map<string, { pieceId: string; text: string }>();
  for (const block of blocks) {
    for (const { anchorId, text } of readerAnchorPiecesOf(block)) {
      const pieceId = block.type === "table" ? anchorId : block.id;
      pieceByAnchorId.set(anchorId, { pieceId, text });
    }
  }

  const annotationsByAnchor = new Map<string, AnnotationAnchorSource[]>();
  for (const annotation of annotations) {
    const existing = annotationsByAnchor.get(annotation.blockAnchorId);
    if (existing) {
      existing.push(annotation);
    } else {
      annotationsByAnchor.set(annotation.blockAnchorId, [annotation]);
    }
  }

  const occurrencesByAnchor = new Map<
    string,
    LibraryCitationOccurrenceItem[]
  >();
  for (const occ of occurrences) {
    const existing = occurrencesByAnchor.get(occ.blockAnchorId);
    if (existing) {
      existing.push(occ);
    } else {
      occurrencesByAnchor.set(occ.blockAnchorId, [occ]);
    }
  }

  const touchedAnchors = new Set<string>([
    ...annotationsByAnchor.keys(),
    ...occurrencesByAnchor.keys(),
  ]);

  const anchorsByPieceId = new Map<string, TextAnchor[]>();
  for (const anchorId of touchedAnchors) {
    const piece = pieceByAnchorId.get(anchorId);
    if (!piece) {
      continue;
    }
    const pieceAnnotations = annotationsByAnchor.get(anchorId);
    const pieceOccurrences = occurrencesByAnchor.get(anchorId);

    const annAnchors =
      pieceAnnotations && pieceAnnotations.length > 0
        ? annotationTextAnchors(pieceAnnotations, piece.text)
        : [];
    const citeAnchors =
      pieceOccurrences && pieceOccurrences.length > 0
        ? buildPieceCitationAnchors({
            occurrences: pieceOccurrences,
            textLength: piece.text.length,
            onOpenStatute,
            onOpenDecision,
          })
        : [];

    const merged = mergeNonOverlappingTextAnchors(citeAnchors, annAnchors);
    if (merged.length > 0) {
      anchorsByPieceId.set(piece.pieceId, merged);
    }
  }

  return Object.fromEntries(anchorsByPieceId);
};

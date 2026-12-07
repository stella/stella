import type { ReactElement, ReactNode } from "react";

import type {
  ReaderAnnotationColor as AnnotationColor,
  ReaderAnnotationStyle as AnnotationStyle,
} from "@stll/api-contract/legal-reader-annotations";
import { readerAnchorPiecesOf } from "@stll/legal-ast/case-law-reader";
import type { Block } from "@stll/legal-ast/document-ast";
import { readerTextQuoteMatchesAt } from "@stll/legal-ast/reader-text-quote";
import { ButtonTextRun } from "@stll/ui/button";
import { TextMark } from "@stll/ui/text-mark";
import type {
  TextMarkOptions,
  TextMarkTone,
  TextMarkVariant,
} from "@stll/ui/text-mark";
import { cn } from "@stll/ui/utils";

import type { TextAnchor } from "./document-ast-text";

/** A reader's highlight or comment, as a span to draw over the text. */
export type AnnotationAnchorSource = {
  blockAnchorId: string;
  color: AnnotationColor | null;
  endOffset: number;
  id: string;
  kind: "highlight" | "comment";
  /** The words the mark was made on: it is drawn only where they are. */
  quote: string;
  startOffset: number;
  /** How a highlight is drawn; null for a comment. */
  style: AnnotationStyle | null;
  /** Accessible activation label for an anchored answer. */
  activationLabel?: string | undefined;
};

const STYLE_VARIANT = {
  highlight: "fill",
  underline: "underline",
  squiggly: "wavy",
  strikethrough: "strike",
} as const satisfies Record<AnnotationStyle, TextMarkVariant>;

const COLOR_TONE = {
  yellow: "option-yellow",
  green: "option-green",
  sky: "option-sky",
  violet: "option-violet",
  red: "option-red",
} as const satisfies Record<AnnotationColor, TextMarkTone>;

/**
 * A mark on the text, drawn the way PDF readers draw mark-up: a colour and a
 * style. A comment is a dotted underline in the margin colour; the words
 * stay readable under every style, including a strike, since the reader's
 * own mark must never hide the law's text.
 */
const annotationMark = ({
  color,
  kind,
  style,
}: AnnotationAnchorSource): TextMarkOptions =>
  kind === "comment"
    ? { variant: "dotted", tone: "option-sky" }
    : {
        variant: STYLE_VARIANT[style ?? "highlight"],
        tone: COLOR_TONE[color ?? "yellow"],
      };

/**
 * A reader's highlight is a lighter wash than a found word's: it stays on the
 * page through the whole read, so it marks the passage without outweighing
 * the text around it. Merged over the fill's own wash by `cn`.
 */
const READER_HIGHLIGHT_WASH = "bg-(--text-mark)/18 dark:bg-(--text-mark)/14";

/**
 * Where a mark is drawn: as the run's one control (an answer the reader can
 * open), or as a plain mark. Only one mark on a run may be the control, and
 * none inside a link: a control holds no other. A plain mark still carries
 * its id, so a press on it reaches the reader's handler, and every answer
 * keeps its own button in the reader's list of annotations.
 */
type MarkRole = "control" | "mark";

const renderAnnotation = (
  annotation: AnnotationAnchorSource,
  children: ReactNode,
  role: MarkRole,
): ReactElement => {
  const mark = annotationMark(annotation);
  const drawn = (
    <TextMark
      {...mark}
      className={cn(
        "cursor-pointer",
        mark.variant === "fill" && READER_HIGHLIGHT_WASH,
      )}
      data-annotation-id={annotation.id}
    >
      {children}
    </TextMark>
  );
  if (role === "mark" || annotation.activationLabel === undefined) {
    return drawn;
  }
  // A run of the law's text that wraps across lines: the label around it
  // forwards a press to the button it holds, which the reader's handler
  // finds by the same id.
  return (
    <ButtonTextRun
      aria-label={annotation.activationLabel}
      data-annotation-id={annotation.id}
      variant="plain"
    >
      {drawn}
    </ButtonTextRun>
  );
};

/** One text run, its normal mark, and independently activatable answers. */
export type AnnotationSegment = {
  annotation: AnnotationAnchorSource;
  overlays: AnnotationAnchorSource[];
  end: number;
  start: number;
};

/**
 * Which normal mark covering a run draws it: the innermost one, and among
 * equals the lower id. Answer activations remain independent overlays.
 * A reader who highlights a phrase inside a paragraph
 * they had already marked means the phrase, so the narrower mark is the one
 * they see and the one a click on those words activates. The id breaks the
 * remaining tie so the same marks always produce the same reading.
 */
/** Ids are keys, not words: any total order does, as long as it is the same
 * one everywhere. */
const compareIds = (left: string, right: string): number => {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
};

const drawsRun = (
  left: AnnotationAnchorSource,
  right: AnnotationAnchorSource,
): number =>
  right.startOffset - left.startOffset ||
  left.endOffset - right.endOffset ||
  compareIds(left.id, right.id);

/**
 * The marks of one piece as runs that do not overlap. The renderer walks
 * anchors with a single cursor and re-emits whatever a later anchor covers
 * behind it, so two marks over the same words would print those words twice;
 * splitting at every boundary is what keeps the text on screen exactly the
 * text the document holds. Runs that the same mark draws end to end are
 * merged again when their overlays also match, so a mark nothing overlaps
 * stays one element and every answered selection remains activatable.
 */
export const annotationSegments = (
  annotations: readonly AnnotationAnchorSource[],
): AnnotationSegment[] => {
  const spans = annotations.filter(
    (annotation) => annotation.endOffset > annotation.startOffset,
  );
  const boundaries = [
    ...new Set(
      spans.flatMap((annotation) => [
        annotation.startOffset,
        annotation.endOffset,
      ]),
    ),
  ].toSorted((left, right) => left - right);

  const segments: AnnotationSegment[] = [];
  for (let index = 0; index + 1 < boundaries.length; index += 1) {
    const start = boundaries[index];
    const end = boundaries[index + 1];
    if (start === undefined || end === undefined) {
      continue;
    }
    const covering = spans.filter(
      (annotation) =>
        annotation.startOffset <= start && annotation.endOffset >= end,
    );
    const ordered = covering.toSorted(drawsRun);
    // Answers must not replace a user's chosen highlight or comment style.
    const annotation =
      ordered.find((mark) => mark.activationLabel === undefined) ??
      ordered.at(0);
    if (annotation === undefined) {
      // A gap between two marks that do not touch.
      continue;
    }
    const overlays = ordered.filter(
      (mark) => mark !== annotation && mark.activationLabel !== undefined,
    );
    const previous = segments.at(-1);
    if (
      previous?.annotation === annotation &&
      previous.end === start &&
      previous.overlays.length === overlays.length &&
      previous.overlays.every(
        (mark, overlayIndex) => mark === overlays.at(overlayIndex),
      )
    ) {
      previous.end = end;
      continue;
    }
    segments.push({ annotation, overlays, end, start });
  }
  return segments;
};

/**
 * The marks whose words are at their offsets in a piece's text: the only
 * ones drawn there. A stored position can name other words once a re-parse
 * has moved the document's blocks, and a mark is never drawn on words it was
 * not made on, whoever placed it.
 */
export const annotationsDrawnIn = <T extends AnnotationAnchorSource>(
  annotations: readonly T[],
  text: string,
): T[] =>
  annotations.filter((annotation) =>
    readerTextQuoteMatchesAt(text, annotation),
  );

/**
 * The anchors for one piece's marks, offset into the piece's own text. The
 * text is the piece's: a mark whose quote is not at its offsets in it is not
 * drawn.
 */
export const annotationTextAnchors = (
  annotations: readonly AnnotationAnchorSource[],
  text: string,
  offset = 0,
): TextAnchor[] =>
  annotationSegments(annotationsDrawnIn(annotations, text)).map(
    ({ annotation, overlays, end, start }) => ({
      end: offset + end,
      key: `annotation:${annotation.id}:${String(start)}`,
      render: (children): ReactElement => {
        // The innermost answer is the run's control; a press on the run
        // reaches the innermost mark, as it always has.
        const control = [annotation, ...overlays].findLast(
          (mark) => mark.activationLabel !== undefined,
        );
        let marked = children;
        for (const overlay of overlays.toReversed()) {
          marked = renderAnnotation(
            overlay,
            marked,
            overlay === control ? "control" : "mark",
          );
        }
        return renderAnnotation(
          annotation,
          marked,
          annotation === control ? "control" : "mark",
        );
      },
      start: offset + start,
    }),
  );

/**
 * Every mark by the piece it is drawn in. A mark is stored against the
 * element the reader selected in, which is a block's stable anchor in a
 * parsed document and the piece's own id in a table cell, and is drawn in
 * the rendered piece that element is: the block's own id, or the cell. A
 * mark whose anchor the document does not have, or whose words are not at
 * its offsets there, is not drawn.
 */
export const buildAnnotationAnchors = (
  annotations: readonly AnnotationAnchorSource[],
  blocks: readonly Block[],
): Record<string, TextAnchor[]> => {
  const pieceByAnchorId = new Map<string, { pieceId: string; text: string }>();
  for (const block of blocks) {
    for (const { anchorId, text } of readerAnchorPiecesOf(block)) {
      // A cell's anchor is its rendered piece id; a block renders as itself.
      const pieceId = block.type === "table" ? anchorId : block.id;
      pieceByAnchorId.set(anchorId, { pieceId, text });
    }
  }
  const byAnchor = new Map<string, AnnotationAnchorSource[]>();
  for (const annotation of annotations) {
    const existing = byAnchor.get(annotation.blockAnchorId);
    if (existing === undefined) {
      byAnchor.set(annotation.blockAnchorId, [annotation]);
      continue;
    }
    existing.push(annotation);
  }

  const anchorsByPieceId = new Map<string, TextAnchor[]>();
  for (const [anchorId, pieceAnnotations] of byAnchor) {
    const piece = pieceByAnchorId.get(anchorId);
    if (piece === undefined) {
      continue;
    }
    anchorsByPieceId.set(
      piece.pieceId,
      annotationTextAnchors(pieceAnnotations, piece.text),
    );
  }
  return Object.fromEntries(anchorsByPieceId);
};

export const renderLinkAnnotations = ({
  annotations,
  children,
}: {
  annotations: readonly AnnotationAnchorSource[];
  children: ReactNode;
}): ReactNode => {
  let marked = children;
  for (let index = annotations.length - 1; index >= 0; index -= 1) {
    const annotation = annotations.at(index);
    if (annotation !== undefined) {
      // Inside a link: the link is the control.
      marked = renderAnnotation(annotation, marked, "mark");
    }
  }
  return marked;
};

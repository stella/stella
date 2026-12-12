import { createContext, useContext, useRef, useState } from "react";
import type { ReactElement, ReactNode, RefObject } from "react";

import type {
  ReaderAnnotationColor as AnnotationColor,
  ReaderAnnotationStyle as AnnotationStyle,
} from "@stll/api-contract/legal-reader-annotations";
import { readerAnchorPiecesOf } from "@stll/legal-ast/case-law-reader";
import type { Block } from "@stll/legal-ast/document-ast";
import { readerTextQuoteMatchesAt } from "@stll/legal-ast/reader-text-quote";
import { Button, ButtonTextRun } from "@stll/ui/button";
import { MessageSquareTextIcon } from "@stll/ui/icons";
import { Menu, MenuAnchor, MenuItem, MenuPopup } from "@stll/ui/menu";
import { TextMark } from "@stll/ui/text-mark";
import type {
  TextMarkOptions,
  TextMarkTone,
  TextMarkVariant,
} from "@stll/ui/text-mark";
import { TruncatedText } from "@stll/ui/truncated-text";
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
  /** What tells this answer apart from others on the same words (its
   *  question, or the start of its reply); the quote when absent. */
  activationTitle?: string | undefined;
};

/**
 * Opens an answer by its id. A reader that takes no activation provides
 * none, and its answers are drawn as plain marks: a control that can do
 * nothing is never drawn.
 */
const AnswerActivationContext = createContext<((id: string) => void) | null>(
  null,
);

/** Lets the answers drawn inside open through `activate`. */
export const AnswerActivationProvider = ({
  activate,
  children,
}: {
  activate: ((id: string) => void) | undefined;
  children: ReactNode;
}) => (
  <AnswerActivationContext.Provider value={activate ?? null}>
    {children}
  </AnswerActivationContext.Provider>
);

/**
 * Where a reader that places its answers across the whole text drew them:
 * the answers this stretch of text is the one keyboard stop for (each
 * answer's first), and the answers drawn as words of their own outside any
 * link. Without it every answer control is a stop and a link carries every
 * answer on its words.
 */
export type AnswerPlacement = {
  stops: ReadonlySet<string>;
  drawnOutsideLinks: ReadonlySet<string>;
};

const AnswerPlacementContext = createContext<AnswerPlacement | null>(null);

/** Places the answer controls drawn inside; see `AnswerPlacement`. */
export const AnswerPlacementScope = AnswerPlacementContext.Provider;

/** Whether a control for `answers` is a keyboard stop: a press target
 *  always, a Tab stop only where it is one of its answers' first. */
const isTabStop = (
  placement: AnswerPlacement | null,
  answers: readonly AnnotationAnchorSource[],
): boolean =>
  placement === null ||
  answers.some((answer) => placement.stops.has(answer.id));

/** Marks every answer control, so the reader's own press handling leaves
 *  them to their buttons. */
export const READER_ANSWER_ATTRIBUTE = "data-reader-answer";
export const READER_ANSWER_SELECTOR = `[${READER_ANSWER_ATTRIBUTE}]`;

const answerTitle = (answer: AnnotationAnchorSource): string =>
  answer.activationTitle ?? answer.quote;

export const isAnswer = (annotation: AnnotationAnchorSource): boolean =>
  annotation.activationLabel !== undefined;

/**
 * The answers on some words: one opens at once; several offer a choice, each
 * answer named apart, from a menu at those words.
 */
const useAnswerPress = (
  answers: readonly AnnotationAnchorSource[],
  anchor: RefObject<HTMLElement | null>,
) => {
  const activate = useContext(AnswerActivationContext);
  const [choosing, setChoosing] = useState(false);
  // A drag that selects the words is no press: the run's label keeps it
  // from its button (`ButtonTextRun`).
  const press = () => {
    const [only, ...others] = answers;
    if (only !== undefined && others.length === 0) {
      activate?.(only.id);
      return;
    }
    setChoosing(true);
  };
  const choice =
    answers.length > 1 ? (
      <Menu onOpenChange={setChoosing} open={choosing}>
        <MenuAnchor />
        <MenuPopup
          anchor={anchor}
          finalFocus={() =>
            anchor.current?.querySelector<HTMLElement>("button") ?? true
          }
        >
          {answers.map((answer) => (
            <MenuItem
              key={answer.id}
              onClick={() => {
                activate?.(answer.id);
              }}
            >
              <TruncatedText className="max-w-80" dir="auto" lines={2}>
                {answerTitle(answer)}
              </TruncatedText>
            </MenuItem>
          ))}
        </MenuPopup>
      </Menu>
    ) : null;
  return { activate, choice, press };
};

/**
 * Words carrying one or more answers: a run of the law's text that wraps
 * across lines and is one button, its label forwarding a press anywhere on
 * the words.
 */
const AnswerRun = ({
  answers,
  children,
}: {
  answers: readonly AnnotationAnchorSource[];
  children: ReactNode;
}): ReactNode => {
  const anchor = useRef<HTMLSpanElement>(null);
  const placement = useContext(AnswerPlacementContext);
  const { activate, choice, press } = useAnswerPress(answers, anchor);
  const [first] = answers;
  if (activate === null || first === undefined) {
    return children;
  }
  return (
    <span {...{ [READER_ANSWER_ATTRIBUTE]: "" }} ref={anchor}>
      <ButtonTextRun
        aria-haspopup={answers.length > 1 ? "menu" : undefined}
        aria-label={first.activationLabel}
        onClick={press}
        tabIndex={isTabStop(placement, answers) ? undefined : -1}
        variant="plain"
      >
        {children}
      </ButtonTextRun>
      {choice}
    </span>
  );
};

/**
 * The answers on a link's words, as their own small button after the link:
 * the link stays the control for its words, and the answers sit beside it.
 */
export const LinkAnswers = ({
  annotations,
}: {
  annotations: readonly AnnotationAnchorSource[];
}) => {
  const placement = useContext(AnswerPlacementContext);
  // An answer with words of its own outside links is opened from them.
  const answers = annotations.filter(
    (annotation) =>
      isAnswer(annotation) &&
      placement?.drawnOutsideLinks.has(annotation.id) !== true,
  );
  const anchor = useRef<HTMLSpanElement>(null);
  const { activate, choice, press } = useAnswerPress(answers, anchor);
  const [first] = answers;
  if (activate === null || first === undefined) {
    return null;
  }
  return (
    <span
      className="inline-flex align-middle"
      {...{ [READER_ANSWER_ATTRIBUTE]: "" }}
      ref={anchor}
    >
      <Button
        aria-haspopup={answers.length > 1 ? "menu" : undefined}
        aria-label={first.activationLabel}
        onClick={press}
        size="icon-2xs"
        tabIndex={isTabStop(placement, answers) ? undefined : -1}
        variant="ghost"
      >
        <MessageSquareTextIcon aria-hidden />
      </Button>
      {choice}
    </span>
  );
};

/** A link's own rendering, followed by the answers on its words. */
export const withLinkAnswers = (
  annotations: readonly AnnotationAnchorSource[],
  link: ReactElement,
): ReactElement =>
  annotations.some(isAnswer) ? (
    <>
      {link}
      <LinkAnswers annotations={annotations} />
    </>
  ) : (
    link
  );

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

/** A mark drawn on the text. It carries its id, so a press on it reaches the
 *  reader's handler; an answer's control is the run around it. */
const renderAnnotation = (
  annotation: AnnotationAnchorSource,
  children: ReactNode,
): ReactElement => {
  const mark = annotationMark(annotation);
  return (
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
  if (spans.length === 0) {
    return [];
  }
  // Fast path: when no two spans overlap, emit one segment per span in O(N log N)
  // instead of evaluating O(N^2) coverage predicates across every boundary pair.
  const sortedByStart = spans.toSorted(
    (left, right) => left.startOffset - right.startOffset,
  );
  let hasOverlap = false;
  for (let i = 1; i < sortedByStart.length; i += 1) {
    const prev = sortedByStart[i - 1];
    const curr = sortedByStart[i];
    if (
      prev !== undefined &&
      curr !== undefined &&
      curr.startOffset < prev.endOffset
    ) {
      hasOverlap = true;
      break;
    }
  }
  if (!hasOverlap) {
    return sortedByStart.map((annotation) => ({
      annotation,
      overlays: [],
      start: annotation.startOffset,
      end: annotation.endOffset,
    }));
  }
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
/** A run of marks, with the answers it carries. */
export type AnnotationTextAnchor = TextAnchor & {
  answerIds: readonly string[];
};

export const annotationTextAnchors = (
  annotations: readonly AnnotationAnchorSource[],
  text: string,
  offset = 0,
): AnnotationTextAnchor[] =>
  annotationSegments(annotationsDrawnIn(annotations, text)).map(
    ({ annotation, overlays, end, start }) => ({
      answerIds: [annotation, ...overlays].filter(isAnswer).map(({ id }) => id),
      end: offset + end,
      key: `annotation:${annotation.id}:${String(start)}`,
      render: (children): ReactElement => {
        let marked = children;
        for (const overlay of overlays.toReversed()) {
          marked = renderAnnotation(overlay, marked);
        }
        marked = renderAnnotation(annotation, marked);
        // Every answer on the run, under one control: none holds another.
        const answers = [annotation, ...overlays].filter(isAnswer);
        return answers.length === 0 ? (
          marked
        ) : (
          <AnswerRun answers={answers}>{marked}</AnswerRun>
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
      // Inside a link the link is the control; withLinkAnswers puts the
      // answers on its words beside it.
      marked = renderAnnotation(annotation, marked);
    }
  }
  return marked;
};

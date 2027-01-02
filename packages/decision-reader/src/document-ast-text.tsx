import { createContext, Fragment, useContext, useState } from "react";
import type { Key, ReactNode } from "react";

import { panic, Result } from "better-result";

import type {
  CaptionLineKind,
  DecisionCaption,
} from "@stll/legal-ast/decision-caption";
import { displayElisions } from "@stll/legal-ast/display-elision";
import type { DisplayElision } from "@stll/legal-ast/display-elision";
import {
  blockSpacingReading,
  plainTextOf,
  tableCellPieceId,
} from "@stll/legal-ast/document-ast";
import type {
  Block,
  HeadingLevel,
  Inline,
  ParagraphBlock,
  ParagraphListDepth,
  ParagraphNote,
  ParagraphRole,
} from "@stll/legal-ast/document-ast";
import { getParagraphNumberPieceId } from "@stll/legal-ast/document-search-pieces";
import { IMAGE_PLACEHOLDER, readableTextGapKind } from "@stll/legal-ast/inline";
import type {
  InlineTextGap,
  TextGap,
  TextGapKind,
} from "@stll/legal-ast/inline";
import type { StatuteAnchorScheme } from "@stll/legal-ast/statute-anchor-scheme";
import {
  statuteListMarkerEnd,
  withStatuteListDepth,
} from "@stll/legal-ast/statute-list";
import { gapFields, officialTextLacks } from "@stll/legal-ast/text-gap";
import type { GapElsewhere } from "@stll/legal-ast/text-gap";
import { Button } from "@stll/ui/button";
import { CheckIcon } from "@stll/ui/icons";
import { LEGAL_TEXT_CLASS_NAME } from "@stll/ui/prose";
import {
  ReviewDiffDeletion,
  ReviewDiffInsertion,
} from "@stll/ui/review-diff-text";
import { SEARCH_HIT_MARK, TextMark } from "@stll/ui/text-mark";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@stll/ui/tooltip";
import { cn } from "@stll/ui/utils";

import { useDisplayElisionPolicy } from "./display-elision-policy";
import { groupAcross } from "./lead-sentence.logic";
import type { KeptTextRange } from "./lead-sentence.logic";
import {
  drawKeptText,
  drawSlices,
  keepGroup,
  NOTHING_KEPT,
  useKeptText,
} from "./lead-text";
import type { KeptText, SynchronousNode, TextSlice } from "./lead-text";
import { useReaderMessages, useReaderPresentation } from "./reader-adapters";
import type { ReaderMessageKey } from "./reader-adapters";
import { flashReaderBlock } from "./reader-landing";
import type { ReaderMark, ReaderMarkRange } from "./reader-search";
import { readerHref, useSourceLinkPolicy } from "./source-link-policy";
import type { SourceLinkPolicy } from "./source-link-policy";
import { isAmount } from "./table-amount.logic";
import { tableFullRowSpans } from "./table-full-row-spans.logic";
import { TableScroller, tableScrollerLabel } from "./table-scroller";
import "./reader.css";

/**
 * Renderers for a `DocumentAst`, shared by every reader over the legal
 * corpus. Nothing here knows which corpus a document came from: the
 * case-law viewer and the statutes reader compose the same blocks,
 * headings, inline runs and search highlighting.
 */

export const rangesForPiece = <Range extends ReaderMarkRange>(
  rangesByPieceId: Record<string, Range[]>,
  pieceId: string,
): Range[] => {
  const ranges = rangesByPieceId[pieceId];
  return ranges ?? [];
};

/**
 * A span of a piece's plain text that a reader wraps in its own element: a
 * link to a cited decision, for instance. Offsets index `plainText`, the
 * same axis as search ranges; anchors within one piece must not overlap.
 */
export type TextAnchor = {
  end: number;
  key: string;
  render: (
    children: ReactNode,
    segment: { isRangeStart: boolean },
  ) => ReactNode;
  start: number;
};

/** A split range keeps one structural owner: the segment at its start. */
export const textAnchorSegmentOwnsRange = (
  anchor: Pick<TextAnchor, "start">,
  segmentStart: number,
): boolean => segmentStart === anchor.start;

export const anchorsForPiece = (
  anchorsByPieceId: Record<string, TextAnchor[]> | undefined,
  pieceId: string,
): TextAnchor[] =>
  anchorsByPieceId === undefined ? [] : (anchorsByPieceId[pieceId] ?? []);

/**
 * Whether blocks are the document itself (they carry its DOM ids and its
 * in-document navigation), an excerpt set inside another page, which must
 * not repeat those ids and has no targets for a fragment link to reach, or
 * wording quoted inside another document's reader (a cited provision's
 * card), which carries no block anchors at all: that reader's position,
 * selection and margin logic walk `[data-anchor]` and would read a quoted
 * block as one of its own.
 */
export type AnchorPresentation = "document" | "embedded" | "quoted";

/** Which anchor attributes a block carries under each presentation. */
const ANCHOR_ATTRIBUTES = {
  document: { dataAnchor: true, domId: true },
  embedded: { dataAnchor: true, domId: false },
  quoted: { dataAnchor: false, domId: false },
} as const satisfies Record<
  AnchorPresentation,
  { dataAnchor: boolean; domId: boolean }
>;

/** Superscript text whose corresponding note is unambiguous in this document. */
type NoteTargets = ReadonlyMap<string, string | null> | null;
export const ReaderNoteTargets = createContext<NoteTargets>(null);

type DocumentTarget = {
  /** The note this block is part of; null for a block of the text. */
  note: string | null;
  /** The fragments this block links to, as written. */
  calls: ReadonlySet<string>;
};
type DocumentTargets = ReadonlyMap<string, DocumentTarget>;
export const ReaderDocumentTargets = createContext<DocumentTargets | null>(
  null,
);

type TargetBlock = {
  anchorId: string;
  note?: ParagraphNote | undefined;
  inlines?: readonly Inline[] | undefined;
  rows?: readonly (readonly { inlines: readonly Inline[] }[])[] | undefined;
};

/** The note a superscript that is one bare mark calls, where it is known. */
const markedNote = (inline: Inline, marks: NoteTargets): string | null => {
  const mark = inline.type === "superscript" ? inline.children.at(0) : null;
  return mark?.type === "text" &&
    inline.type === "superscript" &&
    inline.children.length === 1
    ? (marks?.get(mark.text) ?? null)
    : null;
};

const addCalls = (
  inlines: readonly Inline[],
  marks: NoteTargets,
  into: Set<string>,
) => {
  for (const inline of inlines) {
    const href = inline.type === "link" ? inline.href.trim() : "";
    const call = href.startsWith("#")
      ? href.slice(1)
      : markedNote(inline, marks);
    if (call !== null) {
      into.add(call);
    }
    if ("children" in inline) {
      addCalls(inline.children, marks, into);
    }
  }
};

type ListedNotes = {
  /** The notes a source lists beside the text, their blocks marked so or not. */
  notes: readonly { blocks: readonly TargetBlock[] }[];
  /** The superscript marks that call them. */
  marks: NoteTargets;
};
const NO_LISTED_NOTES: ListedNotes = { notes: [], marks: null };

/** What each in-document link of a text can reach. */
export const documentTargets = (
  blocks: readonly TargetBlock[],
  { notes, marks }: ListedNotes = NO_LISTED_NOTES,
): DocumentTargets => {
  const listed = new Map(
    notes.flatMap((note, index) =>
      note.blocks.map((block) => [block, `listed ${String(index)}`] as const),
    ),
  );
  return new Map(
    [...blocks, ...listed.keys()].map((block) => {
      const calls = new Set<string>();
      for (const inlines of [
        block.inlines ?? [],
        ...(block.rows ?? []).flatMap((row) => row.map((cell) => cell.inlines)),
      ]) {
        addCalls(inlines, marks, calls);
      }
      // A note without an id of its own is complete in its block, and that
      // block's anchor may be spelled as another note's id.
      const own = block.note?.noteId;
      const note = own === undefined ? `#${block.anchorId}` : `id ${own}`;
      const marked = block.note === undefined ? null : note;
      return [block.anchorId, { note: listed.get(block) ?? marked, calls }];
    }),
  );
};

/** Publishers percent-encode a note id in the link and not on the note. */
const fragmentTargetId = (
  fragment: string,
  targets: DocumentTargets,
): string => {
  if (targets.has(fragment)) {
    return fragment;
  }
  const decoded = Result.try(() => decodeURIComponent(fragment)).unwrapOr(
    fragment,
  );
  return targets.has(decoded) ? decoded : fragment;
};

/**
 * Whether a link in a note is its way back: the block it leads to calls this
 * note. Any other link in a note is part of the note's words.
 */
const leadsBackToCall = (
  blockAnchorId: string,
  target: DocumentTarget,
  targets: DocumentTargets,
): boolean => {
  const note = targets.get(blockAnchorId)?.note ?? null;
  return (
    note !== null &&
    [...target.calls].some(
      (call) => targets.get(fragmentTargetId(call, targets))?.note === note,
    )
  );
};

type HighlightContext = {
  documentTargets: DocumentTargets | null;
  blockAnchorId: string | undefined;
  noteTargets: NoteTargets;
  activeMatchIndex: number;
  anchorPresentation: AnchorPresentation;
  anchors: TextAnchor[];
  elisions: readonly DisplayElision[];
  /** Everything rendered here is one link's words, so it opens no other. */
  insideLink: boolean;
  kept: KeptText;
  pieceId: string;
  ranges: ReaderMarkRange[];
  /**
   * Which of the source document's own hyperlinks reach the page; see
   * `source-link-policy.tsx`. Carried on the context rather than read per
   * node, so every `href` this file writes is decided by one call.
   */
  sourceLinks: SourceLinkPolicy;
};

const linkContext = (context: HighlightContext): HighlightContext => ({
  ...context,
  anchors: [],
  insideLink: true,
  noteTargets: null,
});

type OffsetRef = { value: number };

/**
 * The raw inline flattening, re-exported under the name this reader has
 * always used for it.
 *
 * Search pieces and citation anchors must come from this, NOT from
 * `block.plainText`: ingestion derives `plainText` with
 * `projectPlainText`, which trims and collapses letter-spaced runs for
 * search, so its offsets would not line up with the ones the highlight
 * renderer walks.
 */
export const inlinesToPlainText = plainTextOf;

type DiffMarkType = Exclude<ReaderMark["type"], "search">;

/** What a screen reader hears before a changed run: sighted readers see the
 * strike or the wash, and neither is spoken. */
const DIFF_MARK_LABEL_KEYS = {
  deleted: "statutes.diffRemoved",
  inserted: "statutes.diffInserted",
} as const satisfies Record<DiffMarkType, ReaderMessageKey>;

const DiffMarkLabel = ({ type }: { type: DiffMarkType }) => {
  const messages = useReaderMessages();

  // Chrome, not wording: a copied passage must not carry the label. The
  // space keeps it from running into the first changed word when read.
  return (
    <span className="sr-only select-none" data-reader-chrome="">
      {messages[DIFF_MARK_LABEL_KEYS[type]]}{" "}
    </span>
  );
};

type RenderMarkOptions = {
  activeMatchIndex: number;
  /** This slice opens the range rather than continuing it. */
  isRangeStart: boolean;
  key: string;
  range: ReaderMarkRange;
  text: SynchronousNode;
};

/**
 * One marked slice. Search matches wear the query mark; a comparison's
 * changes wear the product's one track-changes language, so a statute diff
 * reads the same as every other diff.
 */
const renderMark = ({
  activeMatchIndex,
  isRangeStart,
  key,
  range,
  text,
}: RenderMarkOptions): React.JSX.Element => {
  switch (range.type) {
    case "search":
      return (
        <TextMark
          key={key}
          {...SEARCH_HIT_MARK}
          data-reader-match-index={range.matchIndex}
          // The one match the find is standing on wears the active mark, so
          // stepping through the matches is visible.
          state={range.matchIndex === activeMatchIndex ? "active" : "rest"}
        >
          {text}
        </TextMark>
      );
    case "inserted":
      return (
        <ReviewDiffInsertion key={key}>
          {isRangeStart && <DiffMarkLabel type={range.type} />}
          {text}
        </ReviewDiffInsertion>
      );
    case "deleted":
      return (
        <ReviewDiffDeletion key={key}>
          {isRangeStart && <DiffMarkLabel type={range.type} />}
          {text}
        </ReviewDiffDeletion>
      );
    default:
      range satisfies never;
      return panic("Unhandled reader mark");
  }
};

/**
 * A slice of a piece's text with its elided characters kept in the document
 * but not drawn. They stay text nodes, not reader chrome, so a selection's
 * offsets and the quote it takes index the stored text exactly as before,
 * and a copy, which takes rendered text, leaves them out.
 */
const renderElided = ({
  elisions,
  kept,
  segmentStart,
  text,
}: {
  elisions: readonly DisplayElision[];
  kept: KeptText;
  segmentStart: number;
  text: string;
}): SynchronousNode => {
  const segmentEnd = segmentStart + text.length;
  const relevant = elisions.filter(
    (elision) => elision.end > segmentStart && elision.start < segmentEnd,
  );
  if (relevant.length === 0) {
    return drawKeptText(text, segmentStart, kept);
  }
  const wordsOf = ({ end, start }: KeptTextRange) =>
    text.slice(start - segmentStart, end - segmentStart);
  const slices: TextSlice[] = [];
  const pushText = (start: number, end: number) => {
    slices.push({
      cuttable: true,
      draw: (range, held) => (
        <Fragment key={`text-${String(range.start)}`}>
          {drawKeptText(wordsOf(range), range.start, held)}
        </Fragment>
      ),
      end,
      start,
    });
  };
  let cursor = segmentStart;
  for (const elision of relevant) {
    const start = Math.max(elision.start, segmentStart);
    const end = Math.min(elision.end, segmentEnd);
    if (start > cursor) {
      pushText(cursor, start);
    }
    slices.push({
      cuttable: false,
      draw: (range) => (
        <span
          className="hidden"
          data-reader-elided={elision.kind}
          key={`elided-${String(range.start)}`}
        >
          {wordsOf(range)}
        </span>
      ),
      end,
      start,
    });
    cursor = end;
  }
  if (cursor < segmentEnd) {
    pushText(cursor, segmentEnd);
  }
  return drawSlices(slices, kept);
};

const renderHighlightedSlice = ({
  activeMatchIndex,
  elisions,
  kept,
  pieceId,
  ranges,
  segmentStart,
  text,
}: {
  activeMatchIndex: number;
  elisions: readonly DisplayElision[];
  kept: KeptText;
  pieceId: string;
  ranges: ReaderMarkRange[];
  segmentStart: number;
  text: string;
}): SynchronousNode => {
  const segmentEnd = segmentStart + text.length;
  const relevantRanges = ranges.filter(
    (range) => range.end > segmentStart && range.start < segmentEnd,
  );
  const elided = ({ end, start }: KeptTextRange, held: KeptText) =>
    renderElided({
      elisions,
      kept: held,
      segmentStart: start,
      text: text.slice(start - segmentStart, end - segmentStart),
    });

  if (relevantRanges.length === 0) {
    return elided({ end: segmentEnd, start: segmentStart }, kept);
  }

  const slices: TextSlice[] = [];
  let cursor = segmentStart;

  for (const range of relevantRanges) {
    const start = Math.max(range.start, segmentStart);
    const end = Math.min(range.end, segmentEnd);

    if (start > cursor) {
      slices.push({ cuttable: true, draw: elided, end: start, start: cursor });
    }

    slices.push({
      cuttable: false,
      draw: (slice, held) =>
        renderMark({
          activeMatchIndex,
          // A range cut by an inline boundary is drawn as several marks; the
          // label is read once, before the first of them.
          isRangeStart: range.start >= segmentStart,
          key: `${pieceId}-${range.type}-${slice.start - segmentStart}`,
          range,
          text: elided(slice, held),
        }),
      end,
      start,
    });
    cursor = end;
  }

  if (cursor < segmentEnd) {
    slices.push({
      cuttable: true,
      draw: elided,
      end: segmentEnd,
      start: cursor,
    });
  }

  return drawSlices(slices, kept);
};

/**
 * One text node's worth of plain text: split at anchor boundaries, each
 * slice highlighted on its own, anchored slices wrapped by their anchor.
 * A search match crossing an anchor boundary is drawn as two marks that
 * share a match index, so the find bar still lands on it.
 */
const renderTextSegment = ({
  activeMatchIndex,
  anchors,
  anonymized,
  elisions,
  kept,
  pieceId,
  ranges,
  segmentStart,
  text,
}: {
  activeMatchIndex: number;
  anchors: TextAnchor[];
  anonymized?: boolean | undefined;
  elisions: readonly DisplayElision[];
  kept: KeptText;
  pieceId: string;
  ranges: ReaderMarkRange[];
  segmentStart: number;
  text: string;
}): SynchronousNode => {
  const segmentEnd = segmentStart + text.length;
  const relevantAnchors = anchors.filter(
    (anchor) => anchor.end > segmentStart && anchor.start < segmentEnd,
  );

  const highlight = ({ end, start }: KeptTextRange, held: KeptText) =>
    renderHighlightedSlice({
      activeMatchIndex,
      elisions,
      kept: held,
      pieceId,
      ranges,
      segmentStart: start,
      text: text.slice(start - segmentStart, end - segmentStart),
    });

  let content: SynchronousNode;
  if (relevantAnchors.length === 0) {
    content = highlight({ end: segmentEnd, start: segmentStart }, kept);
  } else {
    const slices: TextSlice[] = [];
    const pushPlain = (start: number, end: number) => {
      slices.push({
        cuttable: true,
        draw: (range, held) => (
          <Fragment key={`plain-${String(range.start)}`}>
            {highlight(range, held)}
          </Fragment>
        ),
        end,
        start,
      });
    };
    let cursor = segmentStart;
    for (const anchor of relevantAnchors) {
      const start = Math.max(anchor.start, segmentStart);
      const end = Math.min(anchor.end, segmentEnd);
      if (start > cursor) {
        pushPlain(cursor, start);
      }
      slices.push({
        cuttable: false,
        draw: (range, held) => (
          <Fragment key={`${anchor.key}-${String(range.start)}`}>
            {anchor.render(highlight(range, held), {
              isRangeStart: textAnchorSegmentOwnsRange(anchor, range.start),
            })}
          </Fragment>
        ),
        end,
        start,
      });
      cursor = end;
    }
    if (cursor < segmentEnd) {
      pushPlain(cursor, segmentEnd);
    }
    content = drawSlices(slices, kept);
  }

  if (anonymized) {
    // No inline padding: a selection paints only behind glyphs, so padding
    // would stay tinted inside a selected passage and break it at every
    // placeholder. The brackets give the token its room.
    return (
      <span className="bg-muted text-muted-foreground rounded-sm">
        [{content}]
      </span>
    );
  }

  return content;
};

const ImagePlaceholder = () => {
  const label = useReaderMessages()["caseLaw.reader.imagePlaceholder"];
  // Selection anchors count the single source character in every locale.
  return (
    <span role="img" aria-label={label}>
      <span className="sr-only" aria-hidden>
        {IMAGE_PLACEHOLDER.text}
      </span>
      <span data-reader-chrome="" className="select-none">
        {label}
      </span>
    </span>
  );
};

const TEXT_GAP_MESSAGE_KEYS = {
  picture: "statutes.textGap.picture",
  table: "statutes.textGap.table",
  formula: "statutes.textGap.formula",
  characters: "statutes.textGap.characters",
  "unclear-boundary": "statutes.textGap.unclearBoundary",
  "separate-file": "statutes.textGap.separateFile",
  "left-out": "statutes.textGap.leftOut",
  "amends-other-act": "statutes.textGap.amendsOtherAct",
  "printed-elsewhere": "statutes.textGap.printedElsewhere",
  "note-only": "statutes.textGap.noteOnly",
  "nothing-printed": "statutes.textGap.nothingPrinted",
  "title-page-only": "statutes.textGap.titlePageOnly",
  "missing-in-source": "statutes.textGap.missingInSource",
  "missing-in-source-part": "statutes.textGap.missingInSourcePart",
  "most-of-act": "statutes.textGap.mostOfAct",
  other: "statutes.textGap.other",
} as const satisfies Record<TextGapKind, ReaderMessageKey>;

/** What is known about missing words, and the way to the official wording. */
export const TextGapSentence = ({
  gap,
  insideLink = false,
}: {
  gap: TextGap;
  insideLink?: boolean;
}) => {
  const messages = useReaderMessages();
  const sourceLinks = useSourceLinkPolicy();
  const file = readerHref(gap.file, sourceLinks);
  // Where the official text lacks the words too, it has nothing more to read.
  const official = officialTextLacks(gap) ? null : sourceLinks.officialUrl;
  const href = file ?? official;
  return (
    <>
      {messages[TEXT_GAP_MESSAGE_KEYS[readableTextGapKind(gap.kind)]]}
      {gap.page !== undefined && ` ${messages.textGapPage(gap.page)}`}
      {href !== null && !insideLink && (
        <>
          {" "}
          <a
            className="decoration-border underline underline-offset-2 hover:decoration-current"
            href={href}
            rel="noopener noreferrer"
            target="_blank"
          >
            {
              messages[
                file === undefined
                  ? "statutes.textGap.openOfficialText"
                  : "statutes.textGap.openFile"
              ]
            }
          </a>
        </>
      )}
    </>
  );
};

/**
 * Where words of the source are missing: a sentence that says so in the
 * text's own line, and the way to the official wording.
 *
 * The sentence is not the act's, so quotations and selection offsets skip it.
 * It stays selectable: a passage copied across the gap carries it instead of
 * joining the words on either side. The act's own sign holds the place, for
 * the offsets alone.
 */
const TextGapNote = ({
  gap,
  insideLink,
}: {
  gap: InlineTextGap;
  insideLink: boolean;
}) => (
  <span data-reader-gap="">
    <span className="sr-only select-none" aria-hidden>
      {plainTextOf([gap])}
    </span>
    <span className="text-muted-foreground" data-reader-chrome="">
      {" ["}
      <TextGapSentence gap={gap} insideLink={insideLink} />
      {"] "}
    </span>
  </span>
);

/**
 * What is missing in the act or the part around a text shown alone. It stands
 * before that text, so nobody reads the text as whole first. Marks that say
 * the same are one line. The contract leaves the marks out where there are none.
 */
export const GapsAroundLines = ({
  gaps,
}: {
  gaps: readonly GapElsewhere[] | undefined;
}) =>
  gaps !== undefined &&
  [...new Map(gaps.map((gap) => [JSON.stringify(gapFields(gap)), gap]))].map(
    ([said, gap]) => (
      <p
        className="reader-chrome text-muted-foreground text-xs text-pretty"
        data-reader-chrome=""
        data-slot="gap-around"
        key={said}
      >
        <TextGapSentence gap={gap} />
      </p>
    ),
  );

const renderInline = ({
  context,
  key,
  node,
  offset,
}: {
  context: HighlightContext;
  key: Key;
  node: Inline;
  offset: OffsetRef;
}): SynchronousNode => {
  if (node.type === "text") {
    const segmentStart = offset.value;
    offset.value += node.text.length;
    if (node.kind === IMAGE_PLACEHOLDER.kind) {
      return <ImagePlaceholder key={key} />;
    }

    return (
      <Fragment key={key}>
        {renderTextSegment({
          activeMatchIndex: context.activeMatchIndex,
          anchors: context.anchors,
          anonymized: node.anonymized,
          elisions: context.elisions,
          kept: context.kept,
          pieceId: context.pieceId,
          ranges: context.ranges,
          segmentStart,
          text: node.text,
        })}
      </Fragment>
    );
  }

  if (node.type === "line-break") {
    // SAFETY: `plainText` is produced by `inlinesToPlainText`, which encodes each
    // `line-break` node as a single "\n". The renderer must advance by the same
    // one-character offset so search highlight ranges stay aligned with `plainText`.
    offset.value += 1;
    return <br key={key} />;
  }

  if (node.type === "gap") {
    offset.value += plainTextOf([node]).length;
    return <TextGapNote gap={node} insideLink={context.insideLink} key={key} />;
  }

  if (node.type === "bold") {
    return (
      <strong className="font-[650]" key={key}>
        {renderInlineChildren({ children: node.children, context, offset })}
      </strong>
    );
  }

  if (node.type === "italic") {
    return (
      <em className="italic" key={key}>
        {renderInlineChildren({ children: node.children, context, offset })}
      </em>
    );
  }

  if (node.type === "underline") {
    return (
      <u className="underline-offset-2" key={key}>
        {renderInlineChildren({ children: node.children, context, offset })}
      </u>
    );
  }

  if (node.type === "superscript") {
    const target = markedNote(node, context.noteTargets);
    if (target !== null) {
      return renderInline({
        context,
        key,
        node: { type: "link", href: `#${target}`, children: node.children },
        offset,
      });
    }
    return (
      <sup key={key} data-script-role={node.role}>
        {renderInlineChildren({ children: node.children, context, offset })}
      </sup>
    );
  }

  if (node.type === "subscript") {
    return (
      <sub key={key}>
        {renderInlineChildren({ children: node.children, context, offset })}
      </sub>
    );
  }

  // A reference to another authority. `data-cite` carries the citation as
  // the publisher printed it, so the citator reads it off the element
  // rather than re-parsing the words around it; the words themselves are
  // the children and stay on the text axis untouched.
  if (node.type === "citation") {
    const citationHref = readerHref(node.href, context.sourceLinks);
    if (citationHref === undefined) {
      // Children keep the full context, anchors included: a reference whose
      // source link the policy withholds is exactly the one our own statute
      // or decision link should take over.
      return (
        <span data-cite={node.cite} key={key}>
          {renderInlineChildren({ children: node.children, context, offset })}
        </span>
      );
    }
    return (
      <a
        className="decoration-border underline underline-offset-2 hover:decoration-current"
        data-cite={node.cite}
        href={readerHref(node.href, context.sourceLinks)}
        key={key}
        rel="noopener noreferrer"
        target="_blank"
      >
        {renderInlineChildren({
          children: node.children,
          // A link inside a link sends the click to whichever the browser
          // picks; the source's own link wins.
          context: linkContext(context),
          offset,
        })}
      </a>
    );
  }

  // A page boundary: zero characters on the text axis (no offset advance),
  // shown as a hanging margin marker plus a hair-thin tick at the exact
  // break point. Neither is selectable, so copies stay clean.
  if (node.type === "page-anchor") {
    const pageHref = readerHref(node.href, context.sourceLinks);
    return (
      <Fragment key={key}>
        {pageHref === undefined ? (
          <span className="reader-page-marker" data-reader-chrome="">
            {node.label}
          </span>
        ) : (
          <a
            className="reader-page-marker"
            data-reader-chrome=""
            href={readerHref(node.href, context.sourceLinks)}
            rel="noopener noreferrer"
            target="_blank"
          >
            {node.label}
          </a>
        )}
        <span aria-hidden className="reader-page-tick" data-reader-chrome="" />
      </Fragment>
    );
  }

  const safeHref = readerHref(node.href, context.sourceLinks);
  if (!safeHref) {
    return (
      <Fragment key={key}>
        {renderInlineChildren({ children: node.children, context, offset })}
      </Fragment>
    );
  }

  // Inside a source link the source wins: an anchor nested in an anchor is
  // invalid HTML and sends the click to whichever element the browser picks.
  const children = renderInlineChildren({
    children: node.children,
    context: linkContext(context),
    offset,
  });

  const linkClass =
    "decoration-border underline underline-offset-2 hover:decoration-current";
  if (safeHref.startsWith("#")) {
    const targets =
      context.documentTargets ??
      panic("A fragment link requires ReaderDocumentTargets");
    const targetId = fragmentTargetId(safeHref.slice(1), targets);
    const target = targets.get(targetId);
    const isNoteMark =
      target !== undefined &&
      (target.note !== null ||
        (context.blockAnchorId !== undefined &&
          leadsBackToCall(context.blockAnchorId, target, targets)));
    if (!isNoteMark) {
      if (
        target === undefined ||
        !ANCHOR_ATTRIBUTES[context.anchorPresentation].domId
      ) {
        return <Fragment key={key}>{children}</Fragment>;
      }
      return (
        <a
          className={linkClass}
          href={readerHref(node.href, context.sourceLinks)}
          key={key}
          onClick={(event) => {
            event.preventDefault();
            const block = fragmentTarget(event.currentTarget, targetId);
            if (block) {
              jumpToBlock(block, targetId);
            }
          }}
        >
          {children}
        </a>
      );
    }
    // An excerpt carries none of the ids a fragment points at, and the page
    // around it may carry the same id for something else: the reference
    // keeps its words and its superscript, and loses the jump.
    if (!ANCHOR_ATTRIBUTES[context.anchorPresentation].domId) {
      return (
        <span className="reader-note-ref" key={key}>
          {children}
        </span>
      );
    }
    return (
      <NoteRefLink
        key={key}
        targetId={targetId}
        label={plainTextOf(node.children)}
      >
        {children}
      </NoteRefLink>
    );
  }

  return (
    <a
      className={linkClass}
      href={readerHref(node.href, context.sourceLinks)}
      key={key}
      rel="noopener noreferrer"
      target="_blank"
    >
      {children}
    </a>
  );
};

const NOTE_PREVIEW_MAX_CHARS = 600;

const fragmentRoot = (origin: HTMLElement) =>
  origin.closest("article") ?? origin.ownerDocument;

const fragmentTarget = (origin: HTMLElement, targetId: string) =>
  fragmentRoot(origin).querySelector<HTMLElement>(
    `[id="${CSS.escape(targetId)}"]`,
  );

const jumpToBlock = (el: HTMLElement, targetId: string) => {
  el.scrollIntoView({ behavior: "instant", block: "center" });
  if (el.dataset["anchor"] === targetId) {
    el.tabIndex = -1;
    el.focus({ preventScroll: true });
  }
  flashReaderBlock(el);
};

const noteReference = (origin: HTMLElement, targetId: string) => {
  const root = fragmentRoot(origin);
  const selector = `a.reader-note-ref[href="#${CSS.escape(targetId)}"]`;
  return (
    root.querySelector<HTMLElement>(`${selector}[data-reader-note-origin]`) ??
    root.querySelector<HTMLElement>(selector)
  );
};

/** The note's own words, read from its rendered block: chrome stripped,
 * whitespace collapsed, capped for the popup. */
const notePreviewOf = (
  origin: HTMLElement,
  targetId: string,
): string | null => {
  const el = fragmentTarget(origin, targetId);
  if (!el) {
    return null;
  }
  const group = el.closest("[data-reader-note]");
  const clone = (group ?? el).cloneNode(true);
  if (!(clone instanceof Element)) {
    return null;
  }
  for (const chrome of clone.querySelectorAll("[data-reader-chrome]")) {
    chrome.remove();
  }
  const body = group
    ? Array.from(clone.children, (part) => part.textContent).join(" ")
    : clone.textContent;
  const text = body.replaceAll(/\s+/gu, " ").trim();
  if (text === "") {
    return null;
  }
  return text.length > NOTE_PREVIEW_MAX_CHARS
    ? `${text.slice(0, NOTE_PREVIEW_MAX_CHARS)}…`
    : text;
};

/**
 * In-document note reference. The preview is read from the live DOM on
 * hover rather than threaded through props: the note's block renders from
 * the same AST, so the DOM is the cheapest correct source.
 */
const NoteRefLink = ({
  children,
  label,
  targetId,
}: {
  children: ReactNode;
  label: string;
  /** The block this reference jumps to, without the `#`. */
  targetId: string;
}) => {
  const [preview, setPreview] = useState<string | null>(null);
  return (
    <ReaderTooltip
      content={
        preview && (
          <span className="block max-w-xs text-start leading-snug text-wrap wrap-anywhere">
            {preview}
          </span>
        )
      }
      render={
        // The visible text is injected as the Tooltip trigger's children by
        // the composition below; the aria-label satisfies the accessible
        // name statically.
        <a
          aria-label={label}
          className="reader-note-ref"
          href={`#${targetId}`}
          onClick={(event) => {
            // Scripted jump instead of native hash navigation: centers the
            // note, and the flash re-fires on every click — `:target` only
            // animates when the hash actually changes.
            event.preventDefault();
            const origin = event.currentTarget;
            const el = fragmentTarget(origin, targetId);
            if (!el) {
              return;
            }
            const prior = noteReference(origin, targetId);
            if (prior) {
              delete prior.dataset["readerNoteOrigin"];
            }
            origin.dataset["readerNoteOrigin"] = "";
            jumpToBlock(el, targetId);
          }}
          onFocus={(event) =>
            setPreview(notePreviewOf(event.currentTarget, targetId))
          }
          onMouseEnter={(event) =>
            setPreview(notePreviewOf(event.currentTarget, targetId))
          }
        />
      }
    >
      {children}
    </ReaderTooltip>
  );
};

type InlinePiece = KeptTextRange & { key: string; node: Inline };

/**
 * Formatted text as two nodes that read and look like the one. A link, a
 * citation, a note mark or an anonymized name is one thing to a reader, so it
 * stays whole.
 */
const cutInline = (node: Inline, at: number): [Inline, Inline] | null => {
  if (node.type === "text") {
    return node.kind === undefined && node.anonymized === undefined
      ? [
          { type: "text", text: node.text.slice(0, at) },
          { type: "text", text: node.text.slice(at) },
        ]
      : null;
  }
  if (
    node.type !== "bold" &&
    node.type !== "italic" &&
    node.type !== "underline"
  ) {
    return null;
  }
  const before: Inline[] = [];
  const after: Inline[] = [];
  let start = 0;
  for (const child of node.children) {
    const end = start + plainTextOf([child]).length;
    if (end <= at) {
      before.push(child);
    } else if (start >= at) {
      after.push(child);
    } else {
      const halves = cutInline(child, at - start);
      if (halves === null) {
        return null;
      }
      before.push(halves[0]);
      after.push(halves[1]);
    }
    start = end;
  }
  return [
    { type: node.type, children: before },
    { type: node.type, children: after },
  ];
};

const cutInlinePiece = (
  { end, key, node, start }: InlinePiece,
  at: number,
): [InlinePiece, InlinePiece] | null => {
  const halves = cutInline(node, at - start);
  return halves === null
    ? null
    : [
        { end: at, key, node: halves[0], start },
        { end, key: `${key}-${String(at)}`, node: halves[1], start: at },
      ];
};

const renderInlineChildren = ({
  children,
  context,
  offset,
}: {
  children: Inline[];
  context: HighlightContext;
  offset: OffsetRef;
}): SynchronousNode[] => {
  const { kept } = context;
  if (kept.ranges.length > 0) {
    let start = offset.value;
    const pieces = children.map((node, index): InlinePiece => {
      const end = start + plainTextOf([node]).length;
      const piece = { end, key: String(index), node, start };
      start = end;
      return piece;
    });
    return groupAcross({
      cut: cutInlinePiece,
      pieces,
      ranges: kept.ranges,
    }).map((group) =>
      keepGroup(
        group,
        ({ key, node }, held) =>
          renderInline({
            context: { ...context, kept: held },
            key,
            node,
            offset,
          }),
        kept,
      ),
    );
  }

  const renderedChildren: SynchronousNode[] = [];

  for (const [index, child] of children.entries()) {
    renderedChildren.push(
      renderInline({ context, key: index, node: child, offset }),
    );
  }

  return renderedChildren;
};

const NO_ANCHORS: TextAnchor[] = [];
const BARE_HTTP_URL_RE = /https?:\/\/[^\s<>"']+/giu;
const BARE_URL_TRAILING_PUNCTUATION = "),.;:!?";

const trimBareUrlPunctuation = (value: string): string => {
  let end = value.length;
  while (end > 0) {
    const character = value.at(end - 1);
    if (
      character === undefined ||
      !BARE_URL_TRAILING_PUNCTUATION.includes(character)
    ) {
      break;
    }
    end -= 1;
  }
  return value.slice(0, end);
};

/**
 * A bare URL printed in the text, auto-linked. Subject to the same policy as
 * a link the AST carries: this manufactures a hyperlink the source document
 * never marked up, so a vendor address typed into a court's prose would
 * otherwise reach the page as a link with every `link` node already blocked.
 */
const bareUrlAnchors = (
  text: string,
  reserved: readonly TextAnchor[],
  initialOffset: number,
  sourceLinks: SourceLinkPolicy,
): TextAnchor[] => {
  const anchors: TextAnchor[] = [];
  for (const match of text.matchAll(BARE_HTTP_URL_RE)) {
    const start = initialOffset + match.index;
    const url = trimBareUrlPunctuation(match[0]);
    const end = start + url.length;
    const safeHref = readerHref(url, sourceLinks);
    if (
      safeHref === undefined ||
      reserved.some((anchor) => anchor.end > start && anchor.start < end)
    ) {
      continue;
    }
    anchors.push({
      end,
      key: `bare-url-${String(start)}`,
      render: (children) => (
        <a
          className="text-primary decoration-primary/60 hover:decoration-primary underline underline-offset-2"
          href={readerHref(url, sourceLinks)}
          rel="noopener noreferrer"
          target="_blank"
        >
          {children}
        </a>
      ),
      start,
    });
  }
  return anchors;
};

/** The text's display elisions, stated on its piece's offset axis. */
const shiftedElisions = (text: string, pieceOffset: number): DisplayElision[] =>
  displayElisions(text, "published").map((elision) => ({
    kind: elision.kind,
    start: elision.start + pieceOffset,
    end: elision.end + pieceOffset,
  }));

export const InlineContent = ({
  activeMatchIndex,
  anchorPresentation = "document",
  anchors = NO_ANCHORS,
  initialOffset = 0,
  blockAnchorId,
  storedBlock,
  inlines,
  pieceId,
  ranges,
}: {
  activeMatchIndex: number;
  anchorPresentation?: AnchorPresentation | undefined;
  anchors?: TextAnchor[] | undefined;
  /** Offset of this inline slice within the complete search piece. */
  initialOffset?: number | undefined;
  /** The block these inlines are part of. */
  blockAnchorId?: string | undefined;
  /**
   * The saved block or cell these inlines belong to, which decides how its
   * spaced letters read. Stated also where none is saved, so that no caller
   * leaves it out by mistake.
   */
  storedBlock: Parameters<typeof blockSpacingReading>[0] | undefined;
  inlines: Inline[];
  pieceId: string;
  ranges: ReaderMarkRange[];
}) => {
  const sourceLinks = useSourceLinkPolicy();
  const elisionPolicy = useDisplayElisionPolicy();
  const offset: OffsetRef = { value: initialOffset };
  const text = inlinesToPlainText(inlines);
  const automaticLinks = bareUrlAnchors(
    text,
    anchors,
    initialOffset,
    sourceLinks,
  );
  let elisions: DisplayElision[] = [];
  if (elisionPolicy !== "literal") {
    elisions =
      storedBlock === undefined
        ? shiftedElisions(text, initialOffset)
        : displayElisions(
            plainTextOf(storedBlock.inlines),
            blockSpacingReading(storedBlock).reading,
          );
  }
  const context: HighlightContext = {
    documentTargets: useContext(ReaderDocumentTargets),
    blockAnchorId,
    noteTargets: useContext(ReaderNoteTargets),
    anchorPresentation,
    anchors: [...anchors, ...automaticLinks].toSorted(
      (left, right) => left.start - right.start,
    ),
    elisions,
    insideLink: false,
    pieceId,
    kept: useKeptText(text, initialOffset),
    ranges,
    activeMatchIndex,
    sourceLinks,
  };

  return <>{renderInlineChildren({ children: inlines, context, offset })}</>;
};

const HighlightedText = ({
  activeMatchIndex,
  className,
  "data-reader-chrome": readerChrome,
  pieceId,
  ranges,
  segmentStart = 0,
  text,
}: {
  activeMatchIndex: number;
  className?: string | undefined;
  "data-reader-chrome"?: "" | undefined;
  pieceId: string;
  ranges: ReaderMarkRange[];
  /** Offset of this slice within the complete search piece. */
  segmentStart?: number | undefined;
  text: string;
}) => (
  <span className={className} data-reader-chrome={readerChrome}>
    {renderHighlightedSlice({
      activeMatchIndex,
      elisions: shiftedElisions(text, segmentStart),
      kept: NOTHING_KEPT,
      pieceId,
      ranges,
      segmentStart,
      text,
    })}
  </span>
);

/**
 * Which corpus a reader is rendering.
 *
 * The blocks are the same; the typography is not. A decision's headings are
 * the court's own section breaks, while a statute's are a nested chain of
 * containers the reader navigates by, and the publisher sets them centred
 * and heavier for exactly that reason.
 */
export type ReaderVariant = "case-law" | "statute" | "library-book";

/**
 * The corpus a block renders in and, for a statute, the scheme its
 * publisher's anchors state list nesting in. A statute surface names it,
 * because the same anchor shape means different things to two publishers.
 */
type BlockRendererCorpus =
  | { statuteAnchors?: never; variant: "case-law" | "library-book" }
  | { statuteAnchors: StatuteAnchorScheme; variant: "statute" };

/**
 * Class per variant and heading depth. Total over both, so neither a new
 * reader nor a depth the AST can carry reaches the page with no styling.
 */
export const HEADING_CLASS = {
  "case-law": {
    1: "mt-4 mb-5 text-center text-lg leading-tight font-bold tracking-widest first:mt-0",
    2: "mt-[var(--reader-section-gap-top)] mb-[var(--reader-section-gap-bottom)] text-center text-[calc(0.95rem*var(--reader-text-scale))] leading-snug font-bold tracking-wider",
    3: "mt-[var(--reader-section-gap-top)] mb-[var(--reader-section-gap-bottom)] text-center text-sm leading-snug font-semibold",
    4: "mt-[var(--reader-section-gap-top)] mb-[var(--reader-section-gap-bottom)] text-center text-sm leading-snug font-medium",
    5: "mt-[var(--reader-section-gap-top)] mb-[var(--reader-section-gap-bottom)] text-sm leading-snug font-semibold",
    6: "mt-[var(--reader-section-gap-top)] mb-[var(--reader-section-gap-bottom)] text-sm leading-snug font-medium",
  },
  // Levels 1 to 4 are the containers (Část, Hlava, Díl, Oddíl): centred and
  // bold, stepping down only slightly, because a `Díl` is not a smaller
  // thing than a `HLAVA`, it is a nearer one. They carry the hierarchy.
  //
  // Levels 5 and 6 are the section itself — the title of a group of
  // sections, and the section designation that opens the provision. Both
  // stay at reading weight: the designation is a marker the eye finds, not
  // another rung of the hierarchy, so bolding it flattens the four levels
  // above it. Level 6 keeps its own approach gap even though it is the
  // deepest: it is a provision boundary rather than a container.
  //
  // The rhythm — a large gap into a new container, a small one between a
  // container and the container it opens — is in `reader.css`, where a
  // sibling selector can see the chain.
  statute: {
    1: "mt-[var(--reader-heading-gap-1)] mb-[var(--reader-heading-gap-bottom)] text-center text-[calc(1.35rem*var(--reader-text-scale))] leading-tight font-bold tracking-widest first:mt-0",
    2: "mt-[var(--reader-heading-gap-2)] mb-[var(--reader-heading-gap-bottom)] text-center text-[calc(1.25rem*var(--reader-text-scale))] leading-snug font-bold tracking-wide",
    3: "mt-[var(--reader-heading-gap-3)] mb-[var(--reader-heading-gap-bottom)] text-center text-[calc(1.15rem*var(--reader-text-scale))] leading-snug font-bold",
    4: "mt-[var(--reader-heading-gap-4)] mb-[var(--reader-heading-gap-bottom)] text-center text-[calc(1.15rem*var(--reader-text-scale))] leading-snug font-bold",
    5: "mt-[var(--reader-heading-gap-5)] mb-[var(--reader-heading-gap-bottom)] text-center text-[calc(1.05rem*var(--reader-text-scale))] leading-snug font-semibold",
    6: "mt-[var(--reader-heading-gap-6)] mb-[var(--reader-heading-gap-bottom)] text-center text-[calc(1rem*var(--reader-text-scale))] leading-snug font-semibold",
  },
  "library-book": {
    1: "mt-6 mb-4 text-start text-[calc(1.35rem*var(--reader-text-scale))] leading-tight font-bold tracking-tight first:mt-0",
    2: "mt-5 mb-3 text-start text-[calc(1.18rem*var(--reader-text-scale))] leading-snug font-semibold tracking-tight",
    3: "mt-4 mb-2.5 text-start text-[calc(1.06rem*var(--reader-text-scale))] leading-snug font-semibold",
    4: "mt-3.5 mb-2 text-start text-[calc(1rem*var(--reader-text-scale))] leading-snug font-semibold",
    5: "mt-3 mb-1.5 text-start text-sm leading-snug font-semibold",
    6: "mt-2.5 mb-1.5 text-start text-sm leading-snug font-medium",
  },
} as const satisfies Record<ReaderVariant, Record<HeadingLevel, string>>;

const PARAGRAPH_LIST_INDENT_CLASS = {
  1: "ms-4 @[32rem]/reader-canvas:ms-8",
  2: "ms-8 @[32rem]/reader-canvas:ms-16",
  3: "ms-12 @[32rem]/reader-canvas:ms-24",
  4: "ms-16 @[32rem]/reader-canvas:ms-32",
} as const satisfies Record<ParagraphListDepth, string>;

/**
 * Where the glyph sits. A left-aligned block hangs it in the margin at the
 * edge its text starts from; a heading sets it in the row with its own words,
 * because a centred designation starts nowhere near that margin.
 */
type PermalinkPlacement = "hanging" | "inline";

const PERMALINK_PLACEMENT_CLASS = {
  hanging: "absolute end-full top-0 me-1",
  inline: "ms-1",
} as const satisfies Record<PermalinkPlacement, string>;

/** Running document text alignment (see `reader.css`). */
export const READER_PROSE_CLASS = "reader-prose";

/**
 * Reader chrome on a block (its permalink, a provision's actions) stays out
 * of the text until the reader points at or focuses the block. A device that
 * cannot hover shows it always, since there would be no way to reveal it.
 */
export const READER_BLOCK_CHROME_REVEAL_CLASS =
  "opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100";

/**
 * A block's own address, as a link the reader can take with them.
 *
 * A plain click copies the link and writes the hash with `replaceState`: the
 * address bar and `:target` follow the block the reader pointed at, without
 * the browser scrolling it out from under them. The `href` stays a real one,
 * so a modified click, "copy link address" and middle-click still navigate.
 */
const BlockPermalink = ({
  anchorId,
  placement = "hanging",
}: {
  anchorId: string;
  placement?: PermalinkPlacement;
}) => {
  const messages = useReaderMessages();

  const { renderPermalinkCopy } = useReaderPresentation();
  if (renderPermalinkCopy === undefined) {
    return null;
  }

  return renderPermalinkCopy({
    anchorId,
    render: ({ copied, copy }) => (
      <a
        aria-label={messages[copied ? "common.copied" : "common.copyLink"]}
        className={cn(
          "text-muted-foreground hover:text-foreground focus-visible:ring-ring rounded-sm px-1 leading-[inherit] no-underline focus-visible:ring-2 focus-visible:outline-none print:hidden",
          READER_BLOCK_CHROME_REVEAL_CLASS,
          PERMALINK_PLACEMENT_CLASS[placement],
        )}
        data-reader-chrome=""
        href={`#${anchorId}`}
        onClick={(event) => {
          if (
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey
          ) {
            return;
          }
          event.preventDefault();
          copy();
        }}
      >
        {/* The mark turns into a check where the reader clicked; no toast. */}
        {copied ? (
          <CheckIcon aria-hidden="true" className="inline size-[0.8em]" />
        ) : (
          "¶"
        )}
      </a>
    ),
  });
};

const ParagraphNumberCopy = ({
  anchorId,
  children,
  isAddressable,
}: {
  anchorId: string;
  children: ReactNode;
  isAddressable: boolean;
}): ReactNode => {
  const messages = useReaderMessages();
  const { renderPermalinkCopy } = useReaderPresentation();
  if (!isAddressable || renderPermalinkCopy === undefined) {
    return children;
  }

  return renderPermalinkCopy({
    anchorId,
    render: ({ copied, copy }) => (
      <a
        aria-label={messages[copied ? "common.copied" : "common.copyLink"]}
        className="reader-paragraph-number-link focus-visible:ring-ring rounded-xs no-underline focus-visible:ring-2 focus-visible:outline-none"
        href={`#${anchorId}`}
        onClick={(event) => {
          if (
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey
          ) {
            return;
          }
          event.preventDefault();
          copy();
        }}
      >
        {copied ? (
          <CheckIcon
            aria-hidden="true"
            className="text-muted-foreground inline size-[0.8em]"
          />
        ) : (
          children
        )}
      </a>
    ),
  });
};

const REGEXP_SPECIALS_RE = /[.*+?^${}()|[\]\\]/gu;

/**
 * Return to the reference the reader followed, or the first if the reader
 * arrived at the note from elsewhere.
 */
const jumpToNoteReference = (origin: HTMLElement, anchorId: string) => {
  const ref = noteReference(origin, anchorId);
  if (!ref) {
    return;
  }
  ref.scrollIntoView({ behavior: "instant", block: "center" });
  ref.focus({ preventScroll: true });
  const blockEl = ref.closest<HTMLElement>("[data-anchor]");
  if (!blockEl) {
    return;
  }
  flashReaderBlock(blockEl);
};

/**
 * The return arrow at the end of a footnote: jumps back to the sentence
 * that cites it, mirroring the clickable footnote number. `headAnchorId`
 * is the footnote's first part, the anchor the in-text reference names;
 * the caller that groups a footnote's parts supplies it.
 */
const NoteBackJump = ({ headAnchorId }: { headAnchorId: string }) => {
  const messages = useReaderMessages();
  return (
    // The span carries the reader's note type (size, colour, spacing and
    // the hover underline); the plain button inherits it.
    <span className="reader-note-back" data-reader-chrome="">
      <Button
        aria-label={messages["common.back"]}
        onClick={(event) =>
          jumpToNoteReference(event.currentTarget, headAnchorId)
        }
        tooltip={messages["common.back"]}
        variant="plain"
      >
        {"\u21B5"}
      </Button>
    </span>
  );
};

/** Only supply a label if the source did not print it in the body. */
const footnoteTextCarriesLabel = (
  label: string,
  plainText: string,
): boolean => {
  // Nothing to draw: a mark the source did not print adds no information,
  // and an empty button is an invisible click target.
  if (label === "") {
    return true;
  }
  const escaped = label.replace(REGEXP_SPECIALS_RE, (match) => `\\${match}`);
  // The label must end at a boundary: closing punctuation, or anything that
  // is not a letter or digit. Without it, label "1" would swallow a note
  // that merely begins with "1954".
  return new RegExp(
    `^\\s*[\\[(]?${escaped}(?:[\\]).:]|(?![\\p{L}\\p{N}]))`,
    "u",
  ).test(plainText);
};

/** One line of a heading, with where it starts in the heading's plain text. */
type HeadingSlice = {
  initialOffset: number;
  inlines: Inline[];
};

/**
 * A heading cut around the line that states the provision designation: what
 * the publisher printed above it, the designation itself, and what follows.
 * Each slice carries its offset, so a search range stated over the whole
 * heading still highlights the right characters.
 */
type ProvisionHeadingSlices = {
  above: HeadingSlice;
  below: HeadingSlice;
  designation: HeadingSlice;
};

const headingSlice = (
  inlines: readonly Inline[],
  start: number,
  end: number,
): HeadingSlice => ({
  initialOffset: inlinesToPlainText(inlines.slice(0, start)).length,
  inlines: inlines.slice(start, end),
});

const provisionHeadingSlices = (
  inlines: readonly Inline[],
  designationLine: number,
): ProvisionHeadingSlices => {
  const breaks = inlines.flatMap((inline, index) =>
    inline.type === "line-break" ? [index] : [],
  );
  // The break that closes the preceding line, and the one that closes this
  // one; a designation on the first or last line has none on that side.
  const opening =
    designationLine === 0 ? -1 : (breaks[designationLine - 1] ?? -1);
  const closing = breaks[designationLine] ?? inlines.length;

  return {
    above: headingSlice(inlines, 0, Math.max(opening, 0)),
    below: headingSlice(inlines, closing + 1, inlines.length),
    designation: headingSlice(inlines, opening + 1, closing),
  };
};

export const BlockRenderer = ({
  activeMatchIndex,
  anchorPresentation = "document",
  anchorsByPieceId,
  block,
  headingPresentation,
  landing = false,
  noteBackJumpTo,
  noteHead = true,
  rangesByPieceId,
  statuteAnchors,
  variant,
}: {
  activeMatchIndex: number;
  anchorPresentation?: AnchorPresentation | undefined;
  anchorsByPieceId?: Record<string, TextAnchor[]> | undefined;
  block: Block;
  /**
   * A provision's designation is a row of its own — the designation at
   * reading size with an optional action beside it — and the title the
   * publisher printed with it keeps its place above or below that row.
   * `designationLine` states which of the heading's lines the designation
   * is, because publishers state it in either order. Other headings keep
   * source layout.
   */
  headingPresentation?:
    | {
        accessory?: ReactNode | undefined;
        designationLine: number;
        type: "provision";
      }
    | undefined;
  /**
   * This is the block the reader was sent to. Unlike an arrival flash the
   * marker stays, so the passage is still findable after scrolling away and
   * back; the caller drops it when the reader jumps somewhere else.
   */
  landing?: boolean | undefined;
  /**
   * Render the return arrow: this is the last paragraph of a footnote, and
   * the value is the anchor of its first paragraph, where the jump lands.
   */
  noteBackJumpTo?: string | undefined;
  /**
   * Render the note's label: this is the first paragraph of a footnote.
   * A reader that does not group a footnote's parts leaves this alone,
   * and every footnote paragraph is treated as its own first part.
   */
  noteHead?: boolean | undefined;
  rangesByPieceId: Record<string, ReaderMarkRange[]>;
} & BlockRendererCorpus) => {
  const attributes = ANCHOR_ATTRIBUTES[anchorPresentation];
  const documentAnchorProps = {
    "data-anchor": attributes.dataAnchor ? block.anchorId : undefined,
    "data-reader-landing": landing ? "" : undefined,
    id: attributes.domId ? block.anchorId : undefined,
  };
  const isAddressable = attributes.domId;
  const permalink = isAddressable ? (
    <BlockPermalink anchorId={block.anchorId} />
  ) : null;
  const headingPermalink = isAddressable ? (
    <BlockPermalink anchorId={block.anchorId} placement="inline" />
  ) : null;

  if (block.type === "heading") {
    const Tag = `h${block.level}` as const;
    const provision =
      headingPresentation?.type === "provision"
        ? {
            accessory: headingPresentation.accessory,
            ...provisionHeadingSlices(
              block.inlines,
              headingPresentation.designationLine,
            ),
          }
        : null;
    const sharedInlineProps = {
      storedBlock: block,
      activeMatchIndex,
      anchorPresentation,
      anchors: anchorsForPiece(anchorsByPieceId, block.id),
      pieceId: block.id,
      ranges: rangesForPiece(rangesByPieceId, block.id),
    };

    return (
      <Tag
        className={cn(
          "group relative scroll-mt-[var(--reader-anchor-offset)]",
          HEADING_CLASS[variant][block.level],
          provision !== null &&
            "text-[calc(1rem*var(--reader-text-scale))] leading-snug font-semibold tracking-normal",
        )}
        {...documentAnchorProps}
      >
        {provision === null ? (
          <>
            <InlineContent {...sharedInlineProps} inlines={block.inlines} />
            {/* Zero-width, so the glyph hangs after the last word without
                pulling a centred line off the column's axis. */}
            {headingPermalink !== null && (
              <span className="inline-block w-0 whitespace-nowrap">
                {headingPermalink}
              </span>
            )}
          </>
        ) : (
          <>
            {provision.above.inlines.length > 0 && (
              <span className="mb-3 block">
                <InlineContent
                  {...sharedInlineProps}
                  initialOffset={provision.above.initialOffset}
                  inlines={provision.above.inlines}
                />
              </span>
            )}
            {/* Two equal side tracks keep the designation on the column's
                axis however wide the accessory is. The actions always sit in
                the trailing track, never in a row of their own: they appear
                on hover, and a row kept for them would hold a gap between the
                designation and its title. The accessory sizes itself to the
                track (`@container/provision`). */}
            <span className="@container/provision block">
              <span className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-3">
                <span aria-hidden="true" />
                <span className="text-foreground text-[calc(1.35rem*var(--reader-text-scale))] leading-none font-medium">
                  <InlineContent
                    {...sharedInlineProps}
                    initialOffset={provision.designation.initialOffset}
                    inlines={provision.designation.inlines}
                  />
                </span>
                <span className="flex min-w-0 items-center justify-self-start text-base">
                  {provision.accessory}
                  {/* Zero-width, as on a plain heading: the glyph is invisible
                      until hover, and stacked under the designation it would
                      otherwise pull the centred actions off the axis. */}
                  {headingPermalink !== null && (
                    <span className="inline-block w-0 whitespace-nowrap">
                      {headingPermalink}
                    </span>
                  )}
                </span>
              </span>
            </span>
            {provision.below.inlines.length > 0 && (
              <span className="mt-3 block">
                <InlineContent
                  {...sharedInlineProps}
                  initialOffset={provision.below.initialOffset}
                  inlines={provision.below.inlines}
                />
              </span>
            )}
          </>
        )}
      </Tag>
    );
  }

  if (block.type === "paragraph") {
    return renderParagraphBlock({
      activeMatchIndex,
      anchorPresentation,
      anchorsByPieceId,
      // A statute's list nesting lives in its anchors, so it is read here,
      // where every statute surface draws its paragraphs.
      block:
        variant === "statute"
          ? withStatuteListDepth(block, statuteAnchors)
          : block,
      documentAnchorProps,
      isAddressable,
      noteBackJumpTo,
      noteHead,
      permalink,
      rangesByPieceId,
      statuteAnchors: variant === "statute" ? statuteAnchors : null,
    });
  }

  // A figure the publisher printed with the document. `alt` is whatever the
  // source labelled it with, and an empty string when it labelled it with
  // nothing — which is the correct markup for decoration a screen reader
  // should skip, not a gap to fill with invented words.
  if (block.type === "image") {
    return (
      <figure
        className="group relative my-4 scroll-mt-[var(--reader-anchor-offset)]"
        {...documentAnchorProps}
      >
        {permalink}
        <img
          alt={block.alt ?? ""}
          className="mx-auto h-auto max-w-full"
          decoding="async"
          height={block.height}
          loading="lazy"
          src={block.src}
          width={block.width}
        />
      </figure>
    );
  }

  return renderTableBlock({
    activeMatchIndex,
    anchorPresentation,
    anchorsByPieceId,
    block,
    documentAnchorProps,
    isAddressable,
    noteBackJumpTo,
    noteHead,
    permalink,
    rangesByPieceId,
  });
};

type RenderTextBlockOptions = {
  activeMatchIndex: number;
  anchorPresentation: AnchorPresentation;
  anchorsByPieceId: Record<string, TextAnchor[]> | undefined;
  documentAnchorProps: {
    "data-anchor": string | undefined;
    "data-reader-landing": string | undefined;
    id: string | undefined;
  };
  isAddressable: boolean;
  noteBackJumpTo: string | undefined;
  noteHead: boolean;
  permalink: ReactNode;
  rangesByPieceId: Record<string, ReaderMarkRange[]>;
};

type RenderParagraphOptions = RenderTextBlockOptions & {
  block: ParagraphBlock;
  /** The statute's list scheme; null for a decision, whose items never hang. */
  statuteAnchors: StatuteAnchorScheme | null;
};

/** The case number a decision prints at its head, set to the end edge. */
const CASE_NUMBER_CLASS =
  "reader-chrome text-muted-foreground mb-2 text-end text-[calc(0.95rem*var(--reader-text-scale))]";

/**
 * The formula a court decides under and the state above it (`JMÉNEM
 * REPUBLIKY`, `ČESKÁ REPUBLIKA`): centred with the title, a step below it
 * and at reading size. It is the court's words, not a heading, so the
 * outline never lists it. One class for the paragraph role and for the same
 * line read out of a stored caption.
 */
const OPENING_FORMULA_CLASS =
  "mb-5 text-center text-[calc(1rem*var(--reader-text-scale))] leading-snug font-semibold tracking-wider";

/**
 * Whether a paragraph of each role is running text, set as prose. Total over
 * the roles, so a new role cannot reach the page without deciding it; a role
 * that is not prose states its own alignment in `paragraphClassValues`.
 */
const PARAGRAPH_ROLE_IS_PROSE = {
  "case-number": false,
  "opening-formula": false,
  intro: true,
  history: true,
  argumentation: true,
  holding: true,
  dissent: true,
  closing: false,
  signature: false,
  quote: true,
  parties: false,
  "front-matter": false,
  apparatus: true,
  "publisher-note": true,
  syllabus: true,
  headnotes: true,
  summary: true,
  counsel: true,
  panel: true,
  unknown: true,
} as const satisfies Record<ParagraphRole, boolean>;

/**
 * A statute list item's printed designator split off the words it opens, so
 * the designator hangs in a gutter and the item's wrapped lines align with
 * its words (`reader-list-hang` in reader.css). The split is drawn, not
 * stored: the designator keeps its characters and its offsets in the piece,
 * so search ranges and annotation offsets index the text as before.
 *
 * Only a designator wholly inside the leading plain text nodes, with no
 * anchor (a citation link) reaching into it, is split; any other item keeps
 * its indent with the designator running in its text.
 */
type HangingListMarker = { end: number; marker: string; rest: Inline[] };

type HangingListMarkerOptions = {
  anchors: readonly TextAnchor[];
  block: ParagraphBlock;
  statuteAnchors: StatuteAnchorScheme | null;
};

const hangingListMarker = ({
  anchors,
  block,
  statuteAnchors,
}: HangingListMarkerOptions): HangingListMarker | null => {
  const end =
    statuteAnchors === null
      ? null
      : statuteListMarkerEnd(block, statuteAnchors);
  if (end === null || anchors.some((anchor) => anchor.start < end)) {
    return null;
  }
  // A publisher may store the designator, its space and the words as
  // separate text runs (Slov-Lex: `a)`, ` `, `spáchal …`); the designator is
  // split off them as long as only plain text precedes its end.
  let marker = "";
  for (const [index, inline] of block.inlines.entries()) {
    if (inline.type !== "text" || inline.anonymized === true) {
      return null;
    }
    const needed = end - marker.length;
    if (inline.text.length >= needed) {
      const rest = inline.text.slice(needed);
      const others = block.inlines.slice(index + 1);
      return {
        end,
        marker: marker + inline.text.slice(0, needed),
        rest: rest === "" ? others : [{ text: rest, type: "text" }, ...others],
      };
    }
    marker += inline.text;
  }
  return null;
};

/** A paragraph's classes, for `cn`: shared by a block and a wrapped run. */
const paragraphClassValues = (block: ParagraphBlock) => {
  // Short standalone roman numerals (I, II, III …) that the
  // parser emitted as paragraphs are section dividers; centre
  // them like level-3 headings instead of bleeding into the
  // body copy.
  const isRomanNumeralDivider = /^[IVX]+\.?$/u.test(block.plainText.trim());
  const isProse =
    !isRomanNumeralDivider &&
    (block.role === undefined || PARAGRAPH_ROLE_IS_PROSE[block.role]);
  return [
    LEGAL_TEXT_CLASS_NAME,
    "group relative mb-[var(--reader-paragraph-gap)] scroll-mt-[var(--reader-anchor-offset)] last:mb-0",
    isProse && READER_PROSE_CLASS,
    block.role === "holding" && "font-[520]",
    // Indented, slightly condensed; never italicized or reflowed —
    // a reproduced passage must not be visually altered.
    block.role === "quote" &&
      "border-border my-4 border-s-2 ps-5 text-[0.95em]",
    // Reporter front matter keeps its published, centered shape.
    block.role === "parties" &&
      "my-4 text-center text-[1.05em] leading-relaxed tracking-wide",
    block.role === "front-matter" &&
      "text-muted-foreground my-1 text-center text-[0.95em]",
    block.note?.type === "footnote" &&
      "text-muted-foreground mb-2 text-[0.86em] leading-relaxed",
    isRomanNumeralDivider &&
      "mt-[var(--reader-section-gap-top)] mb-[var(--reader-section-gap-bottom)] text-center text-sm font-semibold",
    block.role === "case-number" && CASE_NUMBER_CLASS,
    block.role === "opening-formula" && OPENING_FORMULA_CLASS,
    block.role === "closing" && "mt-8 text-center",
    block.role === "signature" &&
      "reader-signature text-muted-foreground mt-1 text-end",
    block.listDepth !== undefined &&
      PARAGRAPH_LIST_INDENT_CLASS[block.listDepth],
    // Courts that number their paragraphs are cited by that
    // number, so it hangs in a scaled gutter at wide widths and
    // folds inline below 32rem (`reader-numbered-paragraph` in reader.css).
    block.number !== undefined && "reader-numbered-paragraph",
  ];
};

const renderParagraphBlock = ({
  activeMatchIndex,
  anchorPresentation,
  anchorsByPieceId,
  block,
  documentAnchorProps,
  isAddressable,
  noteBackJumpTo,
  noteHead,
  permalink,
  rangesByPieceId,
  statuteAnchors,
}: RenderParagraphOptions) => {
  const noteLabel = block.note?.type === "footnote" ? block.note.label : null;
  const showNoteLabel =
    noteHead &&
    noteLabel !== null &&
    !footnoteTextCarriesLabel(noteLabel, block.plainText);
  const anchors = anchorsForPiece(anchorsByPieceId, block.id);
  const ranges = rangesForPiece(rangesByPieceId, block.id);
  const listMarker = hangingListMarker({ anchors, block, statuteAnchors });
  return (
    <p
      className={cn(
        paragraphClassValues(block),
        listMarker !== null && "reader-list-hang",
      )}
      {...documentAnchorProps}
      data-note={block.note?.type}
    >
      {permalink}
      {showNoteLabel && !isAddressable && (
        // The reference the label jumps back to is not in an excerpt.
        <span className="reader-note-label" data-reader-chrome="">
          {noteLabel}
        </span>
      )}
      {showNoteLabel && isAddressable && (
        <span className="reader-note-label" data-reader-chrome="">
          <Button
            onClick={(event) =>
              jumpToNoteReference(event.currentTarget, block.anchorId)
            }
            variant="plain"
          >
            {noteLabel}
          </Button>
        </span>
      )}
      {block.number !== undefined && (
        // The hanging box keeps the paragraph's own face, size and line
        // height, so its first line box, and with it its baseline, is the
        // paragraph's first line's at every size and zoom; only the number
        // inside it is set smaller in the chrome face, standing on that
        // baseline. `data-paragraph-number` names the box for tests and
        // recordings, so they never depend on how it is styled.
        <span
          className="reader-paragraph-number select-none"
          data-paragraph-number=""
          data-reader-chrome=""
        >
          <ParagraphNumberCopy
            anchorId={block.anchorId}
            isAddressable={isAddressable}
          >
            <HighlightedText
              activeMatchIndex={activeMatchIndex}
              className="reader-chrome text-muted-foreground text-[0.8em] tabular-nums"
              pieceId={getParagraphNumberPieceId(block.id)}
              ranges={rangesForPiece(
                rangesByPieceId,
                getParagraphNumberPieceId(block.id),
              )}
              text={String(block.number)}
            />
          </ParagraphNumberCopy>
        </span>
      )}
      {listMarker !== null && (
        <HighlightedText
          activeMatchIndex={activeMatchIndex}
          className="reader-list-marker"
          pieceId={block.id}
          ranges={ranges}
          text={listMarker.marker}
        />
      )}
      <InlineContent
        activeMatchIndex={activeMatchIndex}
        anchorPresentation={anchorPresentation}
        anchors={anchors}
        initialOffset={listMarker?.end ?? 0}
        blockAnchorId={block.anchorId}
        storedBlock={block}
        inlines={listMarker?.rest ?? block.inlines}
        pieceId={block.id}
        ranges={ranges}
      />
      {noteBackJumpTo !== undefined && block.note?.type === "footnote" && (
        <NoteBackJump headAnchorId={noteBackJumpTo} />
      )}
    </p>
  );
};

/**
 * Line blocks of a hard-wrapped source drawn as the one paragraph they were
 * printed as. Each block stays its own anchored element with its own text, so
 * search ranges, annotation offsets and deep links address it exactly as
 * before; the separators sit between them, outside every anchor. The run
 * takes the first block's paragraph style: the blocks of a run share a role.
 */
export const WrappedParagraphRun = ({
  activeMatchIndex,
  anchorsByPieceId,
  blocks,
  landingAnchorId,
  rangesByPieceId,
  separators,
}: {
  activeMatchIndex: number;
  anchorsByPieceId?: Record<string, TextAnchor[]> | undefined;
  blocks: readonly [ParagraphBlock, ...ParagraphBlock[]];
  landingAnchorId: string | undefined;
  rangesByPieceId: Record<string, ReaderMarkRange[]>;
  separators: readonly string[];
}) => {
  const [head] = blocks;
  const landing = blocks.some((block) => block.anchorId === landingAnchorId);
  return (
    <p
      className={cn(paragraphClassValues(head))}
      data-reader-landing={landing ? "" : undefined}
    >
      <BlockPermalink anchorId={head.anchorId} />
      {blocks.map((block, index) => (
        <Fragment key={block.id}>
          {index === 0 ? null : separators[index - 1]}
          <span
            className="scroll-mt-[var(--reader-anchor-offset)]"
            data-anchor={block.anchorId}
            id={block.anchorId}
          >
            <InlineContent
              activeMatchIndex={activeMatchIndex}
              anchors={anchorsForPiece(anchorsByPieceId, block.id)}
              blockAnchorId={block.anchorId}
              storedBlock={block}
              inlines={block.inlines}
              pieceId={block.id}
              ranges={rangesForPiece(rangesByPieceId, block.id)}
            />
          </span>
        </Fragment>
      ))}
    </p>
  );
};

/**
 * How a caption line is drawn: as the reader draws the same line where a
 * parser stored it as a block of its own. The kind of decision is the
 * decision title; the court is a centred heading; the state and the formula
 * are the opening formula; the docket is the case-number line.
 */
const CAPTION_LINE_PRESENTATION = {
  court: { className: HEADING_CLASS["case-law"][3], tag: "p" },
  "case-number": { className: CASE_NUMBER_CLASS, tag: "p" },
  state: { className: OPENING_FORMULA_CLASS, tag: "p" },
  "decision-type": { className: HEADING_CLASS["case-law"][1], tag: "h1" },
  formula: { className: OPENING_FORMULA_CLASS, tag: "p" },
} as const satisfies Record<
  CaptionLineKind,
  { className: string; tag: "h1" | "p" }
>;

/**
 * A decision's caption drawn line by line, from blocks that store it run
 * together. Each block stays one anchored element holding all of its text:
 * every line is drawn from its range of the block's plain text, and the
 * whitespace between lines stays between them, so search ranges, annotation
 * offsets and deep links index the block exactly as stored.
 */
export const DecisionCaptionHeader = ({
  activeMatchIndex,
  anchorsByPieceId,
  caption,
  landingAnchorId,
  rangesByPieceId,
}: {
  activeMatchIndex: number;
  anchorsByPieceId?: Record<string, TextAnchor[]> | undefined;
  caption: DecisionCaption;
  landingAnchorId: string | undefined;
  rangesByPieceId: Record<string, ReaderMarkRange[]>;
}) => (
  <header>
    {caption.blocks.map(({ block, lines }) => {
      const text = inlinesToPlainText(block.inlines);
      const drawn: ReactNode[] = [];
      let cursor = 0;
      for (const line of lines) {
        const { className, tag: Tag } = CAPTION_LINE_PRESENTATION[line.kind];
        drawn.push(
          text.slice(cursor, line.start),
          <Tag className={cn(className)} key={line.start}>
            <InlineContent
              activeMatchIndex={activeMatchIndex}
              anchors={anchorsForPiece(anchorsByPieceId, block.id)}
              storedBlock={block}
              initialOffset={line.start}
              inlines={[
                { text: text.slice(line.start, line.end), type: "text" },
              ]}
              pieceId={block.id}
              ranges={rangesForPiece(rangesByPieceId, block.id)}
            />
          </Tag>,
        );
        cursor = line.end;
      }
      drawn.push(text.slice(cursor));
      return (
        <div
          className="group relative scroll-mt-[var(--reader-anchor-offset)]"
          data-anchor={block.anchorId}
          data-reader-landing={
            block.anchorId === landingAnchorId ? "" : undefined
          }
          id={block.anchorId}
          key={block.id}
        >
          <BlockPermalink anchorId={block.anchorId} />
          {drawn}
        </div>
      );
    })}
  </header>
);

type RenderTableOptions = RenderTextBlockOptions & {
  block: Extract<Block, { type: "table" }>;
};

const renderTableBlock = ({
  activeMatchIndex,
  anchorPresentation,
  anchorsByPieceId,
  block,
  documentAnchorProps,
  isAddressable,
  noteBackJumpTo,
  noteHead,
  permalink,
  rangesByPieceId,
}: RenderTableOptions) => {
  // The permalink is a link, and a link is not allowed inside `<table>`, so
  // the wrapper carries it. The anchor id stays on the table itself: it is
  // what every deep link already written points at.
  const tableNoteLabel =
    block.note?.type === "footnote" ? block.note.label : null;
  const showTableNoteLabel =
    noteHead &&
    tableNoteLabel !== null &&
    !footnoteTextCarriesLabel(tableNoteLabel, block.plainText);
  const fullRowSpans = tableFullRowSpans(block.rows);
  return (
    <div
      className={cn(
        "group relative max-w-full",
        block.note?.type === "footnote" && "text-muted-foreground text-sm",
      )}
      data-note={block.note?.type}
    >
      {permalink}
      {showTableNoteLabel && !isAddressable && (
        <span className="reader-note-label" data-reader-chrome="">
          {tableNoteLabel}
        </span>
      )}
      {showTableNoteLabel && isAddressable && (
        <span className="reader-note-label" data-reader-chrome="">
          <Button
            onClick={(event) =>
              jumpToNoteReference(event.currentTarget, block.anchorId)
            }
            variant="plain"
          >
            {tableNoteLabel}
          </Button>
        </span>
      )}
      <TableScroller label={tableScrollerLabel(block.rows)}>
        <table
          className={cn(
            // A column is never narrower than its longest word: the box around it
            // scrolls instead. Paper cannot scroll, so there a word may break.
            "reader-chrome my-4 w-full border-collapse scroll-mt-[var(--reader-anchor-offset)] text-[calc(0.88rem*var(--reader-text-scale))] wrap-normal print:wrap-anywhere",
            block.note?.type === "footnote" &&
              "my-2 text-[calc(0.86rem*var(--reader-text-scale))]",
          )}
          {...documentAnchorProps}
        >
          <tbody>
            {block.rows.map((row, rowIndex) => (
              // oxlint-disable-next-line react/no-array-index-key -- read-only case-law document table parsed once from source text; rows are positionally fixed (rowIndex feeds tableCellPieceId's identity below) and never reordered/inserted by the reader UI.
              <tr key={rowIndex}>
                {row.map((cell, columnIndex) => {
                  const pieceId = tableCellPieceId({
                    blockId: block.id,
                    rowIndex,
                    columnIndex,
                  });
                  const Cell = cell.header ? "th" : "td";

                  return (
                    <Cell
                      className={cn(
                        "border-border-subtle border-b px-3 py-1 align-top",
                        cell.header && "text-start font-semibold",
                        isAmount(cell.plainText) &&
                          "whitespace-nowrap print:whitespace-normal",
                      )}
                      colSpan={fullRowSpans[rowIndex] ?? cell.colSpan}
                      // A cell's words are their own piece with their own
                      // offsets, so a mark left in one is anchored to the cell.
                      // The table around it is a container: `selectionAnchorsFrom`
                      // takes the innermost anchored element, so the two never
                      // both claim the same selection.
                      data-anchor={
                        ANCHOR_ATTRIBUTES[anchorPresentation].dataAnchor
                          ? pieceId
                          : undefined
                      }
                      key={pieceId}
                      rowSpan={cell.rowSpan}
                    >
                      <InlineContent
                        activeMatchIndex={activeMatchIndex}
                        anchorPresentation={anchorPresentation}
                        anchors={anchorsForPiece(anchorsByPieceId, pieceId)}
                        blockAnchorId={block.anchorId}
                        storedBlock={cell}
                        inlines={cell.inlines}
                        pieceId={pieceId}
                        ranges={rangesForPiece(rangesByPieceId, pieceId)}
                      />
                    </Cell>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </TableScroller>
      {noteBackJumpTo !== undefined && block.note?.type === "footnote" && (
        <NoteBackJump headAnchorId={noteBackJumpTo} />
      )}
    </div>
  );
};

export const FulltextFallback = ({
  activeMatchIndex,
  anchorsByPieceId,
  notesByAnchorId,
  rangesByPieceId,
  paragraphs,
}: {
  activeMatchIndex: number;
  anchorsByPieceId?: Record<string, TextAnchor[]> | undefined;
  /** Content drawn after the paragraph whose anchor it is keyed by. */
  notesByAnchorId?: ReadonlyMap<string, ReactNode> | undefined;
  rangesByPieceId: Record<string, ReaderMarkRange[]>;
  paragraphs: readonly ParagraphBlock[];
}) => (
  <>
    {paragraphs.map((paragraph) => {
      const pieceId = paragraph.anchorId;

      return (
        <Fragment key={paragraph.id}>
          <p
            className={cn(
              LEGAL_TEXT_CLASS_NAME,
              READER_PROSE_CLASS,
              "mb-[var(--reader-paragraph-gap)] last:mb-0",
            )}
            data-anchor={pieceId}
            id={pieceId}
          >
            <InlineContent
              activeMatchIndex={activeMatchIndex}
              anchors={anchorsForPiece(anchorsByPieceId, pieceId)}
              storedBlock={paragraph}
              inlines={paragraph.inlines}
              pieceId={pieceId}
              ranges={rangesForPiece(rangesByPieceId, pieceId)}
            />
          </p>
          {notesByAnchorId?.get(paragraph.anchorId)}
        </Fragment>
      );
    })}
  </>
);

const ReaderTooltip = ({
  children,
  content,
  render,
}: {
  children: ReactNode;
  content: ReactNode;
  render: React.ComponentProps<typeof TooltipTrigger>["render"];
}) => (
  <Tooltip>
    <TooltipTrigger render={render}>{children}</TooltipTrigger>
    <TooltipPopup
      className="max-w-70 text-nowrap"
      hidden={content === undefined || content === null || content === ""}
    >
      {content}
    </TooltipPopup>
  </Tooltip>
);

import { Fragment, Suspense } from "react";
import type { ReactElement, ReactNode, Ref } from "react";

import { panic } from "better-result";

import type { CourtSentenceRecord } from "@stll/api-contract/case-law-court-sentences";
import type { ProvisionPlacementFailure } from "@stll/api-contract/provision-placement";
import { pushEach } from "@stll/collections";
import {
  firstDissentBlock,
  visibleDecisionParts,
} from "@stll/legal-ast/case-law-reader";
import { isCaseNumberLine } from "@stll/legal-ast/case-number-line";
import { locateCitationSpans } from "@stll/legal-ast/citation-passage";
import type { CitationSpan } from "@stll/legal-ast/citation-passage";
import type { DecisionCaption } from "@stll/legal-ast/decision-caption";
import type { Block } from "@stll/legal-ast/document-ast";
import {
  hasBlockInlines,
  parseDocumentAst,
  plainTextOf,
} from "@stll/legal-ast/document-ast";
import type { Inline } from "@stll/legal-ast/inline";
import { dropOverlappingSpans } from "@stll/legal-ast/text-spans";
import { BidiText, stripDirectionalControls } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { LEGAL_TEXT_CLASS_NAME } from "@stll/ui/prose";
import { cn } from "@stll/ui/utils";

import {
  annotationsDrawnIn,
  annotationTextAnchors,
  AnswerActivationProvider,
  AnswerPlacementScope,
  isAnswer,
  renderLinkAnnotations,
  withLinkAnswers,
} from "./annotation-anchors";
import type {
  AnnotationAnchorSource,
  AnnotationTextAnchor,
  AnswerPlacement,
} from "./annotation-anchors";
import { ExternalCitationLink } from "./citation-link";
import { decisionReferenceTintClassName } from "./citation-treatment";
import { missingBodyReason } from "./decision-body-state.logic";
import {
  annotationsOverlappingTextSpan,
  apparatusBlockIds,
  decisionCaption,
  footnoteParts,
  resolveDecisionLinkOverlaps,
  wrappedParagraphRuns,
} from "./decision-text.logic";
import type {
  FootnoteParts,
  WrappedParagraphRuns,
} from "./decision-text.logic";
import {
  BlockRenderer,
  DecisionCaptionHeader,
  documentTargets,
  FulltextFallback,
  InlineContent,
  rangesForPiece,
  READER_PROSE_CLASS,
  ReaderDocumentTargets,
  WrappedParagraphRun,
} from "./document-ast-text";
import type { TextAnchor } from "./document-ast-text";
import { documentLanguageProps } from "./document-language";
import { enumeratedItems } from "./enumerated-text.logic";
import { locateExternalCjeuCitations } from "./fallback-legal-anchors";
import { HeadnoteBlock, HeadnoteLead } from "./headnote-block";
import { courtHeadnoteOrigin, topMatterOrigin } from "./headnote-origin.logic";
import { LeadText } from "./lead-text";
import type {
  InstrumentProvisionAnchorSource,
  InstrumentProvisionAnchorSpan,
  InstrumentProvisionAnchorTarget,
  ProvisionAnchorSpan,
} from "./provision-anchors";
import {
  locateInstrumentProvisionAnchors,
  locateProvisionAnchors,
} from "./provision-anchors";
import { provisionCardsOf } from "./provision-card.logic";
import type { ProvisionCardCitations } from "./provision-card.logic";
import { PublisherCredit } from "./publisher-credit";
import type { DecisionReaderAdapters } from "./reader-adapters";
import { useReaderAdapters, useReaderMessages } from "./reader-adapters";
import { ReaderDisclosure } from "./reader-disclosure";
import type { ReaderSearchMatchRange } from "./reader-search";
import {
  decisionBodyContent,
  decisionDrawnBlocks,
} from "./reader-text-pieces.logic";
import type {
  DecisionTopMatter,
  TopMatterSource,
} from "./reader-text-pieces.logic";
import type {
  CitationAnchorSource,
  CitedProvisionTarget,
  DecisionProvisionAnchor,
  DecisionStatuteCitationAnchor,
  ExternalDecisionProvisionAnchor,
  ReaderDecision,
  UnresolvedCitationAnchorSource,
} from "./reader-types";
import { sanitizeHref } from "./sanitize-href";
import { SourceLinkPolicyProvider } from "./source-link-policy";
import { UnresolvedCitation } from "./unresolved-citation";

type Decision = ReaderDecision;

export type DecisionTextProps = {
  articleRef?: Ref<HTMLElement> | undefined;
  placements: DecisionTextAnchorPlacements;
  /**
   * What a model wrote about the decision, drawn by the host: it leads where
   * the court published no sentence of its own, and folds away where it did.
   */
  renderAiHeadnotes?:
    ((placement: AiHeadnotePlacement) => ReactNode) | undefined;
  /** The reader's own marks and what colleagues shared. */
  annotationAnchors?: readonly AnnotationAnchorSource[] | undefined;
  decision: Decision;
  /**
   * The decision on screen. The top matter's disclosures are mounted under
   * it, so a route that swaps one decision for another opens the new
   * headnote instead of inheriting the last reader's fold.
   */
  decisionId: string;
  isHydrated?: boolean | undefined;
  /**
   * The block the reader was sent to, from a results row or a citation. It
   * keeps a marker while the reader is on it.
   */
  landingAnchorId?: string | undefined;
  /**
   * Notes drawn in the text's own flow, under the block they belong to: what
   * a reader gets in a pane too narrow for a margin to put them in. A note
   * whose anchor this text does not draw follows the text instead, so a
   * comment is never silently lost with its paragraph.
   */
  notesByAnchorId?: ReadonlyMap<string, ReactNode> | undefined;
  onAnnotationActivate?: ((annotationId: string) => void) | undefined;
  expandProvisions?: boolean | undefined;
  sectionMap?: Map<string, { cssVar: string; headingId: string }> | undefined;
};

/** No match is the find's own: nothing carries the active mark. */
const NO_ACTIVE_MATCH = -1;
const NO_SEARCH_RANGES: Record<string, ReaderSearchMatchRange[]> = {};

const HUDOC_ADAPTER_KEY = "coe-echr";

/** A publisher's credit line, or the host a reader recognises. */
const attributionLabel = (
  href: string,
  adapterKey: string | undefined,
): string => {
  if (adapterKey === HUDOC_ADAPTER_KEY) {
    return "© ECHR-CEDH";
  }
  if (!URL.canParse(href)) {
    return href;
  }
  return new URL(href).host.replace(/^www\./u, "");
};

/**
 * Where the decision's data is freely available, as the reader's last line.
 *
 * Part of the decision rather than page chrome: some courts make the
 * attribution a condition of republishing, so every surface that renders a
 * decision renders it. It is not part of the *text*, though — it sits outside
 * the `<article>`, so it carries no `data-anchor` to highlight or cite, and
 * `data-reader-chrome` keeps it out of a quotation taken from the last
 * paragraph. Find matches come from the search pieces, which it is not in.
 */
const DecisionSourceAttribution = ({
  decision,
}: {
  decision: ReaderDecision;
}) => {
  const messages = useReaderMessages();
  const { CollectionAttribution } = useReaderAdapters();
  const { bodySource, sourceAttribution } = decision;
  let attribution: ReactNode;
  switch (bodySource?.textSource) {
    case undefined:
    case "host": {
      const href = sanitizeHref(decision.sourceAttributionUrl);
      if (href === undefined && !sourceAttribution) {
        return null;
      }
      attribution =
        href === undefined
          ? null
          : messages.sourceAttribution(
              attributionLabel(href, decision.source?.adapterKey),
              (chunks) => (
                <a
                  className="hover:text-foreground underline underline-offset-2"
                  href={href}
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  <BidiText>{chunks}</BidiText>
                </a>
              ),
            );
      break;
    }
    case "collection": {
      attribution = (
        <Suspense fallback={null}>
          <CollectionAttribution bodySource={bodySource} />
        </Suspense>
      );
      break;
    }
    default:
      bodySource satisfies never;
      return panic("Unhandled decision body provenance");
  }

  return (
    <footer
      className="reader-chrome text-muted-foreground border-border-subtle mt-10 border-t pt-3 text-[calc(0.6875rem*var(--reader-text-scale))] leading-snug"
      data-reader-chrome=""
    >
      {attribution}
      {sourceAttribution && <PublisherCredit credit={sourceAttribution} />}
    </footer>
  );
};

/**
 * Wrap runs of apparatus blocks in one collapsed disclosure while leaving
 * every other block inline. The callback renders a single block exactly as
 * the caller always did.
 */
const groupApparatusWrap = (
  blocks: readonly Block[],
  apparatusIds: ReadonlySet<string>,
  apparatusLabel: string | null,
  renderBlock: (block: Block) => ReactNode,
): ReactNode[] => {
  const out: ReactNode[] = [];
  let run: Block[] = [];
  const flush = () => {
    if (run.length === 0 || apparatusLabel === null) {
      return;
    }
    const runBlocks = run;
    run = [];
    out.push(
      <ReaderDisclosure
        label={apparatusLabel}
        key={`apparatus-${runBlocks[0]?.id ?? String(out.length)}`}
      >
        {runBlocks.map((block) => (
          <Fragment key={block.id}>{renderBlock(block)}</Fragment>
        ))}
      </ReaderDisclosure>,
    );
  };
  for (const block of blocks) {
    if (apparatusIds.has(block.id)) {
      run.push(block);
      continue;
    }
    flush();
    out.push(<Fragment key={block.id}>{renderBlock(block)}</Fragment>);
  }
  flush();
  return out;
};

const isHoldingBlock = (block: Block): boolean =>
  block.type === "paragraph" && block.role === "holding";

const NO_ANSWER_IDS: ReadonlySet<string> = new Set();

type SupplementBlock = Extract<
  TopMatterSource,
  { type: "text" }
>["blocks"][number];

type SupplementVariant = "abstract" | "legal-sentence";

/** The rows a numbered legal sentence is drawn as, or null for one text. */
const supplementItems = (block: SupplementBlock, variant: SupplementVariant) =>
  variant === "legal-sentence" && block.type === "paragraph"
    ? enumeratedItems(block.text)
    : null;

/**
 * The marks drawn in one block of a publisher field's text. A numbered legal
 * sentence draws only its rows and keeps the separators between them unseen,
 * so a mark starting in a separator starts where its first row draws it (the
 * segment that owns it, its keyboard stop included), and a mark on nothing
 * but a separator is not drawn.
 */
const supplementBlockAnchors = (
  annotations: readonly AnnotationAnchorSource[],
  block: SupplementBlock,
  variant: SupplementVariant,
): AnnotationTextAnchor[] => {
  const anchors = annotationTextAnchors(
    annotations.filter(
      (annotation) => annotation.blockAnchorId === block.anchorId,
    ),
    block.text,
    block.start,
  );
  const items = supplementItems(block, variant);
  if (items === null) {
    return anchors;
  }
  return anchors.flatMap((anchor) => {
    const item = items.find(({ end }) => block.start + end > anchor.start);
    const start =
      item === undefined
        ? anchor.end
        : Math.max(anchor.start, block.start + item.start);
    return start < anchor.end ? [{ ...anchor, start }] : [];
  });
};

/**
 * Answer placement in the top matter's publisher text, which the document's
 * block placement never sees: the answers drawn there, and the run that is
 * each one's keyboard stop, its first in reading order, unless the body
 * already draws it and holds its stop.
 */
type SupplementAnswerPlacement = {
  drawn: ReadonlySet<string>;
  placementAt: (key: string, isRangeStart: boolean) => AnswerPlacement;
};

const supplementAnswerPlacement = ({
  annotations,
  bodyDrawn,
  topMatter,
}: {
  annotations: readonly AnnotationAnchorSource[];
  bodyDrawn: ReadonlySet<string>;
  topMatter: DecisionTopMatter;
}): SupplementAnswerPlacement => {
  const drawn = new Set<string>();
  const stopsByKey = new Map<string, Set<string>>();
  // The order the sections render in.
  for (const [source, variant] of [
    [topMatter.legalSentence, "legal-sentence"],
    [topMatter.abstract, "abstract"],
  ] as const) {
    if (source?.type !== "text") {
      continue;
    }
    for (const block of source.blocks) {
      for (const anchor of supplementBlockAnchors(
        annotations,
        block,
        variant,
      )) {
        for (const id of anchor.answerIds) {
          if (drawn.has(id)) {
            continue;
          }
          drawn.add(id);
          if (!bodyDrawn.has(id)) {
            const key = `${block.anchorId}\u0000${anchor.key}`;
            stopsByKey.set(key, (stopsByKey.get(key) ?? new Set()).add(id));
          }
        }
      }
    }
  }
  return {
    drawn,
    placementAt: (key, isRangeStart) => ({
      drawnOutsideLinks: drawn,
      stops: isRangeStart
        ? (stopsByKey.get(key) ?? NO_ANSWER_IDS)
        : NO_ANSWER_IDS,
    }),
  };
};

const EditorialSupplementBody = ({
  activeMatchIndex,
  annotationAnchors,
  answerPlacement,
  pieceId,
  ranges,
  blocks,
  variant,
}: {
  activeMatchIndex: number;
  annotationAnchors: readonly AnnotationAnchorSource[];
  answerPlacement: SupplementAnswerPlacement;
  pieceId: string;
  ranges: ReaderSearchMatchRange[];
  blocks: readonly SupplementBlock[];
  variant: SupplementVariant;
}) => (
  <div className="space-y-3">
    {blocks.map((block) => {
      const blockAnchorId = block.anchorId;
      const anchors = supplementBlockAnchors(
        annotationAnchors,
        block,
        variant,
      ).map((anchor): TextAnchor => ({
        ...anchor,
        render: (children, segment) => (
          <AnswerPlacementScope
            value={answerPlacement.placementAt(
              `${blockAnchorId}\u0000${anchor.key}`,
              segment.isRangeStart,
            )}
          >
            {anchor.render(children, segment)}
          </AnswerPlacementScope>
        ),
      }));
      const content = (
        <InlineContent
          activeMatchIndex={activeMatchIndex}
          storedBlock={undefined}
          anchors={anchors}
          initialOffset={block.start}
          inlines={[{ text: block.text, type: "text" }]}
          pieceId={pieceId}
          ranges={ranges}
        />
      );

      const items = supplementItems(block, variant);
      if (items !== null) {
        return (
          <p
            className={cn(READER_PROSE_CLASS, "space-y-2")}
            data-anchor={blockAnchorId}
            key={block.start}
          >
            {items.map((item, index) => (
              <span className="block" key={item.start}>
                <InlineContent
                  activeMatchIndex={activeMatchIndex}
                  storedBlock={undefined}
                  anchors={anchors}
                  initialOffset={block.start + item.start}
                  inlines={[
                    {
                      text: block.text.slice(item.start, item.end),
                      type: "text",
                    },
                  ]}
                  pieceId={pieceId}
                  ranges={ranges}
                />
                {/* The publisher's separator stays in the text, unseen, so
                    a selection's offsets still count every character. */}
                <span className="sr-only">
                  {block.text.slice(
                    item.end,
                    items[index + 1]?.start ?? item.end,
                  )}
                </span>
              </span>
            ))}
          </p>
        );
      }

      return block.type === "heading" ? (
        <h5
          className="text-foreground text-sm leading-snug font-semibold"
          data-anchor={blockAnchorId}
          key={block.start}
        >
          {content}
        </h5>
      ) : (
        <p
          className={cn(
            READER_PROSE_CLASS,
            variant === "abstract" && "text-foreground-strong-muted",
          )}
          data-anchor={blockAnchorId}
          key={block.start}
        >
          {content}
        </p>
      );
    })}
  </div>
);

/**
 * One section's text, from whichever source it resolved to: paragraphs the
 * parser marked, rendered as the document's own blocks so their ids, marks
 * and permalinks survive the move up here, or a publisher field, split into
 * blocks of its own.
 */
const TopMatterBody = ({
  activeMatchIndex,
  anchorsByPieceId,
  annotationAnchors,
  answerPlacement,
  footnotes,
  notesByAnchorId,
  rangesByPieceId,
  source,
  variant,
}: {
  activeMatchIndex: number;
  anchorsByPieceId: Record<string, TextAnchor[]>;
  annotationAnchors: readonly AnnotationAnchorSource[];
  answerPlacement: SupplementAnswerPlacement;
  footnotes: FootnoteParts;
  notesByAnchorId: ReadonlyMap<string, ReactNode> | undefined;
  rangesByPieceId: Record<string, ReaderSearchMatchRange[]>;
  source: TopMatterSource;
  variant: "abstract" | "legal-sentence";
}) => {
  if (source.type === "text") {
    return (
      <EditorialSupplementBody
        activeMatchIndex={activeMatchIndex}
        annotationAnchors={annotationAnchors}
        answerPlacement={answerPlacement}
        pieceId={source.pieceId}
        ranges={rangesForPiece(rangesByPieceId, source.pieceId)}
        blocks={source.blocks}
        variant={variant}
      />
    );
  }

  return (
    <div className="space-y-3">
      {source.blocks.map((block) => (
        <Fragment key={block.id}>
          <BlockRenderer
            activeMatchIndex={activeMatchIndex}
            anchorsByPieceId={anchorsByPieceId}
            block={block}
            noteBackJumpTo={footnotes.backJumpAnchorByLastId.get(block.id)}
            noteHead={footnotes.headIds.has(block.id)}
            rangesByPieceId={rangesByPieceId}
            variant="case-law"
          />
          {notesByAnchorId?.get(block.anchorId)}
        </Fragment>
      ))}
    </div>
  );
};

/** The length of a section's text as its source states it. */
const topMatterCharacters = (source: TopMatterSource): number =>
  source.type === "text"
    ? source.text.length
    : source.blocks.reduce(
        (total, { inlines }) => total + plainTextOf(inlines).length,
        0,
      );

/** Whether the reader's find landed inside this section. */
const sourceHasMatch = (
  source: TopMatterSource | null,
  rangesByPieceId: Record<string, ReaderSearchMatchRange[]>,
): boolean => {
  if (source === null) {
    return false;
  }
  if (source.type === "text") {
    return rangesForPiece(rangesByPieceId, source.pieceId).length > 0;
  }
  return source.blocks.some(
    (block) => rangesForPiece(rangesByPieceId, block.id).length > 0,
  );
};

const NO_COURT_SENTENCES: readonly CourtSentenceRecord[] = [];

type CourtSentencesProps = {
  decision: Decision;
  /** The court's own sentence stands above, so these follow it. */
  followsLead: boolean;
  records: readonly CourtSentenceRecord[];
};

/**
 * The legal sentences a court publishes about the decision apart from it,
 * each record under its own source. The first leads where the decision has no
 * sentence of its own; the rest follow at the size of the text. All are
 * marked as chrome, so none is highlighted or quoted as the decision's text.
 */
const CourtSentences = ({
  decision,
  followsLead,
  records,
}: CourtSentencesProps) => {
  const messages = useReaderMessages();
  const origin = courtHeadnoteOrigin(decision, "not-stated");
  return records.map(({ source, sentences, keywords }, index) => {
    const href = sanitizeHref(source.url);
    const key = `${source.name}:${source.url ?? ""}:${sentences.at(0)?.text ?? ""}`;
    const shared = {
      label: messages["caseLaw.viewer.legalSentence"],
      origin,
      content: "beside-decision",
    } as const;
    const words = sentences.map(({ kind, text }) => (
      <p className="mb-2" key={`${kind}:${text}`}>
        <BidiText>
          <LeadText text={stripDirectionalControls(text)} />
        </BidiText>
      </p>
    ));
    const about = (
      <div className="reader-chrome text-muted-foreground space-y-1 text-xs">
        {keywords.length > 0 && (
          <p>
            <BidiText>{keywords.join(" · ")}</BidiText>
          </p>
        )}
        <p>
          {messages.sourceAttribution(source.name, (chunks) =>
            href === undefined ? (
              <BidiText>{chunks}</BidiText>
            ) : (
              <a
                className="hover:text-foreground underline underline-offset-2"
                href={href}
                rel="noopener noreferrer"
                target="_blank"
              >
                <BidiText>{chunks}</BidiText>
              </a>
            ),
          )}
        </p>
      </div>
    );
    return index === 0 && !followsLead ? (
      <HeadnoteLead
        characters={sentences.reduce(
          (total, { text }) => total + text.length,
          0,
        )}
        key={key}
        {...shared}
      >
        {words}
        {about}
      </HeadnoteLead>
    ) : (
      <HeadnoteBlock defaultOpen key={key} {...shared}>
        {words}
        {about}
      </HeadnoteBlock>
    );
  });
};

/** Where the host draws what a model wrote about the decision. */
export type AiHeadnotePlacement = "lead" | "folded";

/**
 * What a decision opens with: one sentence saying what it decided, and folded
 * rows under it.
 *
 * The court's own sentence leads wherever there is one, and what a model
 * wrote folds away beneath it; without one the model's sentence leads, under
 * its own byline. The publisher's abstract stays folded, because it repeats
 * the decision at length, and opens for as long as a find match is inside.
 * All of it sits above the court's text, where a reader looks for it, instead
 * of folded into the document where the publisher happened to print it.
 */
const DecisionTopMatterSections = ({
  activeMatchIndex,
  anchorsByPieceId,
  annotationAnchors,
  answerPlacement,
  courtSentences,
  decision,
  footnotes,
  notesByAnchorId,
  rangesByPieceId,
  renderAiHeadnotes,
  topMatter,
}: {
  activeMatchIndex: number;
  anchorsByPieceId: Record<string, TextAnchor[]>;
  annotationAnchors: readonly AnnotationAnchorSource[];
  answerPlacement: SupplementAnswerPlacement;
  courtSentences: readonly CourtSentenceRecord[];
  decision: Decision;
  footnotes: FootnoteParts;
  notesByAnchorId: ReadonlyMap<string, ReactNode> | undefined;
  rangesByPieceId: Record<string, ReaderSearchMatchRange[]>;
  renderAiHeadnotes: DecisionTextProps["renderAiHeadnotes"];
  topMatter: DecisionTopMatter;
}) => {
  const messages = useReaderMessages();
  const { abstract, legalSentence } = topMatter;
  const courtLeads = legalSentence !== null || courtSentences.length > 0;

  if (!courtLeads && abstract === null && renderAiHeadnotes === undefined) {
    return null;
  }

  return (
    // The text is read like the decision it belongs to: the article's serif,
    // inherited. Only the labels are chrome.
    // Starts on the line the paragraphs start on, inside the edge that
    // carries their section's colour.
    <div className="mb-10 ps-3.5" data-slot="decision-top-matter">
      {legalSentence !== null && (
        <HeadnoteLead
          characters={topMatterCharacters(legalSentence)}
          content="decision-document"
          label={messages["caseLaw.viewer.legalSentence"]}
          origin={topMatterOrigin(legalSentence, decision)}
        >
          <TopMatterBody
            activeMatchIndex={activeMatchIndex}
            anchorsByPieceId={anchorsByPieceId}
            annotationAnchors={annotationAnchors}
            answerPlacement={answerPlacement}
            footnotes={footnotes}
            notesByAnchorId={notesByAnchorId}
            rangesByPieceId={rangesByPieceId}
            source={legalSentence}
            variant="legal-sentence"
          />
        </HeadnoteLead>
      )}
      <CourtSentences
        decision={decision}
        followsLead={legalSentence !== null}
        records={courtSentences}
      />
      {!courtLeads && renderAiHeadnotes?.("lead")}
      {abstract !== null && (
        <HeadnoteBlock
          content="decision-document"
          defaultOpen={false}
          forceOpen={sourceHasMatch(abstract, rangesByPieceId)}
          label={messages["caseLaw.viewer.abstract"]}
          origin={topMatterOrigin(abstract, decision)}
        >
          <TopMatterBody
            activeMatchIndex={activeMatchIndex}
            anchorsByPieceId={anchorsByPieceId}
            annotationAnchors={annotationAnchors}
            answerPlacement={answerPlacement}
            footnotes={footnotes}
            notesByAnchorId={notesByAnchorId}
            rangesByPieceId={rangesByPieceId}
            source={abstract}
            variant="abstract"
          />
        </HeadnoteBlock>
      )}
      {courtLeads && renderAiHeadnotes?.("folded")}
    </div>
  );
};

/** The pieces of a mark left once the links inside it are cut out. */
const splitAroundLinks = <TMark extends TextAnchor>(
  mark: TMark,
  links: readonly TextAnchor[],
): TMark[] => {
  const cuts = links
    .filter((link) => mark.start < link.end && link.start < mark.end)
    .toSorted((a, b) => a.start - b.start);
  const pieces: TMark[] = [];
  let cursor = mark.start;
  for (const cut of cuts) {
    if (cut.start > cursor) {
      pieces.push({
        ...mark,
        end: cut.start,
        key: `${mark.key}:${pieces.length}`,
        start: cursor,
      });
    }
    cursor = Math.max(cursor, cut.end);
  }
  if (cursor < mark.end) {
    pieces.push({
      ...mark,
      key: pieces.length === 0 ? mark.key : `${mark.key}:${pieces.length}`,
      start: cursor,
    });
  }
  return pieces;
};

/**
 * Every inline link in the text, by block: cited decisions and applied
 * provisions, located separately and merged so the two kinds never nest. A
 * decision citation and a provision reference cannot share characters in
 * honest text, so whichever starts first simply wins.
 */
export type DecisionTextAnchorPlacements = {
  anchorsByPieceId: Record<string, TextAnchor[]>;
  /** Answers drawn in the text, each with its control there. */
  drawnAnswerIds: ReadonlySet<string>;
  failures: ProvisionPlacementFailure[];
  provisionsByAnchorId: Map<string, ReactNode>;
};

/** Where an answer is first drawn, in reading order. */
type AnswerFirst = { order: number; start: number; key: string };

/** Keeps the earliest place for each answer in `firsts`. */
const recordAnswerFirst = (
  firsts: Map<string, AnswerFirst>,
  ids: readonly string[],
  place: AnswerFirst,
): void => {
  for (const id of ids) {
    const current = firsts.get(id);
    if (
      current === undefined ||
      place.order < current.order ||
      (place.order === current.order && place.start < current.start)
    ) {
      firsts.set(id, place);
    }
  }
};

/**
 * Where a block's own source links sit on its text axis. The renderer draws
 * no mark inside one (a control inside a link would be nested), so no answer
 * is drawn there. Every link with a usable href counts, including one the
 * source-link policy later withholds: an answer is never taken for drawn
 * where it may not be, and keeps its listed control instead.
 */
const sourceLinkRanges = (
  inlines: readonly Inline[],
  start = 0,
): { start: number; end: number }[] => {
  const ranges: { start: number; end: number }[] = [];
  let cursor = start;
  for (const node of inlines) {
    const length = plainTextOf([node]).length;
    if (
      (node.type === "link" || node.type === "citation") &&
      sanitizeHref(node.href) !== undefined
    ) {
      ranges.push({ start: cursor, end: cursor + length });
    } else if ("children" in node) {
      pushEach(ranges, sourceLinkRanges(node.children, cursor));
    }
    cursor += length;
  }
  return ranges;
};

/**
 * Answer placement across the text: an answer drawn as words of its own is
 * opened from them and its first run is its one keyboard stop; an answer
 * only on links' words gets a button beside its first link as its stop.
 * Every other control stays a press target out of the tab order. Blocks are
 * recorded as they are placed; the controls read the result when the text
 * renders, after every block is in. Folded head matter ranks after the body,
 * so an answer that also has words in the body is not reached only through
 * the closed disclosure.
 */
const answerPlacements = (blocks: readonly Block[]) => {
  const apparatusIds = apparatusBlockIds(blocks);
  const orderOf = new Map(
    blocks.map((block, index) => [
      block.id,
      apparatusIds.has(block.id) ? blocks.length + index : index,
    ]),
  );
  const linkRangesOf = new Map(
    blocks.map((block) => [
      block.id,
      hasBlockInlines(block) ? sourceLinkRanges(block.inlines) : [],
    ]),
  );
  const runFirsts = new Map<string, AnswerFirst>();
  const linkFirsts = new Map<string, AnswerFirst>();
  const stopsByKey = new Map<string, Set<string>>();
  const addStop = (key: string, id: string) => {
    const ids = stopsByKey.get(key) ?? new Set<string>();
    ids.add(id);
    stopsByKey.set(key, ids);
  };
  const placementAt = (
    key: string,
    isRangeStart: boolean,
  ): AnswerPlacement => ({
    drawnOutsideLinks: new Set(runFirsts.keys()),
    stops: isRangeStart
      ? (stopsByKey.get(key) ?? NO_ANSWER_IDS)
      : NO_ANSWER_IDS,
  });
  const answersOn = (
    anchor: TextAnchor | AnnotationTextAnchor,
    annotations: readonly AnnotationAnchorSource[],
  ): readonly string[] =>
    "answerIds" in anchor
      ? anchor.answerIds
      : annotationsOverlappingTextSpan(annotations, anchor)
          .filter(isAnswer)
          .map(({ id }) => id);
  return {
    /** Records a block's anchors and returns them placed. */
    place: (
      blockId: string,
      anchors: readonly (TextAnchor | AnnotationTextAnchor)[],
      annotations: readonly AnnotationAnchorSource[],
    ): TextAnchor[] => {
      const order = orderOf.get(blockId) ?? Number.MAX_SAFE_INTEGER;
      const linkRanges = linkRangesOf.get(blockId) ?? [];
      return anchors.map((anchor) => {
        const key = `${blockId}\u0000${anchor.key}`;
        // A run reaching into a source link may be cut where it starts, so
        // it is neither an answer's drawn place nor its stop.
        const inSourceLink =
          "answerIds" in anchor &&
          linkRanges.some(
            (range) => anchor.start < range.end && range.start < anchor.end,
          );
        if (!inSourceLink) {
          recordAnswerFirst(
            "answerIds" in anchor ? runFirsts : linkFirsts,
            answersOn(anchor, annotations),
            { order, start: anchor.start, key },
          );
        }
        return {
          ...anchor,
          render: (children, segment) => (
            <AnswerPlacementScope
              value={placementAt(key, segment.isRangeStart)}
            >
              {anchor.render(children, segment)}
            </AnswerPlacementScope>
          ),
        };
      });
    },
    /** Settles every answer's stop once all blocks are placed, and says
     *  which answers the text draws. */
    finish: (): ReadonlySet<string> => {
      for (const [id, { key }] of runFirsts) {
        addStop(key, id);
      }
      for (const [id, { key }] of linkFirsts) {
        if (!runFirsts.has(id)) {
          addStop(key, id);
        }
      }
      return new Set([...runFirsts.keys(), ...linkFirsts.keys()]);
    },
  };
};

type UnresolvedCitationTextAnchorsOptions = {
  annotations: readonly AnnotationAnchorSource[] | undefined;
  spans: readonly CitationSpan<UnresolvedCitationAnchorSource>[] | undefined;
};

/** One block's unresolved citations, marked so each still peeks. */
const unresolvedCitationTextAnchors = ({
  annotations = [],
  spans = [],
}: UnresolvedCitationTextAnchorsOptions): TextAnchor[] =>
  spans.map((span) => {
    const linkAnnotations = annotationsOverlappingTextSpan(annotations, span);
    return {
      end: span.end,
      key: `unresolved-citation:${span.source.id}`,
      render: (children): ReactElement =>
        withLinkAnswers(
          linkAnnotations,
          <UnresolvedCitation citation={span.source}>
            {renderLinkAnnotations({ annotations: linkAnnotations, children })}
          </UnresolvedCitation>,
        ),
      start: span.start,
    };
  });

type TextSpan = { start: number; end: number };

/** The spans that share no character with any linked span of the block. */
const outsideLinkedSpans = <TSpan extends TextSpan>(
  spans: readonly TSpan[] | undefined,
  linked: readonly (readonly TextSpan[] | undefined)[],
): TSpan[] | undefined =>
  spans?.filter(
    (span) =>
      !linked.some((group) =>
        group?.some(
          (other) => other.start < span.end && span.start < other.end,
        ),
      ),
  );

/**
 * The marks each block draws, by block id, with the block's text. Only the
 * marks whose words are at their offsets in that text: the link overlays
 * repeat these, so none may name other words.
 */
const annotationsDrawnByBlock = (
  annotations: readonly AnnotationAnchorSource[],
  blocks: readonly Block[],
) => {
  const blockByAnchor = new Map(
    blocks.map((block) => [block.anchorId, block] as const),
  );
  const annotationsByAnchor = new Map<string, AnnotationAnchorSource[]>();
  for (const annotation of annotations) {
    const list = annotationsByAnchor.get(annotation.blockAnchorId);
    if (list === undefined) {
      annotationsByAnchor.set(annotation.blockAnchorId, [annotation]);
      continue;
    }
    list.push(annotation);
  }
  const annotationsByBlock = new Map<string, AnnotationAnchorSource[]>();
  const blockTextById = new Map<string, string>();
  for (const [anchorId, anchorAnnotations] of annotationsByAnchor) {
    const block = blockByAnchor.get(anchorId);
    if (block === undefined || !hasBlockInlines(block)) {
      continue;
    }
    const text = plainTextOf(block.inlines);
    blockTextById.set(block.id, text);
    annotationsByBlock.set(
      block.id,
      annotationsDrawnIn(anchorAnnotations, text),
    );
  }
  return { annotationsByBlock, blockTextById };
};

type PreparedInstrumentProvisions = {
  spans: Record<string, InstrumentProvisionAnchorSpan[]>;
  render: InstrumentProvisionRenderer;
};

const appendInstrumentTextAnchors = ({
  anchors,
  groups: instrumentGroups,
  provisions: instrumentProvisions,
  blockId,
  annotations: blockAnnotations,
}: {
  anchors: TextAnchor[];
  groups: Map<string, InstrumentProvisionAnchorSpan>;
  provisions: PreparedInstrumentProvisions | undefined;
  blockId: string;
  annotations: readonly AnnotationAnchorSource[] | undefined;
}): void => {
  if (instrumentProvisions !== undefined) {
    const render = instrumentProvisions.render;
    for (const span of instrumentProvisions.spans[blockId] ?? []) {
      const key = `instrument-provision:${JSON.stringify([span.start, span.end, span.targets.map(({ id }) => id)])}`;
      instrumentGroups.set(key, span);
      anchors.push({
        start: span.start,
        end: span.end,
        key,
        render: (children): ReactElement => {
          const linkAnnotations = annotationsOverlappingTextSpan(
            blockAnnotations ?? [],
            span,
          );
          return withLinkAnswers(
            linkAnnotations,
            render(
              span.targets,
              renderLinkAnnotations({ annotations: linkAnnotations, children }),
            ),
          );
        },
      });
    }
  }
};

const instrumentOverlapFailures = (
  groups: ReadonlyMap<string, InstrumentProvisionAnchorSpan>,
  links: readonly TextAnchor[],
): ProvisionPlacementFailure[] => {
  if (groups.size === 0) {
    return [];
  }
  const retained = new Set(links.map(({ key }) => key));
  const failures: ProvisionPlacementFailure[] = [];
  for (const [key, span] of groups) {
    if (!retained.has(key)) {
      for (const target of span.targets) {
        failures.push({ id: target.id, reason: "span-overlap" });
      }
    }
  }
  return failures;
};

const buildAnchorsByPieceId = ({
  adapters,
  annotations,
  blocks,
  citations,
  unresolvedCitations,
  provisionSpans,
  externalProvisionSpans,
  instrumentProvisions,
  statutes,
}: {
  adapters: Pick<
    DecisionReaderAdapters,
    "renderDecisionLink" | "renderStatuteLink"
  >;
  annotations: readonly AnnotationAnchorSource[];
  blocks: readonly Block[];
  citations: readonly CitationAnchorSource[];
  unresolvedCitations: readonly UnresolvedCitationAnchorSource[];
  provisionSpans: Record<string, ProvisionAnchorSpan<CitedProvisionTarget>[]>;
  externalProvisionSpans: Record<
    string,
    ProvisionAnchorSpan<{ href: string }>[]
  >;
  instrumentProvisions?:
    | {
        spans: Record<string, InstrumentProvisionAnchorSpan[]>;
        render: InstrumentProvisionRenderer;
      }
    | undefined;
  statutes: readonly DecisionStatuteCitationAnchor[];
}): DecisionTextAnchorPlacements => {
  const failures: ProvisionPlacementFailure[] = [];
  const citationSpans = locateCitationSpans({ blocks, citations });
  const unresolvedCitationSpans = locateCitationSpans({
    blocks,
    citations: unresolvedCitations,
  });
  const statuteSpans = new Map<string, DecisionStatuteCitationAnchor[]>();
  for (const statute of statutes) {
    const spans = statuteSpans.get(statute.blockId);
    if (spans === undefined) {
      statuteSpans.set(statute.blockId, [statute]);
      continue;
    }
    spans.push(statute);
  }
  const externalCjeuSpansByBlock = new Map<
    string,
    ReturnType<typeof locateExternalCjeuCitations>
  >();
  for (const citation of locateExternalCjeuCitations(blocks)) {
    const spans = externalCjeuSpansByBlock.get(citation.blockId);
    if (spans === undefined) {
      externalCjeuSpansByBlock.set(citation.blockId, [citation]);
      continue;
    }
    spans.push(citation);
  }
  const { annotationsByBlock, blockTextById } = annotationsDrawnByBlock(
    annotations,
    blocks,
  );
  const anchorsByPiece = new Map<string, TextAnchor[]>();
  const answers = answerPlacements(blocks);
  const blockIds = new Set([
    ...Object.keys(citationSpans),
    ...Object.keys(unresolvedCitationSpans),
    ...Object.keys(provisionSpans),
    ...Object.keys(externalProvisionSpans),
    ...Object.keys(instrumentProvisions?.spans ?? {}),
    ...statuteSpans.keys(),
    ...externalCjeuSpansByBlock.keys(),
    ...annotationsByBlock.keys(),
  ]);
  for (const blockId of blockIds) {
    const anchors: TextAnchor[] = [];
    const blockAnnotations = annotationsByBlock.get(blockId);
    // A reader's mark over a link keeps the link: links are the text's own
    // structure, and intersecting marks are repeated inside them below.
    // Plain inline markup keeps the paragraph's own wrapping and
    // justification, and overlapping marks are split into runs so no word is
    // printed twice. The toolbar handles clicks on the mark by id.
    const runs = annotationTextAnchors(
      blockAnnotations ?? [],
      blockTextById.get(blockId) ?? "",
    );
    for (const span of citationSpans[blockId] ?? []) {
      const linkAnnotations = annotationsOverlappingTextSpan(
        blockAnnotations ?? [],
        span,
      );
      anchors.push({
        end: span.end,
        key: `decision:${span.source.id}`,
        render: (children): ReactElement => {
          const marked = renderLinkAnnotations({
            annotations: linkAnnotations,
            children,
          });
          return withLinkAnswers(
            linkAnnotations,
            adapters.renderDecisionLink({
              className: cn(
                decisionReferenceTintClassName(span.source.treatment),
              ),
              decision: span.source.decision,
              citation: span.source,
              treatment: span.source.treatment,
              blockId,
              children: marked,
            }),
          );
        },
        start: span.start,
      });
    }
    // A resolved decision link or an official CURIA link already navigates;
    // an unresolved peek over the same words (a longer docket such as
    // `4 Tdo 1323/2020-906` around a resolved `4 Tdo 1323/2020`) would have
    // nothing to open, so the link keeps them.
    pushEach(
      anchors,
      unresolvedCitationTextAnchors({
        annotations: blockAnnotations,
        spans: outsideLinkedSpans(unresolvedCitationSpans[blockId], [
          citationSpans[blockId],
          externalCjeuSpansByBlock.get(blockId),
        ]),
      }),
    );
    for (const span of provisionSpans[blockId] ?? []) {
      const linkAnnotations = annotationsOverlappingTextSpan(
        blockAnnotations ?? [],
        span,
      );
      anchors.push({
        end: span.end,
        key: `provision:${span.source.id}`,
        render: (children): ReactElement => {
          const marked = renderLinkAnnotations({
            annotations: linkAnnotations,
            children,
          });
          return withLinkAnswers(
            linkAnnotations,
            adapters.renderStatuteLink({
              type: "provision",
              provision: span.source.target,
              children: marked,
            }),
          );
        },
        start: span.start,
      });
    }
    for (const span of externalProvisionSpans[blockId] ?? []) {
      anchors.push({
        start: span.start,
        end: span.end,
        key: `provision:${span.source.id}`,
        render: (children): ReactElement => {
          const linkAnnotations = annotationsOverlappingTextSpan(
            blockAnnotations ?? [],
            span,
          );
          return withLinkAnswers(
            linkAnnotations,
            <ExternalCitationLink href={span.source.target.href}>
              {renderLinkAnnotations({
                annotations: linkAnnotations,
                children,
              })}
            </ExternalCitationLink>,
          );
        },
      });
    }
    const instrumentGroups = new Map<string, InstrumentProvisionAnchorSpan>();
    appendInstrumentTextAnchors({
      anchors,
      groups: instrumentGroups,
      provisions: instrumentProvisions,
      blockId,
      annotations: blockAnnotations,
    });
    for (const span of statuteSpans.get(blockId) ?? []) {
      const linkAnnotations = annotationsOverlappingTextSpan(
        blockAnnotations ?? [],
        span,
      );
      anchors.push({
        end: span.end,
        key: `statute:${span.id}`,
        render: (children): ReactElement => {
          const marked = renderLinkAnnotations({
            annotations: linkAnnotations,
            children,
          });
          return withLinkAnswers(
            linkAnnotations,
            adapters.renderStatuteLink({
              type: "statute",
              target: span.target,
              children: marked,
            }),
          );
        },
        start: span.start,
      });
    }
    for (const span of externalCjeuSpansByBlock.get(blockId) ?? []) {
      const linkAnnotations = annotationsOverlappingTextSpan(
        blockAnnotations ?? [],
        span,
      );
      anchors.push({
        end: span.end,
        key: `external-decision:${span.id}`,
        render: (children): ReactElement => {
          const marked = renderLinkAnnotations({
            annotations: linkAnnotations,
            children,
          });
          // A decision the corpus does not hold is still a decision the
          // reader is scanning for, so it carries the neutral wash.
          return withLinkAnswers(
            linkAnnotations,
            <ExternalCitationLink
              className={cn(decisionReferenceTintClassName())}
              href={span.href}
            >
              {marked}
            </ExternalCitationLink>,
          );
        },
        start: span.start,
      });
    }
    // Links stay interactive, and every mark crossing them is painted inside
    // their text. The mark's remaining pieces continue on either side, so a
    // citation can never cut a white hole through a highlighted passage.
    const disposition = resolveDecisionLinkOverlaps(anchors);
    const { links } = disposition;
    pushEach(failures, disposition.failures);
    pushEach(failures, instrumentOverlapFailures(instrumentGroups, links));
    const marks = runs.flatMap((mark) => splitAroundLinks(mark, links));
    anchorsByPiece.set(
      blockId,
      answers.place(
        blockId,
        dropOverlappingSpans<TextAnchor | AnnotationTextAnchor>([
          ...links,
          ...marks,
        ]),
        blockAnnotations ?? [],
      ),
    );
  }
  const drawnAnswerIds = answers.finish();
  const anchorsByPieceId = Object.fromEntries(anchorsByPiece);
  const provisionsByAnchorId = new Map<string, ReactNode>();
  for (const block of blocks) {
    if (!hasBlockInlines(block)) {
      continue;
    }
    const acceptedKeys = new Set(
      (anchorsByPieceId[block.id] ?? []).map(
        ({ key, start, end }) => `${key}:${String(start)}:${String(end)}`,
      ),
    );
    const spans = (provisionSpans[block.id] ?? [])
      .filter((span) =>
        acceptedKeys.has(
          `provision:${span.source.id}:${String(span.start)}:${String(span.end)}`,
        ),
      )
      .toSorted((left, right) => left.start - right.start);
    if (spans.length === 0) {
      continue;
    }
    provisionsByAnchorId.set(
      block.anchorId,
      provisionCardsOf(spans.map(({ source }) => source)).map((card) => (
        <Fragment key={card.id}>
          {adapters.renderStatuteLink({
            type: "provision-expansion",
            citations: card.citations,
          })}
        </Fragment>
      )),
    );
  }
  return {
    anchorsByPieceId,
    drawnAnswerIds,
    provisionsByAnchorId,
    failures,
  };
};

/** Host navigation for the complete target set, including work-level/unavailable links. */
export type InstrumentProvisionRenderer = (
  targets: readonly InstrumentProvisionAnchorTarget[],
  children: ReactNode,
) => ReactElement;

export type PrepareDecisionTextPlacementsOptions = {
  adapters: Pick<
    DecisionReaderAdapters,
    "renderDecisionLink" | "renderStatuteLink"
  >;
  annotationAnchors: readonly AnnotationAnchorSource[];
  blocks: readonly Block[];
  citationAnchors: readonly CitationAnchorSource[];
  /** Citations the corpus could not resolve, marked so they still peek. */
  unresolvedCitationAnchors: readonly UnresolvedCitationAnchorSource[];
  provisionAnchors: readonly DecisionProvisionAnchor[];
  externalProvisionAnchors?:
    readonly ExternalDecisionProvisionAnchor[] | undefined;
  instrumentProvisions?:
    | {
        sources: readonly InstrumentProvisionAnchorSource[];
        render: InstrumentProvisionRenderer;
      }
    | undefined;
  statuteCitationAnchors: readonly DecisionStatuteCitationAnchor[];
};

/** Where one citation on a card sits, in its paragraph's rendered text. */
export type DecisionProvisionCitationRange = {
  citationId: string;
  end: number;
  start: number;
};

export type DecisionProvisionCard = ProvisionCardCitations & {
  /** Every citation the card stands for, on the same offset axis as a
   * reader selection anchored in the paragraph. */
  ranges: DecisionProvisionCitationRange[];
  startAnchorId: string;
};

/** Provision cards grouped by the paragraph whose text cites them. */
export const prepareDecisionProvisionCards = ({
  blocks,
  provisionAnchors,
}: Pick<
  PrepareDecisionTextPlacementsOptions,
  "blocks" | "provisionAnchors"
>): DecisionProvisionCard[] => {
  const placement = locateProvisionAnchors({
    blocks,
    provisions: provisionAnchors,
  });
  const cards: DecisionProvisionCard[] = [];
  for (const block of blocks) {
    if (!hasBlockInlines(block)) {
      continue;
    }
    const spans = (placement.anchorsByPieceId[block.id] ?? []).toSorted(
      (left, right) => left.start - right.start,
    );
    for (const card of provisionCardsOf(spans.map(({ source }) => source))) {
      const ranges: DecisionProvisionCitationRange[] = [];
      for (const { end, source, start } of spans) {
        if (card.citationIds.includes(source.id)) {
          ranges.push({ citationId: source.id, end, start });
        }
      }
      cards.push({ ...card, ranges, startAnchorId: block.anchorId });
    }
  }
  return cards;
};

export const prepareDecisionTextPlacements = ({
  adapters,
  annotationAnchors,
  blocks,
  citationAnchors,
  unresolvedCitationAnchors,
  provisionAnchors,
  externalProvisionAnchors = [],
  instrumentProvisions,
  statuteCitationAnchors,
}: PrepareDecisionTextPlacementsOptions): DecisionTextAnchorPlacements => {
  const provisionPlacement = locateProvisionAnchors({
    blocks,
    provisions: provisionAnchors,
  });
  const externalPlacement = locateProvisionAnchors({
    blocks,
    provisions: externalProvisionAnchors,
  });
  const instrumentPlacement =
    instrumentProvisions === undefined
      ? { anchorsByPieceId: {}, failures: [] }
      : locateInstrumentProvisionAnchors({
          blocks,
          provisions: instrumentProvisions.sources,
        });
  const placements = buildAnchorsByPieceId({
    adapters,
    annotations: annotationAnchors,
    blocks,
    citations: citationAnchors,
    unresolvedCitations: unresolvedCitationAnchors,
    provisionSpans: provisionPlacement.anchorsByPieceId,
    externalProvisionSpans: externalPlacement.anchorsByPieceId,
    instrumentProvisions:
      instrumentProvisions === undefined
        ? undefined
        : {
            spans: instrumentPlacement.anchorsByPieceId,
            render: instrumentProvisions.render,
          },
    statutes: statuteCitationAnchors,
  });
  return {
    anchorsByPieceId: placements.anchorsByPieceId,
    drawnAnswerIds: placements.drawnAnswerIds,
    provisionsByAnchorId: placements.provisionsByAnchorId,
    failures: [
      ...provisionPlacement.failures,
      ...externalPlacement.failures,
      ...instrumentPlacement.failures,
      ...placements.failures,
    ],
  };
};

const renderBlocksWithHoldingZone = ({
  activeMatchIndex,
  anchorsByPieceId,
  apparatusLabel,
  blocks,
  caption,
  dissent,
  footnotes,
  landingAnchorId,
  notesByAnchorId,
  rangesByPieceId,
  sectionMap,
  wrappedRuns,
}: {
  activeMatchIndex: number;
  anchorsByPieceId: Record<string, TextAnchor[]>;
  /** Other editions already have a disclosure around the entire part. */
  apparatusLabel: string | null;
  blocks: Block[];
  /** The caption the body opens with, where its blocks store it run on. */
  caption: DecisionCaption | null;
  /**
   * The separate opinion's byline and the block it is drawn above. Both or
   * neither: a byline with nobody to name, and names with no separate
   * opinion under them, are each nothing to draw.
   */
  dissent: { blockId: string; byline: ReactNode } | null;
  /** Note grouping for the whole decision, top matter included. */
  footnotes: FootnoteParts;
  landingAnchorId: string | undefined;
  notesByAnchorId: ReadonlyMap<string, ReactNode> | undefined;
  rangesByPieceId: Record<string, ReaderSearchMatchRange[]>;
  sectionMap?: Map<string, { cssVar: string; headingId: string }> | undefined;
  /** Line blocks of a hard-wrapped source, drawn as their paragraphs. */
  wrappedRuns: WrappedParagraphRuns;
}): ReactNode[] => {
  const result: ReactNode[] = [];

  // Publisher head matter (counsel appearances, syllabus, headnotes) folds
  // behind a disclosure: not the court's words, one click away rather than
  // gone.
  const apparatusIds =
    apparatusLabel === null ? new Set<string>() : apparatusBlockIds(blocks);

  const { headIds: footnoteHeadIds, backJumpAnchorByLastId } = footnotes;

  const captionBlockIds = new Set(
    caption?.blocks.map((captionBlock) => captionBlock.block.id),
  );
  const captionHeadId = caption?.blocks[0].block.id;

  // Group consecutive blocks by heading ID for continuous lines.
  // Same category but different heading = separate groups.
  type Group = {
    cssVar: string | null;
    headingId: string | null;
    blocks: [Block, ...Block[]];
  };

  const groups: Group[] = [];

  for (const block of blocks) {
    // Analysis may classify each caption line separately. Its section borders
    // must not split one consecutive run into several disclosure controls.
    const info = apparatusIds.has(block.id)
      ? null
      : (sectionMap?.get(block.anchorId) ?? null);
    const cssVar = info?.cssVar ?? null;
    const headingId = info?.headingId ?? null;
    const lastGroup = groups.at(-1);

    if (lastGroup?.headingId === headingId && lastGroup.cssVar === cssVar) {
      lastGroup.blocks.push(block);
      continue;
    }

    groups.push({ blocks: [block], cssVar, headingId });
  }

  for (const group of groups) {
    const hasPreviousGroup = result.length > 0;
    const borderStyle = group.cssVar
      ? {
          borderInlineStartColor: `color-mix(in srgb, var(${group.cssVar}) 25%, transparent)`,
        }
      : undefined;

    result.push(
      <div
        className={cn(
          "border-s-2 ps-3",
          !group.cssVar && "border-s-transparent",
          hasPreviousGroup && "mt-1.5",
        )}
        key={`section-${group.blocks[0].id}`}
        style={borderStyle}
      >
        {groupApparatusWrap(
          group.blocks,
          apparatusIds,
          apparatusLabel,
          (block) => {
            // Drawn inside the caption header or the run of an earlier block.
            if (
              (captionBlockIds.has(block.id) && block.id !== captionHeadId) ||
              wrappedRuns.continuationIds.has(block.id)
            ) {
              return null;
            }
            const run = wrappedRuns.byHeadId.get(block.id);
            const drawnBlocks =
              caption !== null && block.id === captionHeadId
                ? caption.blocks.map((captionBlock) => captionBlock.block)
                : (run?.blocks ?? [block]);
            // One renderer for every block: a footnote can carry any role,
            // holding included, so its grouping travels with it either way.
            const rendered = (() => {
              if (caption !== null && block.id === captionHeadId) {
                return (
                  <DecisionCaptionHeader
                    activeMatchIndex={activeMatchIndex}
                    anchorsByPieceId={anchorsByPieceId}
                    caption={caption}
                    key={block.id}
                    landingAnchorId={landingAnchorId}
                    rangesByPieceId={rangesByPieceId}
                  />
                );
              }
              if (run !== undefined) {
                return (
                  <WrappedParagraphRun
                    activeMatchIndex={activeMatchIndex}
                    anchorsByPieceId={anchorsByPieceId}
                    blocks={run.blocks}
                    key={block.id}
                    landingAnchorId={landingAnchorId}
                    rangesByPieceId={rangesByPieceId}
                    separators={run.separators}
                  />
                );
              }
              return (
                <BlockRenderer
                  activeMatchIndex={activeMatchIndex}
                  anchorsByPieceId={anchorsByPieceId}
                  block={block}
                  key={block.id}
                  landing={block.anchorId === landingAnchorId}
                  noteBackJumpTo={backJumpAnchorByLastId.get(block.id)}
                  noteHead={footnoteHeadIds.has(block.id)}
                  rangesByPieceId={rangesByPieceId}
                  variant="case-law"
                />
              );
            })();
            const body = isHoldingBlock(block) ? (
              <div className="font-[520]" key={block.id}>
                {rendered}
              </div>
            ) : (
              rendered
            );
            // The notes of every block drawn here follow it, in block order.
            const notes = drawnBlocks.flatMap(({ anchorId }) => {
              const note = notesByAnchorId?.get(anchorId);
              return note === undefined
                ? []
                : [<Fragment key={anchorId}>{note}</Fragment>];
            });
            const byline =
              dissent !== null && dissent.blockId === block.id
                ? dissent.byline
                : null;
            if (notes.length === 0 && byline === null) {
              return body;
            }
            return (
              <>
                {byline}
                {body}
                {notes}
              </>
            );
          },
        )}
      </div>,
    );
  }

  return result;
};

const NO_ANNOTATION_ANCHORS: readonly AnnotationAnchorSource[] = [];

/**
 * What a decision's stored text gives the page. Read by `DecisionText`
 * and handed to the page as a prop, so the React Compiler keeps it while the
 * page redraws: the link targets reach every block through a context.
 */
const storedDecisionBody = ({
  documentAst,
  fulltext,
  textFields,
}: Pick<ReaderDecision, "documentAst" | "fulltext" | "textFields">) => {
  const ast = parseDocumentAst(documentAst);
  const admittedBody = decisionBodyContent({ ast, fulltext, textFields });
  const renderedBlocks = decisionDrawnBlocks(admittedBody);
  return {
    admittedBody,
    ast,
    renderedBlocks,
    targets: documentTargets(renderedBlocks),
  };
};

const DecisionPage = ({
  renderAiHeadnotes,
  annotationAnchors = NO_ANNOTATION_ANCHORS,
  decision,
  decisionId,
  isHydrated,
  landingAnchorId,
  notesByAnchorId,
  expandProvisions = false,
  onAnnotationActivate,
  sectionMap,
  articleRef,
  placements,
  stored: { admittedBody, ast, renderedBlocks, targets },
}: DecisionTextProps & {
  stored: ReturnType<typeof storedDecisionBody>;
}) => {
  const messages = useReaderMessages();

  const addsPlaintext =
    admittedBody.supplementDiagnostic === null &&
    admittedBody.content.type === "fulltext" &&
    admittedBody.visibleBlocks.length > 0;
  const { primary, editions } = visibleDecisionParts(ast);
  const { topMatter, visibleBlocks } = admittedBody;
  // The document renders what the top matter did not take. Anchors still come
  // from every visible block, wherever it ends up drawn; note grouping and
  // the landing passage follow the order the page renders,
  // which is the top matter first.
  const bodyBlocks = primary.filter(
    (block) => !topMatter.liftedBlockIds.has(block.id),
  );
  const footnotes = footnoteParts(renderedBlocks);
  const caption = decisionCaption({
    blocks: bodyBlocks,
    country: decision.country,
  });
  const hydrated = isHydrated ?? false;
  const adapters = useReaderAdapters();

  // A separate opinion is bylined where the court's own text does not say
  // whose it is: the names come from the read, the place from the AST, and
  // the byline is drawn only where both are there.
  const dissenters = decision.judges.filter(
    (judge) => judge.role === "dissenting",
  );
  const dissentBlock = firstDissentBlock(bodyBlocks);
  const dissent =
    dissenters.length === 0 || dissentBlock === null
      ? null
      : {
          blockId: dissentBlock.id,
          byline: <DissentByline judges={dissenters} />,
        };

  const { anchorsByPieceId, provisionsByAnchorId } = placements;
  const topMatterAnnotations = hydrated
    ? annotationAnchors
    : NO_ANNOTATION_ANCHORS;
  const supplementAnswers = supplementAnswerPlacement({
    annotations: topMatterAnnotations,
    bodyDrawn: placements.drawnAnswerIds,
    topMatter,
  });

  // A block's note keeps its place in the tree whether the provision cards
  // above it are shown or not, so toggling them never remounts the note.
  const supplementsByAnchorId = new Map<string, ReactNode>();
  const supplementedAnchorIds = new Set(notesByAnchorId?.keys());
  if (expandProvisions) {
    for (const anchorId of provisionsByAnchorId.keys()) {
      supplementedAnchorIds.add(anchorId);
    }
  }
  for (const anchorId of supplementedAnchorIds) {
    supplementsByAnchorId.set(
      anchorId,
      <>
        {expandProvisions ? provisionsByAnchorId.get(anchorId) : null}
        {notesByAnchorId?.get(anchorId)}
      </>,
    );
  }

  const renderPart = (blocks: Block[], part: "primary" | "edition") =>
    renderBlocksWithHoldingZone({
      activeMatchIndex: NO_ACTIVE_MATCH,
      apparatusLabel:
        part === "primary" ? messages["caseLaw.reader.headMatter"] : null,
      anchorsByPieceId,
      blocks,
      caption: part === "primary" ? caption : null,
      dissent: part === "primary" ? dissent : null,
      footnotes,
      landingAnchorId,
      notesByAnchorId: supplementsByAnchorId,
      rangesByPieceId: NO_SEARCH_RANGES,
      sectionMap: part === "primary" ? sectionMap : undefined,
      wrappedRuns: wrappedParagraphRuns(part === "primary" ? primary : blocks),
    });

  // One return, so the attribution line cannot be forgotten on the branch
  // somebody adds next: it is required wherever a decision is rendered,
  // including the states where the text itself did not resolve.
  // A case number alone is not the decision's text: the page still says why
  // the rest is missing, under the line the court did print.
  const showsBlocks = addsPlaintext || !visibleBlocks.every(isCaseNumberLine);
  const body = ((): ReactElement => {
    if (showsBlocks) {
      return (
        <article
          className={cn(
            LEGAL_TEXT_CLASS_NAME,
            "text-card-foreground text-start",
          )}
          {...documentLanguageProps(decision.language)}
          ref={articleRef}
          style={{
            fontFamily: "var(--reader-body-font)",
            fontSize: "var(--reader-body-size)",
            lineHeight: "var(--reader-body-line-height)",
          }}
        >
          {hydrated && onAnnotationActivate !== undefined && (
            <div className="sr-only">
              {/* An answer drawn in the text is opened from its words. */}
              {annotationAnchors
                .filter(
                  (annotation) =>
                    !placements.drawnAnswerIds.has(annotation.id) &&
                    !supplementAnswers.drawn.has(annotation.id),
                )
                .map((annotation) => {
                  const label =
                    annotation.activationLabel ??
                    (annotation.kind === "comment"
                      ? messages["folio.comment"]
                      : messages["legalReader.annotations.highlight"]);
                  // Named by its own words, so marks of one kind differ; the
                  // words go in the name, never again as text in the article.
                  return (
                    <Button
                      aria-label={messages.openWithQuote(
                        label,
                        annotation.activationTitle ?? annotation.quote,
                      )}
                      key={annotation.id}
                      onClick={() => onAnnotationActivate(annotation.id)}
                    >
                      {label}
                    </Button>
                  );
                })}
            </div>
          )}
          <DecisionTopMatterSections
            activeMatchIndex={NO_ACTIVE_MATCH}
            renderAiHeadnotes={renderAiHeadnotes}
            anchorsByPieceId={anchorsByPieceId}
            decision={decision}
            courtSentences={decision.courtLegalSentences ?? NO_COURT_SENTENCES}
            annotationAnchors={topMatterAnnotations}
            answerPlacement={supplementAnswers}
            footnotes={footnotes}
            key={decisionId}
            notesByAnchorId={supplementsByAnchorId}
            rangesByPieceId={NO_SEARCH_RANGES}
            topMatter={topMatter}
          />
          {renderPart(bodyBlocks, "primary")}
          {editions.map(({ sourceRowId, blocks }) => {
            const landing = blocks.find(
              (block) => block.anchorId === landingAnchorId,
            );
            return (
              <ReaderDisclosure
                key={sourceRowId}
                label={[
                  messages["caseLaw.reader.otherEdition"],
                  sourceRowId.split("-").slice(1).join("_"),
                ]
                  .filter(Boolean)
                  .join(" · ")}
                landingAnchorId={landing?.anchorId}
              >
                {renderPart(blocks, "edition")}
              </ReaderDisclosure>
            );
          })}
          {addsPlaintext && (
            <FulltextFallback
              activeMatchIndex={NO_ACTIVE_MATCH}
              anchorsByPieceId={anchorsByPieceId}
              notesByAnchorId={supplementsByAnchorId}
              rangesByPieceId={NO_SEARCH_RANGES}
              paragraphs={admittedBody.fulltextBlocks}
            />
          )}
        </article>
      );
    }

    if (decision.fulltext) {
      return (
        <article
          className={cn(
            LEGAL_TEXT_CLASS_NAME,
            "text-card-foreground text-start",
          )}
          {...documentLanguageProps(decision.language)}
          ref={articleRef}
          style={{
            fontFamily: "var(--reader-body-font)",
            fontSize: "var(--reader-body-size)",
            lineHeight: "var(--reader-body-line-height)",
          }}
        >
          <DecisionTopMatterSections
            activeMatchIndex={NO_ACTIVE_MATCH}
            renderAiHeadnotes={renderAiHeadnotes}
            anchorsByPieceId={anchorsByPieceId}
            decision={decision}
            courtSentences={decision.courtLegalSentences ?? NO_COURT_SENTENCES}
            annotationAnchors={topMatterAnnotations}
            answerPlacement={supplementAnswers}
            footnotes={footnotes}
            key={decisionId}
            notesByAnchorId={supplementsByAnchorId}
            rangesByPieceId={NO_SEARCH_RANGES}
            topMatter={topMatter}
          />
          {bodyBlocks.length > 0 && renderPart(bodyBlocks, "primary")}
          <FulltextFallback
            activeMatchIndex={NO_ACTIVE_MATCH}
            anchorsByPieceId={anchorsByPieceId}
            notesByAnchorId={supplementsByAnchorId}
            rangesByPieceId={NO_SEARCH_RANGES}
            paragraphs={admittedBody.fulltextBlocks}
          />
        </article>
      );
    }

    // Never a bare empty pane: the read says whether the text failed, is
    // still coming, or was never offered, and the reader is told which. The
    // abstract and the legal sentence come from the decision record rather
    // than the document, so they survive a failed read and are what a lawyer
    // can still work from.
    return (
      <article
        className={cn(LEGAL_TEXT_CLASS_NAME, "text-card-foreground text-start")}
        {...documentLanguageProps(decision.language)}
        ref={articleRef}
        style={{
          fontFamily: "var(--reader-body-font)",
          fontSize: "var(--reader-body-size)",
          lineHeight: "var(--reader-body-line-height)",
        }}
      >
        <DecisionTopMatterSections
          activeMatchIndex={NO_ACTIVE_MATCH}
          renderAiHeadnotes={renderAiHeadnotes}
          anchorsByPieceId={anchorsByPieceId}
          decision={decision}
          courtSentences={decision.courtLegalSentences ?? NO_COURT_SENTENCES}
          annotationAnchors={topMatterAnnotations}
          answerPlacement={supplementAnswers}
          footnotes={footnotes}
          key={decisionId}
          notesByAnchorId={supplementsByAnchorId}
          rangesByPieceId={NO_SEARCH_RANGES}
          topMatter={topMatter}
        />
        {bodyBlocks.length > 0 && renderPart(bodyBlocks, "primary")}
        {adapters.renderBodyUnavailable({
          decisionId: decision.id,
          reason: missingBodyReason(decision),
        })}
      </article>
    );
  })();

  // A note whose paragraph the flow above did not draw (an anchor the text no
  // longer carries, or a document anchor on a decision that only resolved to
  // fulltext) follows the text rather than going with its anchor. Counted
  // over the blocks the page renders, top matter and fulltext paragraphs
  // included, so a note on a lifted headnote draws under it instead of at the
  // end.
  const drawnAnchorIds = new Set(renderedBlocks.map((block) => block.anchorId));
  const trailingNotes =
    notesByAnchorId === undefined
      ? []
      : [...notesByAnchorId].filter(
          ([anchorId]) => !drawnAnchorIds.has(anchorId),
        );

  // `reader-case-law` caps the measure: the decision and the attribution line
  // under it are read at a line length, not at the width of the pane.
  //
  // The publisher named here is the only host the court's own markup may link
  // to; every other link in the document renders as its own words. The
  // attribution URL is the sources registry's answer for this decision, and
  // the AST carries the publisher's own page and print URLs for it, so a
  // publisher serving its catalogue and its documents from sibling hosts
  // keeps its own links.
  return (
    <SourceLinkPolicyProvider
      urls={[
        decision.bodySource?.textSource === "collection"
          ? decision.bodySource.sourceUrl
          : decision.sourceAttributionUrl,
        ast?.source.webUrl,
        ast?.source.printUrl,
      ]}
    >
      <div className="reader-case-law">
        <ReaderDocumentTargets value={targets}>
          <AnswerActivationProvider activate={onAnnotationActivate}>
            {body}
          </AnswerActivationProvider>
        </ReaderDocumentTargets>
        {trailingNotes.map(([anchorId, note]) => (
          <Fragment key={anchorId}>{note}</Fragment>
        ))}
        <DecisionSourceAttribution decision={decision} />
      </div>
    </SourceLinkPolicyProvider>
  );
};

export const DecisionText = (props: DecisionTextProps) => (
  <DecisionPage {...props} stored={storedDecisionBody(props.decision)} />
);

const DissentByline = ({ judges }: { judges: ReaderDecision["judges"] }) => {
  const messages = useReaderMessages();
  return (
    <p
      className="reader-chrome text-muted-foreground mt-6 mb-2 text-xs"
      data-reader-chrome=""
    >
      {messages.dissentByline(judges.map((judge) => judge.name))}
    </p>
  );
};

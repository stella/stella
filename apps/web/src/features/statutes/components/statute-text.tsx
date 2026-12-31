import { useRef } from "react";
import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { buildAnnotationAnchors } from "@stll/decision-reader/annotation-anchors";
import type { AnnotationAnchorSource } from "@stll/decision-reader/annotation-anchors";
import {
  BlockRenderer,
  documentTargets,
  FulltextFallback,
  READER_BLOCK_CHROME_REVEAL_CLASS,
  ReaderDocumentTargets,
} from "@stll/decision-reader/document-ast-text";
import type {
  AnchorPresentation,
  TextAnchor,
} from "@stll/decision-reader/document-ast-text";
import { documentLanguageProps } from "@stll/decision-reader/document-language";
import {
  holdLanding,
  readerBlockByAnchor,
} from "@stll/decision-reader/reader-landing";
import { provisionHeadingLine } from "@stll/decision-reader/reader-outline";
import type { ProvisionHeadingLine } from "@stll/decision-reader/reader-outline";
import type { ReaderMarkRange } from "@stll/decision-reader/reader-search";
import { buildFulltextParagraphBlocks } from "@stll/legal-ast/case-law-reader";
import type { Block } from "@stll/legal-ast/document-ast";
import { provisionNumberAnchor } from "@stll/legal-ast/provision-wording";
import type { StatuteAnchorScheme } from "@stll/legal-ast/statute-anchor-scheme";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { LEGAL_TEXT_CLASS_NAME } from "@stll/ui/prose";
import { cn } from "@stll/ui/utils";

import { useInspectorView } from "@/components/inspector/use-inspector-view";
import { READER_BODY_STYLE } from "@/components/legal-reader/reader-text.pending";
import {
  STATUTE_MASTHEAD_CLASS_NAMES,
  STATUTE_TEXT_CLASS_NAME,
} from "@/features/statutes/components/statute-text.pending";
import { createProvisionViewTab } from "@/features/statutes/provision-inspector.logic";
import type { StatuteMasthead as StatuteMastheadData } from "@/features/statutes/statute-reader-blocks";

/**
 * What a provision's incoming citations are filed under: the work's own
 * identifier, which is what a statute knows itself by. Absent when the
 * document states none, in which case the reader offers no provision tab at
 * all: the tab is keyed by it.
 */
type StatuteCitationWork = {
  eli: string;
  jurisdiction: string;
};

type StatuteTextProps = {
  /** The reader's own marks and what colleagues shared. */
  annotationAnchors: readonly AnnotationAnchorSource[];
  /** Parsed blocks. The route owns the parse: it also builds the outline. */
  blocks: readonly Block[];
  citationWork: StatuteCitationWork | null;
  /** The consolidation on screen; a provision's history is read from it. */
  documentId: string;
  fulltext: string | null;
  language: string;
  /**
   * The rendered blocks the reader was sent to: a citation can name several
   * subdivisions (`odst. 1 a 2`). Each keeps a marker, and the text lands on
   * the first once it is shown.
   */
  landingAnchorIds?: readonly string[] | undefined;
  masthead: StatuteMastheadData | null;
  provisionCitationCounts: ReadonlyMap<string, number>;
  /** The publisher's scheme its anchors nest provision lists in. */
  statuteAnchors: StatuteAnchorScheme;
  statuteTitle: string;
  /** A Work with a single consolidation has no history to offer. */
  versionCount: number;
  versionValidFrom: string | null;
};

/**
 * The blocks the statute reader draws marks in: the parsed provisions, or
 * the plain text's paragraphs when the version has none. The marks are
 * placed among these and drawn over these, so the two cannot disagree.
 */
export const statuteAnnotationBlocks = (
  blocks: readonly Block[],
  fulltext: string | null,
): readonly Block[] => {
  if (blocks.length > 0) {
    return blocks;
  }
  return fulltext ? buildFulltextParagraphBlocks(fulltext) : [];
};

// The statutes reader carries no in-page find bar yet, so every block renders
// with an empty highlight set.
const NO_RANGES = {};
const NO_LANDING: readonly string[] = [];
const NO_ACTIVE_MATCH = -1;

/**
 * The act's own front matter. It carries an `id` so a deep link lands on it,
 * but no `data-anchor`: that attribute marks a block the renderer can lay
 * anchors over, and the masthead is lifted out of the block list, so a
 * highlight left here would have nowhere to be drawn.
 */
export const StatuteMasthead = ({
  masthead,
}: {
  masthead: StatuteMastheadData;
}) => (
  <header className={STATUTE_MASTHEAD_CLASS_NAMES.root} id={masthead.anchorId}>
    <p className={STATUTE_MASTHEAD_CLASS_NAMES.citation}>{masthead.citation}</p>
    <p className={STATUTE_MASTHEAD_CLASS_NAMES.instrument}>
      {masthead.instrument}
    </p>
    {masthead.issuer !== null && (
      <p className={STATUTE_MASTHEAD_CLASS_NAMES.issuer}>{masthead.issuer}</p>
    )}
    {masthead.date !== null && (
      <p className={STATUTE_MASTHEAD_CLASS_NAMES.date}>{masthead.date}</p>
    )}
    <h1 className={STATUTE_MASTHEAD_CLASS_NAMES.title}>{masthead.title}</h1>
  </header>
);

/**
 * Reading column for one consolidated statute version. Renders the same
 * `DocumentAst` blocks as the case-law viewer, so a provision's `anchorId`
 * is a stable deep-link target (`#<anchorId>`) that the router scrolls to.
 */
export const StatuteText = ({
  annotationAnchors,
  blocks,
  citationWork,
  documentId,
  fulltext,
  landingAnchorIds = NO_LANDING,
  language,
  masthead,
  provisionCitationCounts,
  statuteAnchors,
  statuteTitle,
  versionCount,
  versionValidFrom,
}: StatuteTextProps) => {
  const t = useTranslations();
  const { open } = useInspectorView();
  const articleRef = useRef<HTMLElement | null>(null);

  // The same arrival the decision reader makes: straight onto the block, held
  // there while the page around it settles.
  const [scrollAnchorId] = landingAnchorIds;
  useExternalSyncEffect(() => {
    const article = articleRef.current;
    if (article === null || scrollAnchorId === undefined) {
      return undefined;
    }
    const target = readerBlockByAnchor(article, scrollAnchorId);
    return target === null ? undefined : holdLanding({ article, target });
  }, [scrollAnchorId]);

  if (blocks.length > 0) {
    const anchorsByPieceId = buildAnnotationAnchors(
      annotationAnchors,
      statuteAnnotationBlocks(blocks, fulltext),
    );
    return (
      <article
        className={cn(LEGAL_TEXT_CLASS_NAME, STATUTE_TEXT_CLASS_NAME)}
        {...documentLanguageProps(language)}
        ref={articleRef}
        style={READER_BODY_STYLE}
      >
        {masthead !== null && <StatuteMasthead masthead={masthead} />}
        <ReaderDocumentTargets value={documentTargets(blocks)}>
          {blocks.map((block) => {
            // The unit case law cites and a drafting history is about: the
            // designation the heading states, wherever the publisher put it.
            const detailsAction = (provision: ProvisionHeadingLine) =>
              citationWork === null ? undefined : (
                <ProvisionDetailsAction
                  citationCount={provisionCitationCounts.get(block.anchorId)}
                  onOpen={() => {
                    open(
                      createProvisionViewTab({
                        anchorId: provisionNumberAnchor(
                          { blocks, scheme: statuteAnchors },
                          block.anchorId,
                        ),
                        wording: { type: "printed", anchorId: block.anchorId },
                        documentId,
                        eli: citationWork.eli,
                        jurisdiction: citationWork.jurisdiction,
                        provisionLabel: provision.text,
                        statuteTitle,
                        versionCount,
                        versionValidFrom,
                      }),
                    );
                  }}
                  provision={provision.text}
                />
              );

            return (
              <StatuteBlock
                anchorPresentation="document"
                anchorsByPieceId={anchorsByPieceId}
                block={block}
                key={block.id}
                landing={landingAnchorIds.includes(block.anchorId)}
                provisionAccessory={detailsAction}
                rangesByPieceId={NO_RANGES}
                statuteAnchors={statuteAnchors}
              />
            );
          })}
        </ReaderDocumentTargets>
      </article>
    );
  }

  if (fulltext) {
    const paragraphs = buildFulltextParagraphBlocks(fulltext);
    return (
      <article
        className={cn(LEGAL_TEXT_CLASS_NAME, STATUTE_TEXT_CLASS_NAME)}
        {...documentLanguageProps(language)}
        style={READER_BODY_STYLE}
      >
        <h1 className="mb-10 text-center text-xl font-semibold text-balance">
          {statuteTitle}
        </h1>
        <FulltextFallback
          activeMatchIndex={NO_ACTIVE_MATCH}
          anchorsByPieceId={buildAnnotationAnchors(
            annotationAnchors,
            paragraphs,
          )}
          rangesByPieceId={NO_RANGES}
          paragraphs={paragraphs}
        />
      </article>
    );
  }

  return (
    <div className="flex items-center justify-center py-16">
      <p className="text-muted-foreground text-sm">
        {t("statutes.emptyDocument")}
      </p>
    </div>
  );
};

type StatuteBlockProps = {
  /** A comparison cell is an excerpt: `embedded`. */
  anchorPresentation: AnchorPresentation;
  anchorsByPieceId?: Record<string, TextAnchor[]> | undefined;
  block: Block;
  landing?: boolean | undefined;
  /** What a provision heading offers beside its designation. */
  provisionAccessory?:
    ((provision: ProvisionHeadingLine) => ReactNode) | undefined;
  rangesByPieceId: Record<string, ReaderMarkRange[]>;
  statuteAnchors: StatuteAnchorScheme;
};

/**
 * One block as the statute reader prints it: a provision's designation on a
 * row of its own, the containers centred above it. The comparison renders
 * its cells through this too, so the two cannot set a statute differently.
 */
export const StatuteBlock = ({
  anchorPresentation,
  anchorsByPieceId,
  block,
  landing = false,
  provisionAccessory,
  rangesByPieceId,
  statuteAnchors,
}: StatuteBlockProps) => {
  // The unit case law cites and a drafting history is about: the
  // designation the heading states, wherever the publisher put it.
  const provision =
    block.type === "heading" ? provisionHeadingLine(block) : null;

  return (
    <BlockRenderer
      activeMatchIndex={NO_ACTIVE_MATCH}
      anchorPresentation={anchorPresentation}
      anchorsByPieceId={anchorsByPieceId}
      block={block}
      landing={landing}
      headingPresentation={
        provision === null
          ? undefined
          : {
              accessory: provisionAccessory?.(provision),
              designationLine: provision.index,
              type: "provision",
            }
      }
      noteBackJumpTo={
        anchorPresentation === "document" &&
        block.type === "paragraph" &&
        block.note?.type === "footnote"
          ? block.anchorId
          : undefined
      }
      rangesByPieceId={rangesByPieceId}
      statuteAnchors={statuteAnchors}
      variant="statute"
    />
  );
};

type ProvisionDetailsActionProps = {
  citationCount: number | undefined;
  onOpen: () => void;
  /** The heading's own text, so the control names the provision it opens. */
  provision: string;
};

/**
 * Opens the provision's inspector tab. The inspector docks beside the reader
 * on wide screens only, so the control is offered there only.
 */
const ProvisionDetailsAction = ({
  citationCount,
  onOpen,
  provision,
}: ProvisionDetailsActionProps) => {
  const t = useTranslations();

  return (
    // The wrapper carries what the heading asks of its chrome: the reader's
    // sans face at its own tracking, shown on wide panes and on screen only,
    // and revealed with the heading's ¶ by the same rule.
    <span
      className={cn(
        "reader-chrome hidden tracking-normal md:inline-flex print:hidden",
        READER_BLOCK_CHROME_REVEAL_CLASS,
      )}
    >
      {/* A quiet hairline action beside the heading, lighter than an
          outline button. */}
      <Button
        aria-label={t("statutes.provisionDetailsFor", { provision })}
        className="group/plain"
        onClick={onOpen}
        variant="plain"
      >
        <span className="border-border text-foreground group-hover/plain:bg-muted group-hover/plain:border-foreground-disabled inline-flex h-8 items-center rounded-sm border px-3 text-sm font-normal">
          <span>{t("common.details")}</span>
          {/* The count needs a wide pane; beside the designation in a narrow
              one there is room for the action's name only. */}
          {citationCount !== undefined && citationCount > 0 && (
            <span className="text-muted-foreground ms-2 hidden tabular-nums @lg/provision:inline">
              {t("caseLaw.citation.decisionCount", { count: citationCount })}
            </span>
          )}
        </span>
      </Button>
    </span>
  );
};

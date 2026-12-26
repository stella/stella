import { panic } from "better-result";

import { decisionOutlineFromBlocks } from "@stll/decision-reader/reader-outline";
import type { AnalysisHeading } from "@stll/legal-ast/analysis";
import { separateOpinionStartAnchorId } from "@stll/legal-ast/case-law-reader";
import {
  type Block,
  type DocumentAst,
  documentParts,
} from "@stll/legal-ast/document-ast";
import { outlineEntryText } from "@stll/ui/outline-rail";
import type { OutlineItem } from "@stll/ui/outline-rail";

import type { ReaderBreadcrumbModel } from "@/components/legal-reader/reader-breadcrumb-paths";
import type { ReaderBreadcrumbSegment } from "@/components/legal-reader/reader-breadcrumb.logic";
import { readerContents } from "@/components/legal-reader/reader-contents.logic";
import { selfAnchoredOutline } from "@/components/legal-reader/reader-outline.logic";
import type { ReaderOutline } from "@/components/legal-reader/reader-outline.logic";
import { analysisReaderOutline } from "@/features/case-law/components/case-viewer/analysis/reader-breadcrumb";
import {
  flattenAnalysisHeadings,
  getCategoryVar,
  getHeadingDisplayAnchorId,
} from "@/features/case-law/components/case-viewer/analysis/types";
import {
  decisionBenchSeats,
  dissentingJudges,
  portraitAttributions,
} from "@/features/case-law/decision-judges";
import type { DecisionJudge } from "@/features/case-law/decision-judges";

/** Headings as the contents rule reads them, each with the ones around it. */
const headingModel = (items: readonly OutlineItem[]): ReaderBreadcrumbModel => {
  const paths = new Map<string, readonly ReaderBreadcrumbSegment[]>();
  const headings: ReaderBreadcrumbSegment[] = [];
  let path: { level: number; segment: ReaderBreadcrumbSegment }[] = [];
  for (const item of items) {
    const segment = { anchorId: item.id, title: outlineEntryText(item) };
    path = [
      ...path.filter(({ level }) => level < item.level),
      { level: item.level, segment },
    ];
    headings.push(segment);
    paths.set(
      item.id,
      path.map((entry) => entry.segment),
    );
  }
  return { headings, paths };
};

type DecisionOutlineOptions = {
  /** The mark on a heading a model wrote. */
  ai: NonNullable<OutlineItem["ai"]>;
  /** The decision's primary text, as the reader shows it. */
  blocks: readonly Block[];
  /** The AI notes' headings while the notes are shown, else none. */
  tree: readonly AnalysisHeading[];
};

/**
 * The decision's contents: every heading the court printed, in its own words
 * and unmarked, and between them the AI notes' headings for the parts the
 * court gave none. An entry is named by the block it points at.
 */
export const decisionOutline = ({
  ai,
  blocks,
  tree,
}: DecisionOutlineOptions): ReaderOutline => {
  const printed = decisionOutlineFromBlocks(blocks);
  const { depths, rows, trails } = readerContents({
    analysis: analysisReaderOutline(tree),
    anchorOrder: blocks.map(({ anchorId }) => anchorId),
    headings: headingModel(printed),
  });
  const printedById = new Map(printed.map((item) => [item.id, item]));
  const writtenByAnchor = new Map<string, AnalysisHeading>();
  for (const heading of flattenAnalysisHeadings(tree)) {
    const anchorId = getHeadingDisplayAnchorId(heading);
    if (!writtenByAnchor.has(anchorId)) {
      writtenByAnchor.set(anchorId, heading);
    }
  }
  const levelOf = (anchorId: string): number => {
    const trail = trails.get(anchorId);
    return trail?.type === "analysis"
      ? trail.segments.length - 1
      : (depths.get(anchorId) ?? panic("Contents row has no depth"));
  };
  return selfAnchoredOutline(
    rows.map((row): OutlineItem => {
      const level = levelOf(row.anchorId);
      switch (row.type) {
        case "heading":
        case "headingWithAnalysis": {
          const item =
            printedById.get(row.anchorId) ??
            panic("Contents name a heading the decision lacks");
          return { ...item, level };
        }
        case "analysis": {
          const heading =
            writtenByAnchor.get(row.anchorId) ??
            panic("Contents name a section the analysis lacks");
          return {
            ai,
            color: getCategoryVar(heading.category),
            id: row.anchorId,
            label: row.title,
            level,
          };
        }
        default:
          row satisfies never;
          return panic("Unhandled contents row");
      }
    }),
  );
};

const SEPARATE_OPINION_ITEM_ID = "separate-opinion";

/** An analysis section follows the block where its heading is rendered. */
export const primaryDecisionOutline = (
  ast: DocumentAst | null,
  tree: readonly AnalysisHeading[] = [],
) => {
  const { primary, editions } = documentParts(ast ?? { blocks: [] });
  if (editions.length === 0 || tree.length === 0) {
    return { primary, tree };
  }
  const anchors = new Set(primary.map(({ anchorId }) => anchorId));
  const select = (nodes: readonly AnalysisHeading[]): AnalysisHeading[] =>
    nodes.flatMap((node) => {
      const children = select(node.children);
      return anchors.has(getHeadingDisplayAnchorId(node))
        ? [{ ...node, children }]
        : children;
    });
  return { primary, tree: select(tree) };
};

type WithSeparateOpinionOptions = {
  blocks: readonly Block[];
  /** Says where the portraits come from, given their sources. */
  formatPortraitCredit: (source: string) => string;
  judges: readonly DecisionJudge[];
  /** Names the entry's kind after the judges it names. */
  opinionLabel: string;
  outline: ReaderOutline;
  /** Where the browser fetches a portrait the read gave a path for. */
  portraitSrc: (path: string) => string;
};

/**
 * The rail with an entry for whoever wrote separately, where their opinions
 * start in the text. One entry whatever their number: the AST marks where the
 * separate opinions begin, not whose each one is, so a place per judge would
 * be a guess. Without both the people and the place the rail stays as it was.
 *
 * The entry takes its place in reading order, so the rail's list reads as the
 * decision does.
 */
export const withSeparateOpinion = ({
  blocks,
  formatPortraitCredit,
  judges,
  opinionLabel,
  outline,
  portraitSrc,
}: WithSeparateOpinionOptions): ReaderOutline => {
  const startAnchorId = separateOpinionStartAnchorId(blocks);
  const dissenters = dissentingJudges(judges);
  const writers = decisionBenchSeats(dissenters);
  if (startAnchorId === null || writers.length === 0) {
    return outline;
  }

  const positionByAnchor = new Map(
    blocks.map((block, index) => [block.anchorId, index]),
  );
  const start = positionByAnchor.get(startAnchorId) ?? blocks.length;
  const followingIndex = outline.items.findIndex((item) => {
    const anchorId = outline.anchorById.get(item.id);
    const position =
      anchorId === undefined ? undefined : positionByAnchor.get(anchorId);
    return position !== undefined && position > start;
  });
  const insertAt =
    followingIndex === -1 ? outline.items.length : followingIndex;

  const sources = portraitAttributions(dissenters);
  const entry: OutlineItem = {
    id: SEPARATE_OPINION_ITEM_ID,
    label: writers.map((writer) => writer.name).join(", "),
    level: 0,
    portraits: writers.map((writer) => ({
      image: writer.portrait === null ? null : portraitSrc(writer.portrait.url),
      name: writer.name,
    })),
    title: opinionLabel,
    ...(sources.length === 0
      ? {}
      : { portraitCredit: formatPortraitCredit(sources.join(", ")) }),
  };

  return {
    anchorById: new Map([
      ...outline.anchorById,
      [SEPARATE_OPINION_ITEM_ID, startAnchorId],
    ]),
    items: outline.items.toSpliced(insertAt, 0, entry),
  };
};

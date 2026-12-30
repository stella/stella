/**
 * The text a decision reader draws and anchors marks in: the publisher's
 * headnote and abstract, then the decision's body. One projection for every
 * reader of it, the reader that draws a mark and the server that places one
 * for an agent, so neither can find words the other does not show. Kept free
 * of rendering code, so a server can import it without the DOM.
 */
import { panic } from "better-result";

import {
  DECISION_TEXT_FIELD,
  type ReadDecisionTextFields,
  TEXT_FIELD_TYPE,
  type TextField,
} from "@stll/api-contract/case-law-text-field";
import {
  fulltextBlocksBelow,
  isFulltextParagraphIdentity,
  readerAnchorPiecesOf,
  visibleDecisionParts,
} from "@stll/legal-ast/case-law-reader";
import { isCaseNumberLine } from "@stll/legal-ast/case-number-line";
import {
  isHeadMatterBlock,
  parseDocumentAst,
  plainTextOf,
  startsDecisionBody,
} from "@stll/legal-ast/document-ast";
import type {
  Block,
  BLOCK_ROLES,
  DocumentAst,
  ParagraphBlock,
  PublisherSummaryRole,
} from "@stll/legal-ast/document-ast";
import { buildDocumentAstSearchPieces } from "@stll/legal-ast/document-search-pieces";
import { OBJECT_SIGN } from "@stll/legal-ast/inline";
import {
  SUPPLEMENT_PIECE_IDS,
  type SupplementField,
  supplementFieldOf,
} from "@stll/legal-ast/reader-text-fields";
import type { ReaderTextPiece } from "@stll/legal-ast/reader-text-quote";

/** What the projection reads of a decision, as the read route serves it. */
export type ReaderTextDecision = {
  documentAst: unknown;
  fulltext: string | null;
  textFields: ReadDecisionTextFields;
};

export type EditorialSupplementBlock = {
  end: number;
  start: number;
  text: string;
  type: "heading" | "paragraph";
};

export type AnchoredEditorialSupplementBlock = EditorialSupplementBlock & {
  id: string;
  anchorId: string;
};

/** An internal decision to retain the established reader output. */
export type SupplementDiagnostic = {
  type: "withheld";
  reason: "reservedHostIdentity" | "identityCollision";
} | null;

export const isReservedDecisionIdentity = (value: string): boolean =>
  isFulltextParagraphIdentity(value) || supplementFieldOf(value) !== undefined;

/** Container and selectable derived anchors share the actual render generator. */
export const renderedDecisionIdentities = (blocks: readonly Block[]) => ({
  ids: blocks.map(({ id }) => id),
  searchIds: buildDocumentAstSearchPieces(blocks).map(({ id }) => id),
  anchors: blocks.flatMap((block) => {
    const pieces = readerAnchorPiecesOf(block).map(({ anchorId }) => anchorId);
    // Inline pieces describe the container itself. Table cells are separate
    // rendered owners, including when a container has that same anchor.
    return block.type === "table"
      ? [block.anchorId, ...pieces]
      : [block.anchorId];
  }),
});

/** This guard can only withhold an addition; it never changes an existing identity. */
export const decisionSupplementDiagnostic = (
  host: readonly Block[],
  merged: readonly Block[],
): SupplementDiagnostic => {
  const original = renderedDecisionIdentities(host);
  if (
    [...original.ids, ...original.anchors, ...original.searchIds].some(
      isReservedDecisionIdentity,
    )
  ) {
    return { type: "withheld", reason: "reservedHostIdentity" };
  }
  const completed = renderedDecisionIdentities(merged);
  if (
    new Set(completed.ids).size !== completed.ids.length ||
    new Set(completed.anchors).size !== completed.anchors.length ||
    new Set(completed.searchIds).size !== completed.searchIds.length
  ) {
    return { type: "withheld", reason: "identityCollision" };
  }
  return null;
};

const EDITORIAL_BLOCK_BOUNDARY_RE =
  /(?<=[.!?])(?=\p{Lu})|(?<=[\p{Ll}])(?=\p{Lu})/gu;
const EXPLICIT_EDITORIAL_BLOCK_BREAK_RE = /\n[\t ]*\n+/gu;
const EDITORIAL_HEADING_MAX_CHARS = 120;
const TERMINAL_PUNCTUATION_RE = /[.!?][”’"']?$/u;

const editorialBlock = (
  source: string,
  rawStart: number,
  rawEnd: number,
): EditorialSupplementBlock | null => {
  const raw = source.slice(rawStart, rawEnd);
  const text = raw.trim();
  if (text === "") {
    return null;
  }
  const leadingWhitespace = raw.length - raw.trimStart().length;
  const start = rawStart + leadingWhitespace;
  const end = start + text.length;
  const type =
    text.length <= EDITORIAL_HEADING_MAX_CHARS &&
    !TERMINAL_PUNCTUATION_RE.test(text)
      ? "heading"
      : "paragraph";
  return { end, start, text, type };
};

/**
 * Render publisher-preserved blank lines as authoritative block boundaries.
 * The adjacency inference only supports rows projected before the CZ-US raw
 * replay path existed; remove it after those rows have been reprocessed.
 * Offsets remain on the untouched source string so reader search highlights
 * still land on the correct characters.
 */
export const editorialSupplementBlocks = (
  source: string,
): EditorialSupplementBlock[] => {
  const explicitBreaks = [
    ...source.matchAll(EXPLICIT_EDITORIAL_BLOCK_BREAK_RE),
  ];
  if (explicitBreaks.length > 0) {
    const explicitBlocks: EditorialSupplementBlock[] = [];
    let explicitStart = 0;
    for (const match of explicitBreaks) {
      const block = editorialBlock(source, explicitStart, match.index);
      if (block !== null) {
        explicitBlocks.push(block);
      }
      explicitStart = match.index + match[0].length;
    }
    const finalBlock = editorialBlock(source, explicitStart, source.length);
    if (finalBlock !== null) {
      explicitBlocks.push(finalBlock);
    }
    return explicitBlocks;
  }

  const boundaries: number[] = [];
  let start = 0;
  for (const match of source.matchAll(EDITORIAL_BLOCK_BOUNDARY_RE)) {
    const index = match.index;
    const previous = source[index - 1];
    const candidate = source.slice(start, index).trim();
    const candidateWords = candidate.split(/\s+/u);
    const lastCandidateWord = candidateWords.at(-1) ?? "";
    const sentenceBoundary = previous !== undefined && /[.!?]/u.test(previous);
    const headingBoundary =
      candidate.length <= EDITORIAL_HEADING_MAX_CHARS &&
      candidateWords.length >= 2 &&
      /^\p{Ll}{2,}$/u.test(lastCandidateWord) &&
      !TERMINAL_PUNCTUATION_RE.test(candidate);
    if (!sentenceBoundary && !headingBoundary) {
      continue;
    }
    boundaries.push(index);
    start = index;
  }

  const blocks: EditorialSupplementBlock[] = [];
  let blockStart = 0;
  for (const boundary of [...boundaries, source.length]) {
    const block = editorialBlock(source, blockStart, boundary);
    if (block !== null) {
      blocks.push(block);
    }
    blockStart = boundary;
  }
  return blocks;
};

/** Search-piece ids for publisher text the reader renders from a field. */
const anchoredEditorialSupplementBlocks = (
  pieceId: string,
  text: string,
): AnchoredEditorialSupplementBlock[] =>
  editorialSupplementBlocks(text).map((block) => {
    const anchorId = supplementBlockAnchorId(pieceId, block.start);
    return { ...block, id: anchorId, anchorId };
  });

/** The two named sections the reader opens a decision with. */
type TopMatterSection = "abstract" | "legalSentence";

/**
 * Which section each publisher-summary role opens the decision in.
 *
 * The roles are the AST package's own list, the one the API resolves a
 * result row's headnote over before it reads any metadata key: a parser that
 * marked the paragraph beats a copied-out field, because the text is the
 * publisher's own, in document order, and it keeps its block ids — so search
 * ranges, annotation anchors and permalinks go on working. The map is total
 * over that list, so a role added there cannot reach the reader without a
 * decision about where it belongs.
 */
const TOP_MATTER_SECTION_BY_ROLE = {
  headnotes: "legalSentence",
  summary: "abstract",
  syllabus: "abstract",
} as const satisfies Record<PublisherSummaryRole, TopMatterSection>;

type BlockRole = (typeof BLOCK_ROLES)[Block["type"]][number];

export const SECTION_BY_BLOCK_ROLE = {
  ...TOP_MATTER_SECTION_BY_ROLE,
  "decision-title": null,
  "section-heading": null,
  "publisher-heading": null,
  "case-number": null,
  "opening-formula": null,
  intro: null,
  history: null,
  argumentation: null,
  holding: null,
  dissent: null,
  closing: null,
  signature: null,
  quote: null,
  parties: null,
  "front-matter": null,
  apparatus: null,
  "publisher-note": null,
  counsel: null,
  panel: null,
  unknown: null,
  "related-proceedings": null,
  "metadata-table": null,
} as const satisfies Record<BlockRole, TopMatterSection | null>;

const SECTION_FIELDS = {
  legalSentence: [
    SUPPLEMENT_PIECE_IDS.legalSentence,
    SUPPLEMENT_PIECE_IDS.summary,
  ],
  abstract: [SUPPLEMENT_PIECE_IDS.abstract],
} as const satisfies Record<TopMatterSection, readonly SupplementField[]>;

export const decisionBlockTextPieces = (
  block: Block,
  topMatter: DecisionTopMatter,
): ReaderTextPiece[] => {
  const pieces = readerAnchorPiecesOf(block);
  const section = topMatter.sectionByBlock.get(block);
  return section === undefined
    ? pieces
    : pieces.map((piece) => ({
        ...piece,
        kind: { fields: SECTION_FIELDS[section] },
      }));
};

/** Where a section's text comes from: the document itself, or a field. */
export type TopMatterSource =
  | { type: "blocks"; blocks: ParagraphBlock[] }
  | {
      type: "text";
      pieceId: SupplementField;
      text: string;
      blocks: AnchoredEditorialSupplementBlock[];
    };

export type DecisionTopMatter = {
  /** Only primary paragraphs can stand in for a publisher field. */
  sectionByBlock: ReadonlyMap<Block, TopMatterSection>;
  abstract: TopMatterSource | null;
  legalSentence: TopMatterSource | null;
  /**
   * The blocks the top matter took out of the body. The document must not
   * render them a second time, and the apparatus disclosure below is left
   * with what is neither headnote nor abstract: counsel, and unnamed
   * publisher matter.
   */
  liftedBlockIds: ReadonlySet<string>;
};

/** A present field's text, or null when the publisher filed none. */
const decisionTextFieldText = (field: TextField): string | null => {
  switch (field.type) {
    case TEXT_FIELD_TYPE.ABSENT:
      return null;
    case TEXT_FIELD_TYPE.PRESENT:
      return field.text;
    default: {
      field satisfies never;
      return panic(`Unhandled decision text field: ${String(field)}`);
    }
  }
};

const textSource = (
  pieceId: SupplementField,
  field: TextField,
): TopMatterSource | null => {
  const text = decisionTextFieldText(field);
  return text === null
    ? null
    : {
        pieceId,
        text,
        type: "text",
        blocks: anchoredEditorialSupplementBlocks(pieceId, text),
      };
};

const publisherSection = (block: ParagraphBlock) =>
  block.role && isHeadMatterBlock(block)
    ? SECTION_BY_BLOCK_ROLE[block.role]
    : null;

const hasReadableWords = (block: ParagraphBlock) =>
  plainTextOf(block.inlines).replaceAll(OBJECT_SIGN, "").trim().length > 0;

/**
 * What the reader shows above the decision: the headnote it is cited by, and
 * the publisher's abstract of it.
 *
 * The sources, best first, are the ones the results table's headnote resolves
 * over, so a decision that shows a headnote in the table shows one here too.
 * Only marked paragraphs with visible text in the primary edition take
 * precedence over a field. Leading ones move above the body, later ones stay
 * in place.
 */
export const decisionTopMatter = ({
  primary,
  textFields,
}: {
  primary: readonly Block[];
  textFields: ReadDecisionTextFields;
}): DecisionTopMatter => {
  const sectionByBlock = new Map<Block, TopMatterSection>();
  const liftedBlockIds = new Set<string>();
  const leading: Record<TopMatterSection, ParagraphBlock[]> = {
    legalSentence: [],
    abstract: [],
  };
  let bodyStarted = false;
  for (const block of primary) {
    bodyStarted ||= startsDecisionBody(block);
    if (block.type !== "paragraph") {
      continue;
    }
    const section = publisherSection(block);
    if (section === null || !hasReadableWords(block)) {
      continue;
    }
    sectionByBlock.set(block, section);
    if (!bodyStarted) {
      leading[section].push(block);
      liftedBlockIds.add(block.id);
    }
  }
  const served = new Set(sectionByBlock.values());
  const sectionSource = (
    section: TopMatterSection,
    fallback: () => TopMatterSource | null,
  ): TopMatterSource | null => {
    const blocks = leading[section];
    if (blocks.length > 0) {
      return { type: "blocks", blocks };
    }
    return served.has(section) ? null : fallback();
  };
  const legalSentence = sectionSource(
    "legalSentence",
    () =>
      textSource(
        SUPPLEMENT_PIECE_IDS.legalSentence,
        textFields[DECISION_TEXT_FIELD.LEGAL_SENTENCE],
      ) ??
      textSource(
        SUPPLEMENT_PIECE_IDS.summary,
        textFields[DECISION_TEXT_FIELD.SUMMARY],
      ),
  );
  const abstract = sectionSource("abstract", () =>
    textSource(
      SUPPLEMENT_PIECE_IDS.abstract,
      textFields[DECISION_TEXT_FIELD.ABSTRACT],
    ),
  );

  return { abstract, legalSentence, liftedBlockIds, sectionByBlock };
};

/** One body projection for the detail response and the rendered reader. */
export const decisionBodyContent = ({
  ast,
  fulltext,
  textFields,
}: {
  ast: DocumentAst | null;
  fulltext: string | null;
  textFields: ReadDecisionTextFields;
}) => {
  const { primary, visibleBlocks } = visibleDecisionParts(ast);
  const topMatter = decisionTopMatter({ primary, textFields });
  const bodyBlocks = visibleBlocks.filter(
    (block) => !topMatter.liftedBlockIds.has(block.id),
  );
  return decisionBodyWithFulltext(
    {
      ast,
      visibleBlocks,
      topMatter,
      bodyBlocks,
      reservedBlocks: ast?.blocks ?? [],
    },
    fulltext,
  );
};

const generatedFieldBlocks = (topMatter: DecisionTopMatter): ParagraphBlock[] =>
  [topMatter.legalSentence, topMatter.abstract].flatMap((source) =>
    source?.type === "text"
      ? source.blocks.map((block) => ({
          id: block.id,
          anchorId: block.anchorId,
          type: "paragraph" as const,
          plainText: block.text,
          inlines: [{ type: "text" as const, text: block.text }],
        }))
      : [],
  );

const paragraphTextOf = (block: Block): string[] =>
  block.type === "paragraph"
    ? [block.plainText.replace(/\s+/gu, " ").trim()]
    : [];

/** Add plaintext only when its complete rendered identity set is disjoint. */
export const decisionBodyWithFulltext = (
  projection: {
    ast: DocumentAst | null;
    visibleBlocks: Block[];
    topMatter: DecisionTopMatter;
    bodyBlocks: Block[];
    reservedBlocks: Block[];
  },
  fulltext: string | null,
  additionalRead = false,
) => {
  const fulltextBlocks = fulltext
    ? fulltextBlocksBelow(projection.visibleBlocks, fulltext)
    : [];
  const baselineContent = (() => {
    const editionBlocks = new Set(
      projection.ast?.furtherEditions?.flatMap(({ blocks }) => blocks),
    );
    // Keep pictures in the drawing order even when the judgment needs plaintext.
    // Further editions never supply a field, so each of their blocks is body.
    if (
      projection.bodyBlocks.some(
        (block) =>
          !isCaseNumberLine(block) &&
          (block.type !== "paragraph" ||
            editionBlocks.has(block) ||
            publisherSection(block) === null ||
            hasReadableWords(block)),
      )
    ) {
      return { type: "ast" as const };
    }
    if (!additionalRead && projection.visibleBlocks.length === 0 && fulltext) {
      return { type: "fulltext" as const, text: fulltext };
    }
    return { type: "absent" as const };
  })();
  const baseline = {
    ...projection,
    content: baselineContent,
    fulltextBlocks: baselineContent.type === "fulltext" ? fulltextBlocks : [],
    supplementDiagnostic: null,
  };
  // MAIN already draws plaintext when no structured block is visible.
  if (baselineContent.type !== "absent" || !fulltext) {
    return baseline;
  }
  const fields = generatedFieldBlocks(projection.topMatter);
  // Plaintext that only repeats text the top matter or a host block already
  // shows adds no judgment text, so it must not become the body.
  const shownText = new Set(
    [...fields, ...projection.reservedBlocks].flatMap(paragraphTextOf),
  );
  if (
    fulltextBlocks.every((block) =>
      paragraphTextOf(block).every((text) => shownText.has(text)),
    )
  ) {
    return baseline;
  }
  const diagnostic = decisionSupplementDiagnostic(projection.reservedBlocks, [
    ...fields,
    ...projection.reservedBlocks,
    ...fulltextBlocks,
  ]);
  if (diagnostic !== null) {
    return { ...baseline, supplementDiagnostic: diagnostic };
  }
  return {
    ...projection,
    content: { type: "fulltext" as const, text: fulltext },
    fulltextBlocks,
    supplementDiagnostic: null,
  };
};

/** Actual field and block output for a proposed merged body. */
export const decisionRenderedBlocks = (
  projection: ReturnType<typeof decisionBodyContent>,
): Block[] => [
  ...generatedFieldBlocks(projection.topMatter),
  ...projection.reservedBlocks,
  ...projection.fulltextBlocks,
];

/** Every AST or plaintext block drawn below the reader's field supplements. */
export const decisionDrawnBlocks = ({
  topMatter,
  bodyBlocks,
  fulltextBlocks,
}: ReturnType<typeof decisionBodyContent>): Block[] => [
  ...topMatterBlocks(topMatter),
  ...bodyBlocks,
  ...fulltextBlocks,
];

/** The anchor a block of publisher field text is drawn and marked under. */
export const supplementBlockAnchorId = (
  pieceId: string,
  start: number,
): string => `${pieceId}:${String(start)}`;

/**
 * Every anchored run of text the decision reader draws marks in, in reading
 * order: the headnote and abstract where they come from a publisher field,
 * then the document's blocks, or its plain-text paragraphs when it has none.
 * Placement can only consider text included in this projection.
 */
export const decisionReaderTextPieces = (
  decision: ReaderTextDecision,
): ReaderTextPiece[] => {
  const ast = parseDocumentAst(decision.documentAst);
  return decisionBodyTextPieces(
    decisionBodyContent({
      ast,
      fulltext: decision.fulltext,
      textFields: decision.textFields,
    }),
  );
};

/** The same runs of a body already selected. */
export const decisionBodyTextPieces = ({
  fulltextBlocks,
  topMatter,
  visibleBlocks,
}: ReturnType<typeof decisionBodyContent>): ReaderTextPiece[] => {
  const supplements = [topMatter.legalSentence, topMatter.abstract].flatMap(
    (source) =>
      source?.type === "text"
        ? source.blocks.map((block) => ({
            kind: source.pieceId,
            anchorId: block.anchorId,
            text: block.text,
          }))
        : [],
  );
  return [
    ...supplements,
    // Existing saved selections use the publisher's original block order.
    ...visibleBlocks.flatMap((block) =>
      decisionBlockTextPieces(block, topMatter),
    ),
    ...fulltextBlocks.flatMap(readerAnchorPiecesOf),
  ];
};

/**
 * The blocks the top matter draws, in the order it draws them: the headnote,
 * then the abstract. Whatever counts positions — match numbering, note
 * grouping, the landing passage — reads the decision through this order
 * followed by the body, which is what the page actually shows.
 */
export const topMatterBlocks = (
  topMatter: Pick<DecisionTopMatter, "legalSentence" | "abstract">,
): ParagraphBlock[] =>
  [topMatter.legalSentence, topMatter.abstract].flatMap((source) =>
    source?.type === "blocks" ? source.blocks : [],
  );

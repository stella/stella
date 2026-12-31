// parser-output-unchanged: Recorded outputs retain identical letter spacing for sources keeping their versions.
// parser-output-unchanged: [case-law-citations] Replay preserves the derived citation stream across the spacing changes.
// parser-output-unchanged: [case-law-reviews] Replay preserves the derived review stream across the spacing changes.
// parser-output-unchanged: signed indices leave recorded decision fixtures unchanged and the law projection is opt-in.
// parser-output-unchanged: [case-law-citations] fixture citation text and offsets retain their rendered axis.
// parser-output-unchanged: adding the optional "holding" table role changes no existing parser output.
// parser-output-unchanged: [case-law-citations] adding the optional "holding" table role changes no citation extraction output.
// parser-output-unchanged: [case-law-citations] list traversal preserves citation order and numeric bounds.
import { panic } from "better-result";
/**
 * Canonical legal-document AST shared by legal corpus readers and parsers.
 *
 * Some structure deliberately does not live here. A quotation running over
 * several paragraphs is several adjacent `quote` paragraphs: adjacency is
 * the grouping, and no wrapper block exists for it. Scan provenance (a
 * page image, bounding boxes per block) is not part of the AST either; if
 * it is ever needed it belongs in a sidecar keyed by block id, so the text
 * axis stays independent of how a document was captured. And `number` is
 * the court's own citable paragraph number and nothing else — editorial
 * numbering and list counters stay inside the text, which is why there is
 * no list block.
 */
import * as v from "valibot";

// parser-output-unchanged: list operations retain element order, numeric bounds and predicate ordering.
// parser-output-unchanged: [case-law-citations] Registering the image marker check for JSON Schema export leaves citation extraction unchanged.
// parser-output-unchanged: Only BOE emits the new image marker. Registering its runtime check for schema export does not alter existing document blocks.
// parser-output-unchanged: [case-law-citations] the optional boundaries do not change citation extraction on existing blocks or scopes.
// parser-output-unchanged: [case-law-reviews] review derivation reads the same sections for every existing document.
// parser-output-unchanged: optional edition boundaries leave single-part documents unchanged.
// parser-output-unchanged: an annex is also resolved by its number in statute anchor resolution; no decision parser resolves anchors, so parser output is unchanged.
// parser-output-unchanged: statute anchor resolution reads an annex by its scheme's own names; no decision parser resolves anchors, so parser output is unchanged.
// parser-output-unchanged: [case-law-citations] an annex is resolved by its scheme's own names in statute anchor resolution only; citation extraction resolves no anchor.
// parser-output-unchanged: adds the opening-formula paragraph role to the vocabulary; only the Czech and Slovak readers that emit it change their output, and each carries its own parser version bump.
// parser-output-unchanged: persisted readers and ingestion writers accept head matter after the body and report late blocks; parsers emit the same output, and writers now store such an AST instead of refusing it.
// parser-output-unchanged: adds withUniqueBlockIdentities and re-keys repeated identities in the persisted reader. sk-us carries its parser version bump; main already gives sk-courts unique identities; every other enrolled fixture output repeats none (replay conformance asserts it).
// parser-output-unchanged: a heading may state from or until when its wording applies; no parser writes the field yet, and reading by number resolves anchors after parsing, so stored output is unchanged.
// parser-output-unchanged: [case-law-citations] the optional heading wording and its anchors are read from statutes only; citation extraction reads neither.
// parser-output-unchanged: [cz-uohs] the reader supplies fulltext and every block plainText directly; its stored footnote inlines and replay fixture fields are unchanged.
// parser-output-unchanged: [at-courts] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [at-vfgh] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [at-vwgh] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [at-bvwg] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [at-lvwg] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [at-asylgh] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [at-ubas] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [at-uvs] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [at-verg] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [at-umse] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [at-bks] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [cz-ns] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [cz-nss] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [cz-us] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [cz-regional] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [sk-courts] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [sk-us] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [at-findok] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [hu-bhgy] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [uk-fcl] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [pl-kis] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [pl-uokik] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [us-courtlistener] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: Guidance metadata is a new union branch; decision metadata keeps its fields and no parser writes the optional type.
// parser-output-unchanged: Statute anchor resolution (`resolveDocumentAnchor`, `resolveDocumentHeadingAnchor`) now reads the publisher's scheme; no decision parser or adapter calls either.
// parser-output-unchanged: a stored document may hold the statute text gap, an inline no decision parser writes; every other block is read as before.
// parser-output-unchanged: [case-law-citations] the gap is written for statutes only; citation extraction reads decisions, which refuse it.
import { pushEach } from "@stll/collections";
import {
  collapseSpacedLetters,
  type LetterSpacingOptions,
} from "@stll/text-normalize";

import type { AppliedAnchor } from "./applied-anchor.js";
import {
  DECISION_DOCUMENT_KIND,
  DOCUMENT_ISSUER_TYPES,
  GUIDANCE_KINDS,
} from "./document-kind.js";
import type { DocumentIssuer, GuidanceKind } from "./document-kind.js";
import {
  flattenInlineText,
  gaplessInlineSchema,
  hasInlineChildren,
  imagePlaceholderTextCheck,
  inlineSchema,
  isKnownInlineType,
  persistedInlineArraySchema,
  rawInlineTypes,
} from "./inline.js";
import type { Inline } from "./inline.js";
import {
  anchorEndsWithPath,
  annexDesignator,
  requestedAnnexDesignatorIn,
} from "./statute-anchor-scheme.js";
import type { StatuteBlocks } from "./statute-anchor-scheme.js";
import { normalizeWordHyphensInDecision } from "./word-hyphens.js";

export type {
  Inline,
  InlineBold,
  InlineCitation,
  InlineCitationPin,
  InlineCitationPinPart,
  InlineCitationTarget,
  InlineDecisionCitation,
  InlineItalic,
  InlineLegislationCitation,
  InlineLegislationTarget,
  InlineLineBreak,
  InlineLink,
  InlinePageAnchor,
  InlineSubscript,
  InlineSuperscript,
  InlineText,
  InlineTextGap,
  InlineUnderline,
  InlineWithChildren,
} from "./inline.js";
export { hasInlineChildren } from "./inline.js";

/**
 * Heading depth, one to six.
 *
 * A depth a document reaches has to be expressible: a level clamped away
 * turns a real container into a sibling of its parent.
 */
export type HeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;

/**
 * The role sets, one per block type, are the source of truth for the role
 * types, the strict schema a writer validates against, and the tolerant
 * persisted reader. A role added here reaches all three; a role added
 * anywhere else is a type error.
 */
export const HEADING_ROLES = [
  "decision-title",
  "section-heading",
  "publisher-heading",
] as const;

export type HeadingRole = (typeof HEADING_ROLES)[number];

/**
 * A provision a consolidation prints in wording that ends, or begins, with a
 * change already enacted: it reads so `until` the date, or `from` it. A null
 * date is one the publisher does not state.
 */
export type ProvisionWording = {
  type: "until" | "from";
  /** ISO day the change takes effect. */
  date: string | null;
};

export type HeadingBlock = {
  id: string;
  anchorId: string;
  type: "heading";
  level: HeadingLevel;
  role?: HeadingRole | undefined;
  wording?: ProvisionWording | undefined;
  inlines: Inline[];
  plainText: string;
};

export const PARAGRAPH_ROLES = [
  "case-number",
  /**
   * The formula a court decides under and the state it decides for, printed
   * beside the decision's title (`ČESKÁ REPUBLIKA`, `JMÉNEM REPUBLIKY`,
   * `V MENE SLOVENSKEJ REPUBLIKY`). The court's words as printed, neither
   * a heading nor the preamble's prose.
   */
  "opening-formula",
  "intro",
  "history",
  "argumentation",
  "holding",
  /**
   * A separate opinion disagreeing with the majority, printed after it. The
   * heading that opens one stays `section-heading`.
   */
  "dissent",
  "closing",
  "signature",
  /** A passage the decision reproduces from another text (block quotation). */
  "quote",
  /** The centered party block a published reporter opens with. */
  "parties",
  /** Other centered reporter front matter: docket line, argument and
   * decision dates. */
  "front-matter",
  /** Publisher-authored apparatus around the decision, of a kind the
   * finer roles below do not name. Not the court's own words —
   * readers may fold it away. */
  "apparatus",
  /** Publisher annotations printed after the decision, never head matter. */
  "publisher-note",
  /** The publisher's official summary of the decision, printed with it
   * but not part of it. */
  "syllabus",
  /** Publisher-written points of law drawn from the decision. */
  "headnotes",
  /** Any other publisher abstract of the decision. */
  "summary",
  /** Appearances of counsel and agents. */
  "counsel",
  /** The judges sitting, as a list. */
  "panel",
  /**
   * No role known. Also what a persisted reader assigns to a paragraph
   * whose stored role it does not recognise (see `tolerantRole`).
   */
  "unknown",
] as const;

export type ParagraphRole = (typeof PARAGRAPH_ROLES)[number];

/**
 * The publisher-authored roles a reader may fold away: everything around
 * the decision that the court did not write.
 *
 * `panel` and `counsel` are not among them. Participants are facts about
 * the decision, not publisher apparatus wrapped around it.
 */
export const APPARATUS_ROLES = [
  "apparatus",
  "syllabus",
  "headnotes",
  "summary",
] as const satisfies readonly ParagraphRole[];

export type ApparatusRole = (typeof APPARATUS_ROLES)[number];

/**
 * The apparatus roles that carry the publisher's own summary of the decision:
 * the text a reader recognises the case by. `apparatus` is unnamed publisher
 * matter and summarises nothing.
 *
 * One list, because two surfaces resolve over it and must not drift: the API
 * reads a decision's headnote from these paragraphs before it reads any
 * metadata key, and the reader opens a decision with them.
 */
export const PUBLISHER_SUMMARY_ROLES = [
  "headnotes",
  "syllabus",
  "summary",
] as const satisfies readonly ApparatusRole[];

export type PublisherSummaryRole = (typeof PUBLISHER_SUMMARY_ROLES)[number];

export type ParagraphNote = {
  type: "footnote";
  /** The note's mark as printed ("3", "[3]", "*"). */
  label: string;
  /**
   * Identity of the note this block is part of.
   *
   * A footnote that spans multiple blocks is several ADJACENT footnote
   * paragraphs or tables sharing one `noteId` and repeating the SAME
   * `label`; a reader shows the label once, on the first, and the return
   * arrow once, on the last. A footnote block with no `noteId` is complete
   * by itself.
   */
  noteId?: string | undefined;
};

/** Visual nesting of an enumerated paragraph. Its printed marker remains in
 * the inline text; this field preserves only the publisher's indentation. */
export type ParagraphListDepth = 1 | 2 | 3 | 4;

export type ParagraphBlock = {
  id: string;
  anchorId: string;
  type: "paragraph";
  role?: ParagraphRole | undefined;
  /**
   * Publisher-authored note metadata. Kept separate from `role`: notes can
   * occur in any positional section.
   */
  note?: ParagraphNote | undefined;
  listDepth?: ParagraphListDepth | undefined;
  /**
   * Paragraph number assigned by the publishing court, when the source
   * numbers its paragraphs (CJEU judgments, opinions and orders do).
   * Citations reference these numbers, so they are kept as structure
   * rather than as a prefix inside `plainText`.
   */
  number?: number | undefined;
  /**
   * The block type a stored row wrote that this reader does not declare.
   * The persisted reader keeps such a block as a paragraph of role
   * `unknown`, with its text and its identity, rather than dropping it (see
   * `persistedBlockSchema`); this names what it was written as, so a reparse
   * can be asked for by what it repairs. No parser writes it.
   */
  storedType?: string | undefined;
  inlines: Inline[];
  plainText: string;
};

/**
 * A stored block of a type this reader does not declare, as the persisted
 * reader keeps it: a body paragraph with no role, its text and its identity.
 */
export type UnreadBlock = ParagraphBlock & {
  role: "unknown";
  storedType: string;
};

export const isUnreadBlock = (block: Block): block is UnreadBlock =>
  block.type === "paragraph" && block.storedType !== undefined;

export type TableCell = {
  inlines: Inline[];
  plainText: string;
  /** Columns this cell spans. Absent when it spans one. */
  colSpan?: number | undefined;
  /** Rows this cell spans. Absent when it spans one. */
  rowSpan?: number | undefined;
  /** A header cell. Absent for a data cell. */
  header?: true | undefined;
};

export const TABLE_ROLES = [
  "related-proceedings",
  "metadata-table",
  "holding",
] as const;

export type TableRole = (typeof TABLE_ROLES)[number];

export type TableBlock = {
  id: string;
  anchorId: string;
  type: "table";
  role?: TableRole | undefined;
  /** Publisher-authored footnote membership, shared with adjacent note paragraphs. */
  note?: ParagraphNote | undefined;
  rows: TableCell[][];
  plainText: string;
};

/**
 * A figure the publisher printed with the document: a seal, a signature
 * scan, a diagram in the reasoning.
 *
 * `src` addresses the image in an asset store and is never the bytes
 * themselves — see `imageSrcSchema`. `plainText` is the alt text, so the
 * one field every text walker reads keeps working over an image without
 * knowing what an image is.
 */
export type ImageBlock = {
  id: string;
  anchorId: string;
  type: "image";
  src: string;
  alt?: string | undefined;
  width?: number | undefined;
  height?: number | undefined;
  plainText: string;
};

export type Block = HeadingBlock | ParagraphBlock | TableBlock | ImageBlock;

/** The blocks whose text is one inline run. */
export type InlineBlock = Extract<Block, { inlines: Inline[] }>;

/**
 * What a reader's mark on a table cell is anchored by: a cell has no anchor
 * of its own, so the table's block id and the cell's position stand in. The
 * reader renders by it and the server places marks by it, so both read it
 * from here.
 */
export const tableCellPieceId = ({
  blockId,
  columnIndex,
  rowIndex,
}: {
  blockId: string;
  columnIndex: number;
  rowIndex: number;
}): string => `table:${blockId}:${String(rowIndex)}:${String(columnIndex)}`;

/**
 * Whether a block kind carries one inline run, per kind. Total over
 * `Block["type"]`, so a kind added without an entry is a type error
 * rather than a block a text walker silently skips.
 */
const BLOCK_CARRIES_INLINES = {
  heading: true,
  paragraph: true,
  table: false,
  image: false,
} as const satisfies Record<Block["type"], boolean>;

export const hasBlockInlines = (block: Block): block is InlineBlock =>
  BLOCK_CARRIES_INLINES[block.type];

/**
 * Resolve an AST anchor stated without its structural parent path. Exact
 * anchors win; a tail alias is usable only when it identifies one block, and
 * an annex is also found by the number a citation gives it.
 * This lets a legal reference such as `cl_7` reach `prilohy-cl_7` without
 * guessing when several annexes repeat the same local designation. The tail
 * is whole segments of the publisher's scheme, never a substring.
 */
const resolveAnchorCandidate = <TBlock extends Block>(
  { blocks, scheme }: StatuteBlocks<TBlock>,
  requestedAnchorId: string,
): TBlock | null => {
  const exact = blocks.find(({ anchorId }) => anchorId === requestedAnchorId);
  if (exact !== undefined) {
    return exact;
  }

  const tails = blocks.filter((block) =>
    anchorEndsWithPath(scheme, {
      anchor: block.anchorId,
      tail: requestedAnchorId,
    }),
  );
  if (tails.length > 0) {
    return tails.length === 1 ? (tails[0] ?? null) : null;
  }
  return annexNamed({ blocks, scheme }, requestedAnchorId);
};

/**
 * The annex heading a caller's spelling names (`priloha_3`, `příloha č. 3`,
 * `annex 3` for e-Sbírka's `pril_3` or Slov-Lex's
 * `prilohy.priloha-priloha_c_3_k_…`), when exactly one heading carries that
 * designator. An annex is a provision a reader cites by its number, and no
 * publisher's anchor for it is one a caller can guess.
 */
const annexNamed = <TBlock extends Block>(
  { blocks, scheme }: StatuteBlocks<TBlock>,
  requestedAnchorId: string,
): TBlock | null => {
  const designator = requestedAnnexDesignatorIn(scheme, requestedAnchorId);
  if (designator === null) {
    return null;
  }
  const annexes = blocks.filter(
    (block) =>
      block.type === "heading" &&
      annexDesignator(scheme, block.anchorId) === designator,
  );
  return annexes.length === 1 ? (annexes[0] ?? null) : null;
};

export type { AppliedAnchor } from "./applied-anchor.js";

export const resolveDocumentAnchor = (
  statute: StatuteBlocks<Block>,
  requestedAnchorId: AppliedAnchor,
): Block | null => resolveAnchorCandidate(statute, requestedAnchorId);

export const resolveDocumentHeadingAnchor = (
  { blocks, scheme }: StatuteBlocks<Block>,
  requestedAnchorId: AppliedAnchor,
): HeadingBlock | null =>
  resolveAnchorCandidate(
    {
      blocks: blocks.filter(
        (block): block is HeadingBlock => block.type === "heading",
      ),
      scheme,
    },
    requestedAnchorId,
  );

/** The roles each block type may carry; total over `Block["type"]`. */
export const BLOCK_ROLES = {
  heading: HEADING_ROLES,
  paragraph: PARAGRAPH_ROLES,
  table: TABLE_ROLES,
  /** A figure is addressed and sized, never positioned by role. */
  image: [],
} as const satisfies Record<Block["type"], readonly string[]>;

export const isApparatusRole = (
  role: string | undefined,
): role is ApparatusRole =>
  role !== undefined && isMemberOf(APPARATUS_ROLES, role);

export type DocumentAstSource = {
  system: string;
  documentId: string;
  webUrl: string;
  printUrl: string;
};

/**
 * A decision's metadata.
 *
 * `type` is optional because every decision AST stored before guidance
 * metadata existed omits it, and no decision parser writes it: absence means
 * a decision. Writing it would change every stored decision's bytes and
 * replay the corpus for a field that only names the default.
 */
export type DecisionMetadata = {
  type?: typeof DECISION_DOCUMENT_KIND | undefined;
  caseNumber: string | null;
  ecli: string | null;
  court: string | null;
  decisionDate: string | null;
  decisionType: string | null;
  keywords: string[];
  statutes: string[];
};

/** The metadata of guidance: a text an issuer publishes that decides no case. */
export type GuidanceMetadata = {
  type: "guidance";
  kind: GuidanceKind;
  title: string;
  /** The issuer's own designation ("Guidelines 3/2025"), when it states one. */
  reference: string | null;
  /** ISO date the issuer adopted or published the text, when it states one. */
  issuedOn: string | null;
  issuer: DocumentIssuer;
};

export type DocumentAstMetadata = DecisionMetadata | GuidanceMetadata;

type EditionBlocks<T> = {
  /** The primary edition's blocks. */
  blocks: T[];
  furtherEditions?: { sourceRowId: string; blocks: T[] }[];
};

/**
 * A document read by any legal reader. A producer that only ever writes one
 * kind of metadata (every decision parser) narrows `TMetadata`, so its own
 * callers read decision fields without re-checking a union they cannot hold.
 */
export type DocumentAst<
  TMetadata extends DocumentAstMetadata = DocumentAstMetadata,
> = {
  version: 1;
  source: DocumentAstSource;
  metadata: TMetadata;
} & EditionBlocks<Block>;

/** The primary edition and the complete further editions in source order. */
export const documentParts = <T extends readonly unknown[]>({
  blocks,
  furtherEditions = [],
}: {
  blocks: T;
  furtherEditions?: readonly { sourceRowId: string; blocks: T }[];
}) => ({
  primary: blocks,
  editions: furtherEditions,
});

/** All blocks in reading order for document-wide identities and projections. */
export const allDocumentBlocks = <T>(ast: EditionBlocks<T>): T[] => {
  const { primary, editions } = documentParts(ast);
  return editions.length === 0
    ? primary
    : primary.concat(editions.flatMap((part) => part.blocks));
};

/** Preserve referential identity for fixed-point normalizers. */
export const mapChangedDocumentBlocks = <T extends DocumentAst>(
  ast: T,
  transform: (blocks: Block[]) => Block[],
): T => {
  const mapped = mapDocumentBlocks(ast, transform);
  const original = documentParts(ast);
  const unchanged =
    mapped.blocks === original.primary &&
    documentParts(mapped).editions.every(
      ({ blocks }, index) => blocks === original.editions.at(index)?.blocks,
    );
  return unchanged ? ast : { ...ast, ...mapped };
};

/** Apply the shared single-document text rule separately to each rendering. */
export const normalizeEditionHyphens = (ast: DocumentAst) =>
  mapChangedDocumentBlocks(
    ast,
    (blocks) =>
      normalizeWordHyphensInDecision({
        documentAst: {
          version: ast.version,
          source: ast.source,
          metadata: ast.metadata,
          blocks,
        },
      }).documentAst.blocks,
  );

/** Apply a block transformation to each edition independently. */
export const mapDocumentBlocks = <T, U, TRest>(
  ast: TRest & EditionBlocks<T>,
  mapBlocks: (blocks: T[]) => U[],
): Omit<TRest, keyof EditionBlocks<T>> & EditionBlocks<U> => {
  const { blocks, furtherEditions } = ast;
  const mapped = {
    blocks: mapBlocks(blocks),
    ...(furtherEditions && {
      furtherEditions: furtherEditions.map(
        ({ sourceRowId, blocks: editionBlocks }) => ({
          sourceRowId,
          blocks: mapBlocks(editionBlocks),
        }),
      ),
    }),
  };
  // Replacing fields in place preserves the serialized key order.
  const base: Omit<TRest, keyof EditionBlocks<T>> = ast;
  return { ...base, ...mapped };
};

/** Citation readers choose whole-document or per-edition access explicitly. */
export class CitationDocument<
  T extends EditionBlocks<Block> = EditionBlocks<Block>,
> {
  readonly #ast: T;

  constructor(ast: T) {
    this.#ast = ast;
  }

  allBlocks() {
    return allDocumentBlocks(this.#ast);
  }

  parts() {
    return documentParts(this.#ast);
  }

  mapBlocks(mapBlocks: (blocks: Block[]) => Block[]) {
    return mapDocumentBlocks(this.#ast, mapBlocks);
  }
}

export type DecisionDocumentAst = DocumentAst<DecisionMetadata>;

/**
 * Flatten `inlines` into the character sequence a renderer walks: text
 * nodes verbatim, a line break as a single "\n", every container's
 * children recursed into.
 *
 * This is the *raw* axis. Search highlight ranges, citation anchors and
 * annotation offsets all index it, because it is what a renderer emits
 * character for character. Nothing here may normalize, trim or collapse:
 * one character of drift moves every anchor after it.
 */
export const plainTextOf = (inlines: readonly Inline[]): string =>
  flattenInlineText(inlines, "rendered");

const PUBLISHED_READING = "published";

/**
 * Trailing spaces and tabs before a line break, which carry no meaning
 * in rendered text and would otherwise survive into the search text.
 * The lookbehind anchors the match at the run's first character.
 */
const SPACE_BEFORE_NEWLINE = /(?<![ \t])[ \t]+\n/gu;

/**
 * `inlines` reduced to the text that feeds search and AI reads: the raw
 * projection with numeric superscript indices delimited, no-break spaces
 * normalized, spaces before a line break
 * dropped, the ends trimmed, and letter-spaced runs collapsed so a
 * court's "R O Z S U D E K" is findable as "ROZSUDEK".
 *
 * This is deliberately NOT the axis offsets index — see `plainTextOf`.
 * The two are separate because they answer different questions: what a
 * reader sees at position N, versus what a search matches.
 *
 * Every parser and the AST wire format derive `plainText` from this one
 * function, so a stored value is always rebuildable from the `inlines`
 * stored beside it.
 */
export const projectPlainText = (
  inlines: readonly Inline[],
  reading?: LetterSpacingOptions["reading"],
  projection: "search" | "law" = "search",
): string => {
  const text = flattenInlineText(inlines, projection)
    .replaceAll("\u00a0", " ")
    .replace(SPACE_BEFORE_NEWLINE, "\n")
    .trim();
  return collapseSpacedLetters(text, reading);
};

// An omitted wire field always decodes with the original projection.
const wirePlainText = (inlines: readonly Inline[]) =>
  projectPlainText(inlines, PUBLISHED_READING);

type SavedText = { inlines: readonly Inline[]; plainText: string };

type BlockSpacingReading = {
  readonly reading: NonNullable<LetterSpacingOptions["reading"]>;
  readonly plainText: string;
};

const readBlockSpacing = ({
  inlines,
  plainText,
}: SavedText): BlockSpacingReading => {
  const published = wirePlainText(inlines);
  return published !== plainText && projectPlainText(inlines) === plainText
    ? { reading: "word-evidence", plainText }
    : { reading: PUBLISHED_READING, plainText: published };
};

/** A page draws a block many times; its saved text is read once. */
const blockReadings = new WeakMap<
  readonly Inline[],
  { saved: string; read: BlockSpacingReading }
>();

/**
 * The spacing a saved block or cell was read with, and its inlines read so.
 * Ties keep the published reading. Even identical plain text can have
 * different display gaps or acquire different joins around a note call.
 */
export const blockSpacingReading = (block: SavedText): BlockSpacingReading => {
  const known = blockReadings.get(block.inlines);
  if (known?.saved === block.plainText) {
    return known.read;
  }
  const read = readBlockSpacing(block);
  blockReadings.set(block.inlines, { saved: block.plainText, read });
  return read;
};

/**
 * A table cell on the wire, with the rebuildable `plainText` absent.
 */
export type WireTableCell = Omit<TableCell, "plainText"> & {
  plainText?: string | undefined;
};

/**
 * A block on the wire.
 *
 * Heading and paragraph text, a table cell's text, and an image's alt
 * text are rebuildable from the fields beside them, so they do not
 * travel. A table's own `plainText` spans the whole grid and no single
 * inline run produces it, so that one does.
 */
export type WireBlock =
  | (Omit<HeadingBlock, "plainText"> & { plainText?: string | undefined })
  | (Omit<ParagraphBlock, "plainText"> & { plainText?: string | undefined })
  | (Omit<ImageBlock, "plainText"> & { plainText?: string | undefined })
  | (Omit<TableBlock, "rows"> & { rows: WireTableCell[][] });

export type WireDocumentAst = Omit<DocumentAst, keyof EditionBlocks<Block>> &
  EditionBlocks<WireBlock>;

/** An image's text axis: its alt text, or nothing when it has none. */
const imagePlainText = (alt: string | undefined): string => alt ?? "";

const fillBlockPlainText = (block: WireBlock): Block => {
  switch (block.type) {
    case "heading": {
      return {
        ...block,
        plainText: block.plainText ?? wirePlainText(block.inlines),
      };
    }
    case "paragraph": {
      return {
        ...block,
        plainText: block.plainText ?? wirePlainText(block.inlines),
      };
    }
    case "image": {
      return {
        ...block,
        plainText: block.plainText ?? imagePlainText(block.alt),
      };
    }
    case "table": {
      return {
        ...block,
        rows: block.rows.map((row) =>
          row.map((cell) => ({
            ...cell,
            plainText: cell.plainText ?? wirePlainText(cell.inlines),
          })),
        ),
      };
    }
    default: {
      block satisfies never;
      return panic(`Unhandled block: ${String(block)}`);
    }
  }
};

/**
 * Cell separator within a row, and row separator within a table, for a
 * table block's own `plainText`.
 *
 * A tab rather than a visible delimiter: this string is what the corpus
 * index reads for a table, so a separator that is pure whitespace adds
 * no token of its own to the index.
 */
const TABLE_CELL_SEPARATOR = "\t";
const TABLE_ROW_SEPARATOR = "\n";

// Only script-bearing runs need rebuilding. Older rows can carry publisher
// spacing and wording beyond the fields that survive in the inline tree.
const carriesScript = (inline: Inline): boolean =>
  inline.type === "superscript" ||
  inline.type === "subscript" ||
  (hasInlineChildren(inline) && inline.children.some(carriesScript));

type TextRun = { inlines?: readonly Inline[] | undefined; plainText: string };
export type ScriptTextBlock = TextRun & {
  rows?: readonly (readonly TextRun[])[] | undefined;
};

export const projectBlockText = (
  block: ScriptTextBlock,
  projection: "law" | "index" | "read" | "rendered",
  transform?: (nodes: readonly Inline[]) => readonly Inline[] | undefined,
): string => {
  // A decision's saved wording and table separators anchor its quote offsets.
  if (projection === "read" && transform === undefined) {
    return block.plainText;
  }
  const runText = ({ inlines, plainText }: TextRun): string => {
    if (inlines === undefined) {
      return plainText;
    }
    if (projection === "rendered") {
      return plainTextOf(inlines).trim();
    }
    const converted = transform?.(inlines);
    const isRebuilt =
      converted !== undefined ||
      projection === "index" ||
      (projection === "law" && inlines.some(carriesScript));
    if (!isRebuilt) {
      return plainText;
    }
    const { reading } = blockSpacingReading({ inlines, plainText });
    return projectPlainText(
      converted ?? inlines,
      reading,
      projection === "law" ? "law" : "search",
    );
  };
  if (block.rows === undefined || block.rows.length === 0) {
    return runText(block);
  }
  let changed = projection !== "read";
  const rows = block.rows.map((row) =>
    row.map((cell) => {
      const text = runText(cell);
      changed ||= text !== cell.plainText;
      return text;
    }),
  );
  return changed
    ? rows
        .map((row) => row.join(TABLE_CELL_SEPARATOR))
        .join(TABLE_ROW_SEPARATOR)
    : block.plainText;
};

/**
 * Every `plainText` recomputed from the fields beside it.
 *
 * Applied once at the ingestion boundary, after text sanitization, which
 * is what makes dropping the rebuildable ones from a response lossless: a
 * stored value is by construction what `projectPlainText` yields, so a
 * reader rebuilds it exactly. Parsers need not agree on a normalization,
 * only on producing correct `inlines`.
 *
 * A table block's own `plainText` is not rebuildable from any single
 * inline run, so it still travels on the wire — but it is derived here
 * all the same, by joining the projected cells. Two reasons it cannot be
 * left as the parser wrote it: the corpus index reads this field for a
 * table, so a letter-spaced heading in a cell has to be collapsed here
 * too or it stops matching; and the cells beside it have just been
 * reprojected, so a parser-built join would describe the text they used
 * to hold.
 */
export const withProjectedPlainText = (ast: DocumentAst): DocumentAst =>
  mapDocumentBlocks(ast, (blocks) =>
    blocks.map((block): Block => {
      switch (block.type) {
        case "table": {
          const rows = block.rows.map((row) =>
            row.map((cell) => ({
              ...cell,
              plainText: projectPlainText(cell.inlines),
            })),
          );
          return {
            ...block,
            rows,
            plainText: rows
              .map((row) =>
                row.map((cell) => cell.plainText).join(TABLE_CELL_SEPARATOR),
              )
              .join(TABLE_ROW_SEPARATOR),
          };
        }
        case "image": {
          return { ...block, plainText: imagePlainText(block.alt) };
        }
        case "heading":
        case "paragraph": {
          return {
            ...block,
            plainText: projectPlainText(block.inlines),
          };
        }
        default: {
          block satisfies never;
          return panic(`Unhandled block: ${String(block)}`);
        }
      }
    }),
  );

/**
 * The same AST with every rebuildable `plainText` dropped.
 *
 * Sound only because `projectPlainText` and the alt text are the single
 * producers of those fields: a reader rebuilds exactly what a parser
 * wrote. `parseDocumentAst` is the other half and refills them, so the
 * parsed `DocumentAst` keeps `plainText` required and no consumer of a
 * parsed AST sees the omission.
 */
export const omitDerivablePlainText = (ast: DocumentAst): WireDocumentAst =>
  mapDocumentBlocks(ast, (blocks) =>
    blocks.map((block): WireBlock => {
      if (
        (block.type === "heading" || block.type === "paragraph") &&
        block.plainText !== wirePlainText(block.inlines)
      ) {
        return block;
      }
      switch (block.type) {
        case "heading":
        case "paragraph":
        case "image": {
          const { plainText: _derived, ...rest } = block;
          return rest;
        }
        case "table": {
          return {
            ...block,
            rows: block.rows.map((row) =>
              row.map(({ plainText, ...cell }) =>
                plainText === wirePlainText(cell.inlines)
                  ? cell
                  : { ...cell, plainText },
              ),
            ),
          };
        }
        default: {
          block satisfies never;
          return panic(`Unhandled block: ${String(block)}`);
        }
      }
    }),
  );

const inlineArraySchema = v.array(v.lazy(() => gaplessInlineSchema));

const HTTPS_PROTOCOL = "https:";

/**
 * An image address, and never image bytes.
 *
 * A `data:` URI inlines the payload: one scanned page is routinely
 * megabytes, and the AST is read, indexed, compressed and put in front of
 * a model as a whole, so those bytes would be paid for on every one of
 * those paths. Images belong in an asset store that the AST points at.
 * The same check rejects every other scheme, so an address is always one
 * a reader can fetch over TLS.
 */
const isHttpsUrl = (src: string): boolean =>
  URL.canParse(src) && new URL(src).protocol === HTTPS_PROTOCOL;

const imageSrcHttpsCheck = v.check(
  isHttpsUrl,
  "Image src must be an https URL",
);

const imageSrcSchema = v.pipe(v.string(), v.url(), imageSrcHttpsCheck);

/** A span of more than one cell. A span of one is the default, so it is
 * absent rather than written as 1. */
const cellSpanSchema = v.optional(
  v.pipe(v.number(), v.integer(), v.minValue(2)),
);

const imagePixelsSchema = v.optional(
  v.pipe(v.number(), v.integer(), v.minValue(1)),
);

/**
 * Every field of a block except `plainText`, declared once.
 *
 * The canonical schema and the wire schema are the same entries plus a
 * required or an optional `plainText`. Sharing the entries is what keeps
 * them from drifting: a field added to a block reaches both readers, so
 * it can never be validated on the way in and silently dropped on the
 * way out. `v.object` strips what it does not declare, which is exactly
 * how a duplicated wire schema loses a newly added field.
 */
const headingEntries = {
  id: v.string(),
  anchorId: v.string(),
  type: v.literal("heading"),
  level: v.picklist([1, 2, 3, 4, 5, 6]),
  role: v.optional(v.picklist(HEADING_ROLES)),
  wording: v.optional(
    v.strictObject({
      type: v.picklist(["until", "from"]),
      date: v.nullable(v.pipe(v.string(), v.isoDate())),
    }),
  ),
  inlines: inlineArraySchema,
};

const paragraphNoteSchema = v.variant("type", [
  v.object({
    type: v.literal("footnote"),
    label: v.string(),
    noteId: v.optional(v.string()),
  }),
]);

const paragraphNumberFinite = v.finite();

/**
 * Actions JSON Schema cannot express. A JSON number is always finite, and the
 * https rule reads the parsed URL; a converter publishes the remaining number
 * and URL string. The inline image marker also requires a matching text value.
 */
export const DOCUMENT_AST_RUNTIME_ONLY_ACTIONS = [
  paragraphNumberFinite,
  imageSrcHttpsCheck,
  imagePlaceholderTextCheck,
] as const;

const paragraphEntries = {
  id: v.string(),
  anchorId: v.string(),
  type: v.literal("paragraph"),
  role: v.optional(v.picklist(PARAGRAPH_ROLES)),
  note: v.optional(paragraphNoteSchema),
  listDepth: v.optional(v.picklist([1, 2, 3, 4])),
  number: v.optional(v.pipe(v.number(), paragraphNumberFinite)),
  storedType: v.optional(v.pipe(v.string(), v.nonEmpty())),
  inlines: inlineArraySchema,
};

const imageEntries = {
  id: v.string(),
  anchorId: v.string(),
  type: v.literal("image"),
  src: imageSrcSchema,
  alt: v.optional(v.string()),
  width: imagePixelsSchema,
  height: imagePixelsSchema,
};

const tableCellEntries = {
  inlines: inlineArraySchema,
  colSpan: cellSpanSchema,
  rowSpan: cellSpanSchema,
  header: v.optional(v.literal(true)),
};

/** Table fields except `rows`, whose cells differ between the two readers. */
const tableEntries = {
  id: v.string(),
  anchorId: v.string(),
  type: v.literal("table"),
  role: v.optional(v.picklist(TABLE_ROLES)),
  note: v.optional(paragraphNoteSchema),
  plainText: v.string(),
};

const blockSchemaOf = (
  inlines: v.GenericSchema<Inline[]>,
): v.GenericSchema<Block> => {
  const tableCellSchema: v.GenericSchema<TableCell> = v.object({
    ...tableCellEntries,
    inlines,
    plainText: v.string(),
  });
  return v.variant("type", [
    v.object({ ...headingEntries, inlines, plainText: v.string() }),
    v.object({ ...paragraphEntries, inlines, plainText: v.string() }),
    v.object({ ...imageEntries, plainText: v.string() }),
    v.object({ ...tableEntries, rows: v.array(v.array(tableCellSchema)) }),
  ]);
};

/** A block of a text that marks no missing words (`gaplessInlineSchema`). */
export const blockSchema = blockSchemaOf(inlineArraySchema);

/** A block of a stored document, whose text may mark missing words. */
const documentBlockSchema = blockSchemaOf(v.array(v.lazy(() => inlineSchema)));

const isMemberOf = <const TRoles extends readonly string[]>(
  roles: TRoles,
  role: string,
): role is TRoles[number] => roles.includes(role);

/**
 * A stored role the persisted reader does not recognise.
 *
 * `role` is the one closed set in a block that grows with every parser,
 * so a stored value this reader does not know is either a newer writer's
 * (a deployment in progress, a client bundle older than the API) or a row
 * written past the ingestion boundary. Either way it names a presentation
 * hint, not content: failing the whole document over it would take the
 * text down with the hint. The reader keeps the block and degrades the
 * role instead — to `fallback`, which for a paragraph is the declared
 * `unknown` and for the other block types is no role — while the
 * canonical `documentAstSchema` stays strict, so a writer still cannot
 * persist a role it does not declare. `persistedAstDegradations` reports
 * what was degraded so a stored row that needs repair is visible.
 */
const tolerantRole = <
  const TRoles extends readonly string[],
  TFallback extends TRoles[number] | undefined,
>(
  roles: TRoles,
  fallback: TFallback,
) =>
  v.optional(
    v.pipe(
      v.string(),
      v.transform((role): TRoles[number] | TFallback =>
        isMemberOf(roles, role) ? role : fallback,
      ),
    ),
  );

const wireTableCellSchema: v.GenericSchema<unknown, WireTableCell> = v.object({
  ...tableCellEntries,
  inlines: persistedInlineArraySchema,
  plainText: v.optional(v.string()),
});

/**
 * `blockSchema` with the rebuildable `plainText` fields made optional,
 * the roles read tolerantly (see `tolerantRole`) and the inline runs read
 * tolerantly (see `persistedInlineArraySchema`).
 */
const wireBlockSchema: v.GenericSchema<unknown, WireBlock> = v.variant("type", [
  v.object({
    ...headingEntries,
    inlines: persistedInlineArraySchema,
    role: tolerantRole(HEADING_ROLES, undefined),
    plainText: v.optional(v.string()),
  }),
  v.object({
    ...paragraphEntries,
    inlines: persistedInlineArraySchema,
    role: tolerantRole(PARAGRAPH_ROLES, "unknown"),
    plainText: v.optional(v.string()),
  }),
  v.object({ ...imageEntries, plainText: v.optional(v.string()) }),
  v.object({
    ...tableEntries,
    role: tolerantRole(TABLE_ROLES, undefined),
    rows: v.array(v.array(wireTableCellSchema)),
  }),
]);

// parser-output-unchanged: the persisted reader keeps an undeclared block it used to drop, and the optional `storedType` is written by no parser.
/** Field separators of an unread block's text, as a table's own text uses. */
const UNREAD_CELL_SEPARATOR = "\t";
const UNREAD_LINE_SEPARATOR = "\n";

/** Nested parts an unread block may hold its text in, read in this order. */
const UNREAD_NESTED_FIELDS = ["items", "children", "blocks"] as const;

/** String fields an unread block may hold its text in, read in this order. */
const UNREAD_STRING_FIELDS = ["plainText", "text", "body", "content"] as const;

/** How deep an unread block's nested parts are walked for their text. */
const UNREAD_MAX_DEPTH = 4;

const unreadPartShape = v.record(v.string(), v.unknown());

const unreadRowsShape = v.array(v.array(unreadPartShape));

/**
 * The text of a stored block this reader has no shape for, from the fields
 * every declared block keeps it in: an inline run, a grid of cells, nested
 * parts, then a plain string. What carries no text yields none; nothing is
 * guessed from other fields.
 */
const unreadText = (part: Record<string, unknown>, depth: number): string => {
  const inlines = v.safeParse(persistedInlineArraySchema, part["inlines"]);
  if (inlines.success && inlines.output.length > 0) {
    return wirePlainText(inlines.output);
  }
  const rows = v.safeParse(unreadRowsShape, part["rows"]);
  if (rows.success && rows.output.length > 0) {
    return rows.output
      .map((row) =>
        row
          .map((cell) => unreadText(cell, depth + 1))
          .join(UNREAD_CELL_SEPARATOR),
      )
      .join(UNREAD_LINE_SEPARATOR);
  }
  if (depth < UNREAD_MAX_DEPTH) {
    for (const field of UNREAD_NESTED_FIELDS) {
      const nested = v.safeParse(v.array(unreadPartShape), part[field]);
      if (nested.success && nested.output.length > 0) {
        return nested.output
          .map((child) => unreadText(child, depth + 1))
          .filter((text) => text !== "")
          .join(UNREAD_LINE_SEPARATOR);
      }
    }
  }
  for (const field of UNREAD_STRING_FIELDS) {
    const text = part[field];
    if (typeof text === "string" && text !== "") {
      return text;
    }
  }
  return "";
};

/**
 * A stored block of a type this reader does not declare, before its
 * identity is settled: a stored id or anchor may be absent, and only the
 * document knows the position that stands in for one.
 */
type UnreadBlockDraft = {
  kind: "unread";
  storedType: string;
  id: string | undefined;
  anchorId: string | undefined;
  text: string;
};

/**
 * A block read from storage. A block kind this reader does not declare is
 * kept as an `UnreadBlockDraft`, never dropped.
 *
 * Same doctrine as a role or an inline kind: a stored kind this reader does
 * not know is a newer writer's or a row written past the ingestion boundary,
 * and dropping it loses the decision's words. It is kept as a body paragraph
 * of role `unknown` with the text its declared fields carry, its identity and
 * its stored type name, and reported (`persistedAstDegradations`), so a
 * reparse repairs the row and no reader loses the text meanwhile.
 */
const persistedBlockSchema: v.GenericSchema<
  unknown,
  WireBlock | UnreadBlockDraft
> = v.union([
  wireBlockSchema,
  v.pipe(
    v.looseObject({
      type: v.pipe(
        v.string(),
        v.nonEmpty(),
        v.check((type) => !Object.hasOwn(BLOCK_ROLES, type)),
      ),
      id: v.optional(v.unknown()),
      anchorId: v.optional(v.unknown()),
    }),
    v.transform((block): UnreadBlockDraft => ({
      kind: "unread",
      storedType: block.type,
      id:
        typeof block.id === "string" && block.id !== "" ? block.id : undefined,
      anchorId:
        typeof block.anchorId === "string" && block.anchorId !== ""
          ? block.anchorId
          : undefined,
      text: unreadText(block, 0),
    })),
  ),
]);

/** The identity an unread block takes when its stored row names none. */
const unreadBlockIdentity = (index: number): string =>
  `unread-${String(index + 1)}`;

const unreadBlock = (draft: UnreadBlockDraft, index: number): UnreadBlock => {
  const id = draft.id ?? draft.anchorId ?? unreadBlockIdentity(index);
  const inlines: Inline[] =
    draft.text === "" ? [] : [{ type: "text", text: draft.text }];
  return {
    id,
    anchorId: draft.anchorId ?? id,
    type: "paragraph",
    role: "unknown",
    storedType: draft.storedType,
    inlines,
    plainText: wirePlainText(inlines),
  };
};

const isUnreadBlockDraft = (
  block: WireBlock | UnreadBlockDraft,
): block is UnreadBlockDraft => "kind" in block;

/** What the persisted reader could not read as written, per occurrence. */
export type PersistedAstDegradation =
  | {
      kind: "block-role";
      blockId: string | null;
      type: Block["type"];
      role: string;
    }
  | { kind: "block-type"; blockId: string | null; type: string }
  | { kind: "inline-type"; blockId: string | null; type: string }
  /** A block repeating an identity an earlier block holds; re-keyed. */
  | {
      kind: "block-identity";
      blockId: string | null;
      field: BlockIdentityField;
      value: string;
    }
  /** Head matter stored after the body started; served where it was written. */
  | { kind: "head-matter-order"; blockId: string };

const storedBlockShape = v.object({
  id: v.optional(v.string()),
  anchorId: v.optional(v.string()),
  type: v.string(),
  role: v.optional(v.string()),
  inlines: v.optional(v.unknown()),
  rows: v.optional(v.unknown()),
});

const storedRowsShape = v.array(v.array(v.object({ inlines: v.unknown() })));

const storedBlocksShape = v.object({
  blocks: v.array(v.unknown()),
  furtherEditions: v.exactOptional(
    v.array(
      v.object({ sourceRowId: v.string(), blocks: v.array(v.unknown()) }),
    ),
  ),
});

const isBlockType = (type: string): type is Block["type"] =>
  Object.hasOwn(BLOCK_ROLES, type);

/** Every raw inline `type` a block carries, in its inline run and, for a
 * table, in each cell's run. */
const blockInlineTypes = (block: {
  inlines?: unknown;
  rows?: unknown;
}): string[] => {
  const types = rawInlineTypes(block.inlines);
  const rows = v.safeParse(storedRowsShape, block.rows);
  if (!rows.success) {
    return types;
  }
  for (const row of rows.output) {
    for (const cell of row) {
      pushEach(types, rawInlineTypes(cell.inlines));
    }
  }
  return types;
};

/**
 * What a stored AST carries that the persisted reader degrades: a block
 * role it does not declare, a block kind it keeps as an unread paragraph
 * (`UnreadBlock`), an inline kind it collapses to text, a block identity it
 * re-keys because an earlier block holds it. None of them loses text.
 *
 * Reads the raw value, not the parsed AST, because parsing is where the
 * information is lost. A value that is not an AST at all reports nothing:
 * that failure is the parser's to raise.
 *
 * An unknown inline kind is reported once per block that carries it, not
 * once per occurrence: a stored row repeats a kind on every run, and the
 * report exists to name the row and the kind, not to count them.
 */
export const persistedAstDegradations = (
  raw: unknown,
): readonly PersistedAstDegradation[] => {
  const stored = v.safeParse(storedBlocksShape, raw);
  if (!stored.success) {
    return [];
  }
  const degradations: PersistedAstDegradation[] = [];
  const held = { id: new Set<string>(), anchorId: new Set<string>() };
  for (const candidate of allDocumentBlocks(stored.output)) {
    const parsed = v.safeParse(storedBlockShape, candidate);
    if (!parsed.success) {
      continue;
    }
    const { anchorId, id, role, type } = parsed.output;
    const blockId = id ?? null;
    const declared = isBlockType(type);
    if (!declared) {
      degradations.push({ kind: "block-type", blockId, type });
    }
    for (const [field, value] of [
      ["id", id],
      ["anchorId", anchorId],
    ] as const) {
      if (value === undefined) {
        continue;
      }
      if (held[field].has(value)) {
        degradations.push({ kind: "block-identity", blockId, field, value });
      }
      held[field].add(value);
    }
    if (
      declared &&
      role !== undefined &&
      !isMemberOf(BLOCK_ROLES[type], role)
    ) {
      degradations.push({ kind: "block-role", blockId, type, role });
    }
    const seen = new Set<string>();
    for (const inlineType of blockInlineTypes(parsed.output)) {
      if (isKnownInlineType(inlineType) || seen.has(inlineType)) {
        continue;
      }
      seen.add(inlineType);
      degradations.push({ kind: "inline-type", blockId, type: inlineType });
    }
  }
  return degradations;
};

const documentAstSourceSchema: v.GenericSchema<DocumentAstSource> = v.object({
  system: v.string(),
  documentId: v.string(),
  webUrl: v.string(),
  printUrl: v.string(),
});

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/u;

const decisionMetadataSchema: v.GenericSchema<DecisionMetadata> = v.object({
  type: v.optional(v.literal(DECISION_DOCUMENT_KIND)),
  caseNumber: v.nullable(v.string()),
  ecli: v.nullable(v.string()),
  court: v.nullable(v.string()),
  decisionDate: v.nullable(v.string()),
  decisionType: v.nullable(v.string()),
  keywords: v.array(v.string()),
  statutes: v.array(v.string()),
});

const guidanceMetadataSchema: v.GenericSchema<GuidanceMetadata> = v.object({
  type: v.literal("guidance"),
  kind: v.picklist(GUIDANCE_KINDS),
  title: v.pipe(v.string(), v.nonEmpty()),
  reference: v.nullable(v.pipe(v.string(), v.nonEmpty())),
  issuedOn: v.nullable(v.pipe(v.string(), v.regex(ISO_DATE))),
  issuer: v.object({
    type: v.picklist(DOCUMENT_ISSUER_TYPES),
    name: v.pipe(v.string(), v.nonEmpty()),
    jurisdiction: v.pipe(v.string(), v.nonEmpty()),
  }),
});

/**
 * Guidance first: its `type` is required, so a guidance object can never be
 * read as a decision whose `type` is merely absent.
 */
const documentAstMetadataSchema: v.GenericSchema<DocumentAstMetadata> = v.union(
  [guidanceMetadataSchema, decisionMetadataSchema],
);

const footnoteOf = (block: Block): ParagraphNote | null =>
  (block.type === "paragraph" || block.type === "table") &&
  block.note?.type === "footnote"
    ? block.note
    : null;

/**
 * Whether every run of adjacent footnote blocks sharing a `noteId`
 * repeats one label. The parts of one footnote are grouped by `noteId`
 * alone on read, so two notes written under one id with different labels
 * would render as one note with the second label lost; a writer must not
 * persist that.
 */
export const footnoteGroupsShareLabels = (
  blocks: readonly Block[],
): boolean => {
  let previous: ParagraphNote | null = null;
  for (const block of blocks) {
    const note = footnoteOf(block);
    if (
      note !== null &&
      previous !== null &&
      note.noteId !== undefined &&
      note.noteId === previous.noteId &&
      note.label !== previous.label
    ) {
      return false;
    }
    previous = note;
  }
  return true;
};

/** The two identities a block carries, each unique within its document. */
type BlockIdentityField = "id" | "anchorId";

type BlockIdentities = { id: string; anchorId: string };

/**
 * The blocks with every repeated `id` and `anchorId` given one of its own.
 *
 * The first block to carry a value keeps it, so a link to that value still
 * lands where it always did. Each later carrier gets the value with the
 * lowest `-<n>` suffix (from 2) that no block of the document holds, so a
 * re-keyed identity can never take one another block already has. Blocks
 * whose identities are already unique come back as the same objects.
 *
 * This is the one rule for both boundaries: a writer re-keys before the
 * canonical guard checks uniqueness, and the persisted reader re-keys a row
 * stored before that check existed, so a stored row reads exactly as a
 * re-parse would now write it.
 */
export const withUniqueBlockIdentities = <TBlock extends BlockIdentities>(
  blocks: readonly TBlock[],
): TBlock[] => {
  const held = {
    id: new Set(blocks.map(({ id }) => id)),
    anchorId: new Set(blocks.map(({ anchorId }) => anchorId)),
  } satisfies Record<BlockIdentityField, Set<string>>;
  const claimed = {
    id: new Set<string>(),
    anchorId: new Set<string>(),
  } satisfies Record<BlockIdentityField, Set<string>>;
  const nextSuffix = {
    id: new Map<string, number>(),
    anchorId: new Map<string, number>(),
  };
  const claim = (field: BlockIdentityField, value: string): string => {
    if (!claimed[field].has(value)) {
      claimed[field].add(value);
      return value;
    }
    let suffix = nextSuffix[field].get(value) ?? 2;
    while (held[field].has(`${value}-${String(suffix)}`)) {
      suffix += 1;
    }
    nextSuffix[field].set(value, suffix + 1);
    const fresh = `${value}-${String(suffix)}`;
    held[field].add(fresh);
    claimed[field].add(fresh);
    return fresh;
  };
  return blocks.map((block) => {
    const id = claim("id", block.id);
    const anchorId = claim("anchorId", block.anchorId);
    return id === block.id && anchorId === block.anchorId
      ? block
      : { ...block, id, anchorId };
  });
};

/** Block and anchor identities address one location each within a document. */
const hasUniqueBlockIdentities = (blocks: readonly Block[]): boolean => {
  const ids = new Set<string>();
  const anchors = new Set<string>();
  for (const { anchorId, id } of blocks) {
    if (ids.has(id) || anchors.has(anchorId)) {
      return false;
    }
    ids.add(id);
    anchors.add(anchorId);
  }
  return true;
};

/** Every paragraph role explicitly declares whether it starts the decision body. */
const PARAGRAPH_STARTS_BODY = {
  "case-number": false,
  "opening-formula": false,
  intro: false,
  history: false,
  argumentation: true,
  holding: true,
  dissent: true,
  closing: true,
  signature: true,
  quote: true,
  parties: false,
  "front-matter": false,
  apparatus: false,
  "publisher-note": true,
  syllabus: false,
  headnotes: false,
  summary: false,
  counsel: false,
  panel: false,
  unknown: true,
} as const satisfies Record<ParagraphRole, boolean>;

const HEADING_STARTS_BODY = {
  "decision-title": false,
  "section-heading": true,
  "publisher-heading": false,
} as const satisfies Record<HeadingRole, boolean>;

const TABLE_STARTS_BODY = {
  "related-proceedings": false,
  "metadata-table": false,
  holding: true,
} as const satisfies Record<TableRole, boolean>;

/** Shared positional boundary for parsers and persisted-reader validation. */
export const startsDecisionBody = (block: Block): boolean => {
  if (footnoteOf(block) !== null) {
    return false;
  }
  switch (block.type) {
    case "paragraph":
      return block.role === undefined || PARAGRAPH_STARTS_BODY[block.role];
    case "heading":
      return block.role === undefined || HEADING_STARTS_BODY[block.role];
    case "table":
      return block.role === undefined || TABLE_STARTS_BODY[block.role];
    case "image":
      return false;
    default:
      block satisfies never;
      return panic(`Unhandled block type: ${String(block)}`);
  }
};

/** The publisher blocks validated and folded as one head-matter region. */
export const isHeadMatterBlock = (block: Block): boolean =>
  (block.type === "paragraph" &&
    block.note === undefined &&
    isApparatusRole(block.role)) ||
  (block.type === "heading" && block.role === "publisher-heading");

const furtherEditionsSchema = <T extends v.GenericSchema>(block: T) =>
  v.exactOptional(
    v.pipe(
      v.array(
        v.object({
          sourceRowId: v.pipe(v.string(), v.nonEmpty()),
          blocks: v.pipe(v.array(block), v.nonEmpty()),
        }),
      ),
      v.nonEmpty(),
    ),
  );

type PartSource = EditionBlocks<Block>;

const validEditionRows = <T>(ast: EditionBlocks<T>) => {
  const { primary, editions } = documentParts(ast);
  return (
    editions.length === 0 ||
    (primary.length > 0 &&
      new Set(editions.map(({ sourceRowId }) => sourceRowId)).size ===
        editions.length)
  );
};

/** Head-matter blocks placed after the body started, in document order. */
const lateHeadMatter = (blocks: readonly Block[]): Block[] => {
  const late: Block[] = [];
  let bodyStarted = false;
  for (const block of blocks) {
    if (footnoteOf(block) !== null) {
      continue;
    }
    if (bodyStarted && isHeadMatterBlock(block)) {
      late.push(block);
    }
    bodyStarted ||= startsDecisionBody(block);
  }
  return late;
};

/** Publisher head matter may precede, but never interrupt or follow, the body.
 * Notes retain their own placement and are never a head-matter region. */
export const headMatterPrecedesBody = (blocks: readonly Block[]): boolean =>
  lateHeadMatter(blocks).length === 0;

/**
 * Rows stored before writers enforced the head-matter order keep their
 * blocks where they were written: the reader serves them and reports each
 * late block, and a reparse with the current parser repairs the row.
 */
const misplacedHeadMatter = (ast: PartSource) => {
  const { primary, editions } = documentParts(ast);
  return lateHeadMatter(primary).concat(
    editions.flatMap((part) => lateHeadMatter(part.blocks)),
  );
};

export const headMatterOrderDegradations = (
  ast: PartSource,
): PersistedAstDegradation[] =>
  misplacedHeadMatter(ast).map((block) => ({
    kind: "head-matter-order",
    blockId: block.id,
  }));

const HEAD_MATTER_ORDER_MESSAGE = "Head matter must precede the decision body";

const headMatterOrderCheck = v.check(
  (ast: DocumentAst) => misplacedHeadMatter(ast).length === 0,
  HEAD_MATTER_ORDER_MESSAGE,
);

/** The writer contract without the head-matter order rule, which rows written
 * before that rule existed may break while every other rule still holds. */
export const documentAstAnyOrderSchema: v.GenericSchema<DocumentAst> = v.pipe(
  v.object({
    version: v.literal(1),
    source: documentAstSourceSchema,
    metadata: documentAstMetadataSchema,
    blocks: v.array(documentBlockSchema),
    furtherEditions: furtherEditionsSchema(documentBlockSchema),
  }),
  v.check(
    (ast) => validEditionRows(ast),
    "Further editions require a primary edition and unique source row ids",
  ),
  v.check((ast) => {
    const { primary, editions } = documentParts(ast);
    return (
      footnoteGroupsShareLabels(primary) &&
      editions.every(({ blocks }) => footnoteGroupsShareLabels(blocks))
    );
  }, "Adjacent footnote blocks sharing a noteId must repeat one label"),
  v.check(
    (ast) => hasUniqueBlockIdentities(allDocumentBlocks(ast)),
    "Block ids and anchorIds must be unique",
  ),
);

export const documentAstSchema: v.GenericSchema<DocumentAst> = v.pipe(
  documentAstAnyOrderSchema,
  headMatterOrderCheck,
);

const emptyDocumentAstSource = () =>
  ({
    system: "",
    documentId: "",
    webUrl: "",
    printUrl: "",
  }) satisfies DocumentAstSource;

const emptyDocumentAstMetadata = () =>
  ({
    caseNumber: null,
    ecli: null,
    court: null,
    decisionDate: null,
    decisionType: null,
    keywords: [],
    statutes: [],
  }) satisfies DocumentAstMetadata;

const persistedDocumentAstWireSchema = v.object({
  version: v.literal(1),
  source: v.optional(documentAstSourceSchema),
  metadata: v.optional(documentAstMetadataSchema),
  blocks: v.array(persistedBlockSchema),
  furtherEditions: furtherEditionsSchema(persistedBlockSchema),
});

/**
 * Persisted version-1 ASTs predate required source and metadata fields.
 * Normalize those sparse historical rows at the storage boundary while
 * keeping the canonical runtime guard sound.
 *
 * A block whose rebuildable `plainText` the sender dropped is refilled
 * here from the fields beside it, so the parsed `DocumentAst` keeps
 * `plainText` required and no consumer of a parsed AST can observe the
 * omission.
 *
 * Rows written before block identities were checked can repeat one (a
 * title set over two lines, each read as the title heading). Failing the
 * document over that would take its text down with a duplicated link
 * target, so the reader re-keys the repeats by the rule writers apply
 * (`withUniqueBlockIdentities`) and reports each one.
 *
 * Block order is never a reason to refuse a stored row: rows written before
 * an ordering rule existed would lose their text on read. The reader reports
 * misplaced head matter (`headMatterOrderDegradations`).
 */
export const persistedDocumentAstSchema: v.GenericSchema<unknown, DocumentAst> =
  v.pipe(
    persistedDocumentAstWireSchema,
    v.transform(({ metadata, source, version, ...parts }): DocumentAst => {
      let nextIndex = 0;
      const decoded = mapDocumentBlocks(parts, (blocks) =>
        blocks.map((block) => {
          const index = nextIndex++;
          return isUnreadBlockDraft(block)
            ? unreadBlock(block, index)
            : fillBlockPlainText(block);
        }),
      );
      return {
        version,
        source: source ?? emptyDocumentAstSource(),
        metadata: metadata ?? emptyDocumentAstMetadata(),
        ...decoded,
        blocks:
          decoded.furtherEditions === undefined
            ? withUniqueBlockIdentities(decoded.blocks)
            : decoded.blocks,
      };
    }),
    v.check(
      (ast) => validEditionRows(ast),
      "Further editions require a primary edition and unique source row ids",
    ),
    v.check(
      (ast) => hasUniqueBlockIdentities(allDocumentBlocks(ast)),
      "Block ids and anchorIds must be unique",
    ),
  );

export const isDocumentAst = (val: unknown): val is DocumentAst =>
  v.is(documentAstSchema, val);

/** A writer-valid AST whose head matter may follow the body. */
export const isDocumentAstInAnyBlockOrder = (
  val: unknown,
): val is DocumentAst => v.is(documentAstAnyOrderSchema, val);

export const parseDocumentAst = (raw: unknown): DocumentAst | null => {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      const result = v.safeParse(persistedDocumentAstSchema, parsed);
      return result.success ? result.output : null;
    } catch {
      return null;
    }
  }
  const result = v.safeParse(persistedDocumentAstSchema, raw);
  return result.success ? result.output : null;
};

export const getDocumentAstMetadata = (
  raw: unknown,
): DocumentAstMetadata | null => {
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  const result = v.safeParse(persistedDocumentAstWireSchema, value);
  return result.success ? (result.output.metadata ?? null) : null;
};

export const parseUsableDocumentAst = (raw: unknown): DocumentAst | null => {
  const ast = parseDocumentAst(raw);
  return ast !== null && ast.blocks.length > 0 ? ast : null;
};

// parser-output-unchanged: the stored reader combines existing checks without changing the parser schema.
// parser-output-unchanged: [case-law-citations] the new guard does not change citation extraction or its inputs.
/** A stored tree must have content and satisfy every rule except block order. */
export const hasReadableAst = (val: unknown): val is DocumentAst =>
  isDocumentAstInAnyBlockOrder(val) && val.blocks.length > 0;

/** For parser output, including the head-matter order requirement. */
export const hasUsableAst = (val: unknown): val is DocumentAst =>
  isDocumentAst(val) && val.blocks.length > 0;

import {
  parseProvisionDesignation,
  provisionHeadingLine,
  statuteOutlineFromHeadings,
} from "@stll/decision-reader/reader-outline";
import { withInferredCzechSignatureRoles } from "@stll/legal-ast/czech-document-roles";
import {
  hasInlineChildren,
  resolveDocumentAnchor,
} from "@stll/legal-ast/document-ast";
import type {
  Block,
  HeadingBlock,
  HeadingLevel,
  Inline,
  ParagraphBlock,
} from "@stll/legal-ast/document-ast";
import type { ProvisionNumbering } from "@stll/legal-ast/provision-numbering";
import { anchorsRead } from "@stll/legal-ast/provision-wording";
import type { AnchorReader } from "@stll/legal-ast/provision-wording";
import type { StatuteBlocks } from "@stll/legal-ast/statute-anchor-scheme";
import type { PreviewBlock } from "@stll/legal-ast/statute-list";
import {
  blockGaps,
  inlinesOfTextWithGaps,
  lawBlockText,
} from "@stll/legal-ast/text-gap";

export type StatuteMasthead = {
  anchorId: string;
  citation: string;
  date: string | null;
  instrument: string;
  issuer: string | null;
  title: string;
};

export type PreparedStatuteReader = {
  blocks: Block[];
  masthead: StatuteMasthead | null;
};

type ProvisionCitationCount = {
  anchor: string;
  decisionCount: number;
};

/**
 * Citation extraction stores the local provision id, while publisher ASTs
 * may namespace that id below an attachment. Resolve through the same legal
 * AST rule as deep links, then key the UI by the block it actually renders:
 * the wording `applied` reads, where a provision is printed several times, or
 * each of them where the day determines none.
 */
export const provisionCitationCountByBlockAnchor = (
  statute: StatuteBlocks<Block>,
  counts: readonly ProvisionCitationCount[],
  applied: AnchorReader,
): ReadonlyMap<string, number> => {
  const byAnchor = new Map<string, number>();
  if (counts.length === 0) {
    return byAnchor;
  }
  const exactAnchors = new Set<string>();
  for (const block of statute.blocks) {
    exactAnchors.add(block.anchorId);
  }
  for (const count of counts) {
    for (const anchor of anchorsRead(applied(count.anchor))) {
      if (exactAnchors.has(anchor)) {
        byAnchor.set(anchor, count.decisionCount);
        continue;
      }
      const resolved = resolveDocumentAnchor(statute, anchor);
      if (resolved !== null) {
        byAnchor.set(resolved.anchorId, count.decisionCount);
      }
    }
  }
  return byAnchor;
};

/**
 * The rendered blocks a statute tab lands on, the first being where the text
 * scrolls. A link may state the local provision id (`cl_7`) where the
 * publisher namespaces it (`prilohy-cl_7`), so each request resolves through
 * the deep-link rule; an anchor the text does not hold, or holds ambiguously,
 * lands nowhere. The subdivisions a citation names (`odst. 1 a 2`) are marked
 * where the text holds them; where it holds none of them the provision the
 * link names is marked instead, and with neither the act opens at its top.
 */
export const statuteLandingAnchorIds = (
  statute: StatuteBlocks<Block>,
  {
    anchorId,
    citedAnchorIds = [],
  }: {
    anchorId?: string | undefined;
    citedAnchorIds?: readonly string[] | undefined;
  },
  applied: AnchorReader,
): string[] => {
  const resolve = (requested: string): string[] =>
    anchorsRead(applied(requested)).flatMap((anchor) => {
      const block = resolveDocumentAnchor(statute, anchor);
      return block === null ? [] : [block.anchorId];
    });
  const cited = [...new Set(citedAnchorIds.flatMap(resolve))];
  if (cited.length > 0) {
    return cited;
  }
  return anchorId === undefined ? [] : resolve(anchorId);
};

/**
 * The provision each block sits in, by the block's own anchor: the
 * designation of the nearest preceding provision heading, as the document
 * prints it. A quotation carries this as its locator, so a citation names the
 * provision rather than the whole act. Blocks before the first provision (a
 * masthead, a preamble) sit in none and are absent.
 */
export const provisionByBlockAnchor = (
  blocks: readonly Block[],
  numbering: ProvisionNumbering,
): ReadonlyMap<string, string> => {
  const byAnchor = new Map<string, string>();
  let current: string | null = null;
  for (const block of blocks) {
    if (block.type === "heading") {
      const line = provisionHeadingLine(block);
      const designation =
        line === null ? null : parseProvisionDesignation(line.text, numbering);
      if (designation !== null) {
        current = `${designation.marker} ${designation.number}`.trim();
      }
    }
    if (current !== null) {
      byAnchor.set(block.anchorId, current);
    }
  }
  return byAnchor;
};

const asIntroParagraph = (block: Block): Block => {
  if (block.type !== "heading") {
    return block;
  }

  return {
    anchorId: block.anchorId,
    id: block.id,
    inlines: block.inlines,
    plainText: block.plainText,
    role: "intro",
    type: "paragraph",
  } satisfies ParagraphBlock;
};

const STATUTE_CITATION_RE = /^\s*(\d+\/\d{4}\s+[^\s,]+)/u;
const SOURCE_NUMBER_RE = /^\s*\d+\s+/u;
const CZECH_DATE_LINE_RE = /\bze dne\s+\d{1,2}\.\s+\p{L}+\s+\d{4},?/iu;

type MastheadExtraction = {
  masthead: StatuteMasthead | null;
  sourceBlockIds: readonly string[];
};

/**
 * e-Sbírka flattens a visual masthead into one or two title headings. Split
 * only that publisher front matter back into its semantic lines; the source
 * blocks remain the authority for the words, while the work title supplies
 * the complete official citation omitted by the flattened heading.
 */
const extractStatuteMasthead = (
  blocks: readonly Block[],
  statuteTitle: string,
  firstStructuralHeadingIndex: number,
): MastheadExtraction => {
  const frontMatterEnd =
    firstStructuralHeadingIndex < 0
      ? blocks.length
      : firstStructuralHeadingIndex;
  const titleEntries = blocks
    .slice(0, frontMatterEnd)
    .map((block, index) => ({ block, index }))
    .filter(
      (entry) =>
        entry.block.type === "heading" && entry.block.role === "decision-title",
    );
  // The introduction is plain text: a title with missing words keeps the
  // publisher's own headings, which say so.
  if (titleEntries.some(({ block }) => blockGaps(block).length > 0)) {
    return { masthead: null, sourceBlockIds: [] };
  }
  const firstTitle = titleEntries.at(0);
  const lastTitle = titleEntries.at(-1);
  const citation = STATUTE_CITATION_RE.exec(statuteTitle)?.at(1)?.trim();
  if (
    firstTitle === undefined ||
    lastTitle === undefined ||
    citation === undefined
  ) {
    return { masthead: null, sourceBlockIds: [] };
  }

  const titleText = titleEntries
    .map(({ block }) => lawBlockText(block).text.trim())
    .join(" ");
  const dateMatch = CZECH_DATE_LINE_RE.exec(titleText);
  if (dateMatch === null) {
    return { masthead: null, sourceBlockIds: [] };
  }
  const firstTitleWithoutNumber = lawBlockText(firstTitle.block)
    .text.replace(SOURCE_NUMBER_RE, "")
    .trim();
  const dateStart = firstTitleWithoutNumber.search(CZECH_DATE_LINE_RE);
  const instrument = firstTitleWithoutNumber
    .slice(0, dateStart < 0 ? undefined : dateStart)
    .trim();
  if (instrument === "") {
    return { masthead: null, sourceBlockIds: [] };
  }

  const titleFromSource = titleText
    .slice(dateMatch.index + dateMatch[0].length)
    .trim();
  const titleFromMetadata = statuteTitle
    .slice(citation.length)
    .replace(/^,?\s*/u, "");
  const title = titleFromSource === "" ? titleFromMetadata : titleFromSource;
  if (title === "") {
    return { masthead: null, sourceBlockIds: [] };
  }

  const issuerEntries =
    titleEntries.length < 2
      ? []
      : blocks
          .slice(firstTitle.index + 1, lastTitle.index)
          .filter(
            (block): block is ParagraphBlock => block.type === "paragraph",
          );
  if (issuerEntries.some((block) => blockGaps(block).length > 0)) {
    return { masthead: null, sourceBlockIds: [] };
  }
  const issuer = issuerEntries
    .map((block) => lawBlockText(block).text.trim())
    .filter((text) => text !== "")
    .join(" ");

  return {
    masthead: {
      anchorId: firstTitle.block.anchorId,
      citation,
      date: dateMatch[0].replace(/,$/u, ""),
      instrument,
      issuer: issuer === "" ? null : issuer,
      title,
    },
    sourceBlockIds: [
      ...titleEntries.map(({ block }) => block.id),
      ...issuerEntries.map((block) => block.id),
    ],
  };
};

/** e-Sbírka note anchors: `ppc_80`, and `ppc_80a` for a note an amendment
 * inserted after it. */
const FOOTNOTE_ANCHOR_RE = /^ppc_(\d+[a-z]*)$/u;

type FootnoteReference = {
  label: string;
  start: number;
  text: string;
};

const isAsciiDigit = (character: string | undefined): boolean =>
  character !== undefined && character >= "0" && character <= "9";

const isAsciiLowercase = (character: string | undefined): boolean =>
  character !== undefined && character >= "a" && character <= "z";

const footnoteReferencesIn = (text: string): FootnoteReference[] => {
  const references: FootnoteReference[] = [];
  let start = 0;
  while (start < text.length) {
    if (!isAsciiDigit(text.at(start))) {
      start += 1;
      continue;
    }
    let end = start + 1;
    while (isAsciiDigit(text.at(end))) {
      end += 1;
    }
    // A lettered label (`80a)`) names a note inserted between `80)` and `81)`.
    while (isAsciiLowercase(text.at(end))) {
      end += 1;
    }
    if (text.at(end) === ")") {
      references.push({
        label: text.slice(start, end),
        start,
        text: text.slice(start, end + 1),
      });
    }
    start = end + 1;
  }
  return references;
};

const noteLabelsFrom = (blocks: readonly Block[]): Set<string> => {
  const labels = new Set<string>();
  for (const block of blocks) {
    if (block.type !== "paragraph") {
      continue;
    }
    const label = FOOTNOTE_ANCHOR_RE.exec(block.anchorId)?.at(1);
    if (
      label !== undefined &&
      // Matched, never shown: the note opens with its own printed label.
      block.plainText.trimStart().startsWith(`${label})`)
    ) {
      labels.add(label);
    }
  }
  return labels;
};

const textInline = (text: string, anonymized: true | undefined): Inline => ({
  ...(anonymized === true ? { anonymized } : {}),
  text,
  type: "text",
});

/** A printed `2)` or `2a)` glued to the preceding word is a note reference
 * only when this document actually carries note `ppc_2` or `ppc_2a`. Parenthesized list numbers and
 * unmatched markers remain untouched. */
const linkFootnoteMarkersInText = (
  inline: Extract<Inline, { type: "text" }>,
  noteLabels: ReadonlySet<string>,
): Inline[] => {
  const inlines: Inline[] = [];
  let cursor = 0;

  for (const reference of footnoteReferencesIn(inline.text)) {
    const { label, start } = reference;
    const preceding = start > 0 ? inline.text.at(start - 1) : undefined;
    if (
      !noteLabels.has(label) ||
      preceding === undefined ||
      /[\s(]/u.test(preceding)
    ) {
      continue;
    }

    if (start > cursor) {
      inlines.push(
        textInline(inline.text.slice(cursor, start), inline.anonymized),
      );
    }
    inlines.push({
      children: [textInline(reference.text, inline.anonymized)],
      href: `#ppc_${label}`,
      type: "link",
    });
    cursor = start + reference.text.length;
  }

  if (cursor === 0) {
    return [inline];
  }
  if (cursor < inline.text.length) {
    inlines.push(textInline(inline.text.slice(cursor), inline.anonymized));
  }
  return inlines;
};

const linkFootnoteMarkers = (
  inline: Inline,
  noteLabels: ReadonlySet<string>,
): Inline[] => {
  if (inline.type === "text") {
    return linkFootnoteMarkersInText(inline, noteLabels);
  }
  if (
    inline.type === "link" ||
    inline.type === "citation" ||
    inline.type === "superscript" ||
    inline.type === "subscript" ||
    inline.type === "gap" ||
    !hasInlineChildren(inline)
  ) {
    return [inline];
  }

  return [
    {
      ...inline,
      children: inline.children.flatMap((child) =>
        linkFootnoteMarkers(child, noteLabels),
      ),
    },
  ];
};

const withLinkedFootnotes = (blocks: readonly Block[]): Block[] => {
  const noteLabels = noteLabelsFrom(blocks);
  if (noteLabels.size === 0) {
    return [...blocks];
  }

  return blocks.map((block) => {
    if (block.type !== "heading" && block.type !== "paragraph") {
      return block;
    }

    const noteLabel = FOOTNOTE_ANCHOR_RE.exec(block.anchorId)?.at(1);
    if (block.type === "paragraph" && noteLabel !== undefined) {
      return {
        ...block,
        note: {
          label: noteLabel,
          noteId: block.anchorId,
          type: "footnote",
        },
      };
    }

    return {
      ...block,
      inlines: block.inlines.flatMap((inline) =>
        linkFootnoteMarkers(inline, noteLabels),
      ),
    };
  });
};

export type PreviewHeading = PreviewBlock & { level: HeadingLevel };

/**
 * A provision read's own heading as a heading the reader can render. Its
 * lines are the heading's line breaks, so the designation keeps a row of its
 * own the way the reader sets it.
 */
export const headingFromPreview = ({
  anchorId,
  gaps = [],
  id,
  level,
  text,
}: PreviewHeading): HeadingBlock => ({
  anchorId,
  id,
  inlines: inlinesOfTextWithGaps({ gaps, text }).flatMap((inline): Inline[] =>
    inline.type === "text"
      ? inline.text
          .split("\n")
          .flatMap((line, index): Inline[] =>
            index === 0
              ? [{ text: line, type: "text" }]
              : [{ type: "line-break" }, { text: line, type: "text" }],
          )
      : [inline],
  ),
  level,
  plainText: text,
  type: "heading",
});

type PrepareStatuteReaderOptions = {
  blocks: readonly Block[];
  /**
   * The headings after `blocks` while only the act's head is read (see
   * `useStatuteDocument`). The repairs below turn on where the act's first
   * structural heading is, so the head is prepared as it is within the whole
   * act and does not change when the rest arrives.
   */
  laterHeadings?: readonly HeadingBlock[] | undefined;
  statuteTitle: string;
};

/**
 * Reader-only repair for legacy statute ASTs. Publisher mastheads become one
 * structured introduction, preamble clauses stop masquerading as headings,
 * source-shaped footnotes regain note links, and signature inference uses the
 * same legal-AST primitive as case law.
 */
export const prepareStatuteReader = ({
  blocks,
  laterHeadings = [],
  statuteTitle,
}: PrepareStatuteReaderOptions): PreparedStatuteReader => {
  const structuralHeadingIds = new Set(
    // Only which headings are structural is read, which no numbering changes.
    statuteOutlineFromHeadings([...blocks, ...laterHeadings], "plain").map(
      ({ id }) => id,
    ),
  );
  const isStructural = (block: Block) =>
    block.type === "heading" && structuralHeadingIds.has(block.anchorId);
  // A structural heading after the head is still after every block here.
  const structuralIndexIn = (shown: readonly Block[]) => {
    const index = shown.findIndex(isStructural);
    return index === -1 && laterHeadings.some(isStructural)
      ? shown.length
      : index;
  };
  const firstStructuralHeadingIndex = structuralIndexIn(blocks);
  const { masthead, sourceBlockIds } = extractStatuteMasthead(
    blocks,
    statuteTitle,
    firstStructuralHeadingIndex,
  );
  const mastheadBlockIds = new Set(sourceBlockIds);
  const withoutMasthead = blocks.filter(
    (block) => !mastheadBlockIds.has(block.id),
  );
  const repairedStructuralIndex = structuralIndexIn(withoutMasthead);
  const preambleRepaired = withoutMasthead.map((block, index) =>
    repairedStructuralIndex !== -1 &&
    index < repairedStructuralIndex &&
    block.type === "heading" &&
    !structuralHeadingIds.has(block.anchorId)
      ? asIntroParagraph(block)
      : block,
  );

  return {
    blocks: withLinkedFootnotes(
      withInferredCzechSignatureRoles(preambleRepaired),
    ),
    masthead,
  };
};

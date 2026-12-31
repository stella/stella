import { Result, TaggedError } from "better-result";

import type {
  BlockContent,
  Document as FolioDocument,
  Endnote,
  Footnote,
  Paragraph,
  Style,
} from "@stll/docx-core/model";
import {
  convertDocxNoteEntries,
  convertDocxTableToBlock,
  createDocxHeadingResolver,
  type DocxNoteReference,
  extractDocxParagraphInlines,
  flattenDocxBlockContent,
  inferImplicitLegalHeadingLevel,
  isAllBoldInlines,
  isDocxHeadingLabel,
  isLegalDivisionHeadingText,
  isLegalProvisionHeadingText,
} from "@stll/docx-legal-ast";
import {
  type Block,
  type HeadingLevel,
  type Inline,
  plainTextOf,
} from "@stll/legal-ast/document-ast";

import type {
  LibraryCompletenessManifest,
  LibraryPageProvenanceEntry,
  LibraryShardNote,
  LibraryTocNode,
} from "@/api/db/schema";
import { parseScannedDocxReadOnly } from "@/api/lib/file-scan/document-parsers";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";

import { claimSectionSlug } from "./section-slug";
import { nothingStated, type SectionStatements } from "./section-statements";

export const DEFAULT_MAX_BLOCKS_PER_SHARD = 1000;
export const DEFAULT_MAX_BYTES_PER_SHARD = 1024 * 1024;
export const LIBRARY_DOCX_PROCESSOR_VERSION = 2;

// A whole volume can concentrate most of its markup in document.xml.
// Keep the package, byte, attribute and depth budgets at Folio defaults.
const BOOK_XML_ELEMENTS_PER_PART = 2_000_000;
const CAPTION_MAX_LENGTH = 256;
const OPENING_TITLE_MAX_LENGTH = 140;

export class IngestDocxError extends TaggedError("IngestDocxError")<{
  message: string;
  cause?: unknown;
}> {}

export type IngestedLibrarySection = {
  sectionIndex: number;
  slug: string;
  title: string;
  headingLevel: HeadingLevel;
  parentSectionIndex: number | null;
  blocks: Block[];
  notes: LibraryShardNote[];
  plainText: string;
  sourcePartId?: string | null;
  pageStart?: number | null;
  pageEnd?: number | null;
  pageProvenance?: LibraryPageProvenanceEntry[];
  stated: SectionStatements;
};

export type IngestedLibraryBook = {
  sections: IngestedLibrarySection[];
  toc: LibraryTocNode[];
  completenessManifest: LibraryCompletenessManifest;
};

/**
 * Structural subset of Folio's `Document` consumed by DOCX library ingestion.
 * Keeping the boundary structural lets unit tests construct minimal in-memory
 * Folio documents without stubbing unused package metadata fields.
 */
export type DocxIngestionInput = {
  package: {
    document: { content: readonly BlockContent[] };
    styles?: { styles: readonly Style[] };
    footnotes?: readonly Footnote[];
    endnotes?: readonly Endnote[];
  };
};

type RawSectionBuilder = {
  baseTitle: string;
  continuationGroupId: number;
  partNumber: number;
  headingLevel: HeadingLevel;
  blocks: Block[];
  byteSize: number;
  noteIds: Set<string>;
};

const estimateBlockBytes = (block: Block): number =>
  Buffer.byteLength(JSON.stringify(block), "utf-8");

const collectPlainText = (
  blocks: readonly Block[],
  notes: readonly LibraryShardNote[],
): string => {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === "table") {
      for (const row of block.rows) {
        const line = row
          .map((c) => c.plainText)
          .filter((t) => t.length > 0)
          .join(" | ");
        if (line.length > 0) {
          parts.push(line);
        }
      }
    } else if (block.plainText.length > 0) {
      parts.push(block.plainText);
    }
  }
  for (const note of notes) {
    for (const block of note.blocks) {
      if (block.type !== "table" && block.plainText.length > 0) {
        parts.push(block.plainText);
      }
    }
  }
  return parts.join("\n\n");
};

export const buildTocTree = (
  sections: IngestedLibrarySection[],
): LibraryTocNode[] => {
  const roots: LibraryTocNode[] = [];
  const stack: {
    level: HeadingLevel;
    sectionIndex: number;
    node: LibraryTocNode;
  }[] = [];

  for (const section of sections) {
    const node: LibraryTocNode = {
      sectionId: section.slug,
      sectionIndex: section.sectionIndex,
      slug: section.slug,
      title: section.title,
      headingLevel: section.headingLevel,
      children: [],
    };

    while (stack.length > 0) {
      const top = stack.at(-1);
      if (top && top.level >= section.headingLevel) {
        stack.pop();
      } else {
        break;
      }
    }

    const parent = stack.at(-1);
    if (parent) {
      section.parentSectionIndex = parent.sectionIndex;
      parent.node.children.push(node);
    } else {
      section.parentSectionIndex = null;
      roots.push(node);
    }
    stack.push({
      level: section.headingLevel,
      sectionIndex: section.sectionIndex,
      node,
    });
  }

  return roots;
};

// A chapter exported on its own may start with a bibliographic line.
// Inspect the same two opening blocks regardless of the storage boundary.
const openingTitle = (sections: readonly RawSectionBuilder[]) => {
  const opening = sections.at(0)?.blocks;
  const first = opening?.at(0);
  const second = opening?.at(1) ?? sections.at(1)?.blocks.at(0);
  for (const block of [first, second]) {
    if (
      block?.type !== "paragraph" ||
      block.plainText.length > OPENING_TITLE_MAX_LENGTH
    ) {
      return null;
    }
    if (
      block.plainText.length >= 2 &&
      isAllBoldInlines(block.inlines) &&
      (block === first ||
        /^\p{Nd}+(?:\.\p{Nd}+)+\.?\s+\p{L}|^\p{Nd}+\.\s+\p{L}/u.test(
          block.plainText,
        ))
    ) {
      return block.plainText;
    }
  }
  return null;
};

const finalizeRawSections = ({
  rawSections,
  allNotes,
  sawExplicitOrImplicitHeading,
  warnings,
}: {
  rawSections: readonly RawSectionBuilder[];
  allNotes: ReadonlyMap<string, LibraryShardNote>;
  sawExplicitOrImplicitHeading: boolean;
  warnings: string[];
}): { sections: IngestedLibrarySection[]; totalBlocks: number } => {
  const title = sawExplicitOrImplicitHeading ? null : openingTitle(rawSections);
  const groupCounts = new Map<number, number>();
  for (const raw of rawSections) {
    groupCounts.set(
      raw.continuationGroupId,
      (groupCounts.get(raw.continuationGroupId) ?? 0) + 1,
    );
  }

  const nextSuffix = new Map<string, number>();
  const sections: IngestedLibrarySection[] = [];
  let totalBlocks = 0;

  for (const raw of rawSections) {
    const sectionIndex = sections.length;
    const baseTitle = title ?? raw.baseTitle;
    const partCount = groupCounts.get(raw.continuationGroupId) ?? 1;
    const displayTitle =
      partCount > 1 && raw.partNumber > 1
        ? `${baseTitle} (${String(raw.partNumber)}/${String(partCount)})`
        : baseTitle;
    const slug = claimSectionSlug(nextSuffix, {
      title: displayTitle,
      fallback: `section-${String(sectionIndex + 1)}`,
      maxLength: 80,
    });

    const shardNotes: LibraryShardNote[] = [];
    for (const noteId of raw.noteIds) {
      const note = allNotes.get(noteId);
      if (note) {
        shardNotes.push(note);
      } else {
        warnings.push(`Referenced note ${noteId} had no body in DOCX package.`);
      }
    }

    totalBlocks += raw.blocks.length;
    sections.push({
      sectionIndex,
      slug,
      title: displayTitle.slice(0, 512),
      headingLevel: raw.headingLevel,
      parentSectionIndex: null,
      blocks: raw.blocks,
      notes: shardNotes,
      stated: nothingStated(),
      plainText: collectPlainText(raw.blocks, shardNotes),
    });
  }

  return { sections, totalBlocks };
};

const clampHeadingLevel = (raw: number): HeadingLevel => {
  if (raw <= 1) {
    return 1;
  }
  if (raw === 2) {
    return 2;
  }
  if (raw === 3) {
    return 3;
  }
  if (raw === 4) {
    return 4;
  }
  if (raw === 5) {
    return 5;
  }
  return 6;
};

type PendingLabel = {
  level: HeadingLevel;
  index: number;
  provision: boolean;
};

// Heading depth alone cannot distinguish a chapter from a subheading inside
// commentary. Number/title pairs provide structural evidence even below H2.
const planBookOutline = (
  items: ReturnType<typeof flattenDocxBlockContent>,
  resolveHeading: ReturnType<typeof createDocxHeadingResolver>,
  labels: ReadonlyMap<string, string>,
) => {
  const titles = new Map<number, string>();
  const captions = new Set<number>();
  let pending: PendingLabel | undefined;
  let hasLevel2 = false;
  let hasProvision = false;
  let level3Count = 0;
  let deepestDivision = 2;

  for (const [index, item] of items.entries()) {
    if (item.type !== "paragraph") {
      pending = undefined;
      continue;
    }
    const resolved = resolveHeading(item);
    if (!pending && resolved.kind !== "heading") {
      continue;
    }
    const inlines = extractDocxParagraphInlines(item, [], labels);
    const text = plainTextOf(inlines).trim();
    if (!text) {
      continue;
    }
    const label = isDocxHeadingLabel(text);
    const provision = isLegalProvisionHeadingText(text);
    if (
      pending &&
      resolved.kind === "heading" &&
      pending.level === resolved.level &&
      !label &&
      !provision &&
      !isLegalDivisionHeadingText(text) &&
      text.length <= CAPTION_MAX_LENGTH
    ) {
      titles.set(pending.index, text);
      if (!pending.provision) {
        deepestDivision = Math.max(deepestDivision, pending.level);
      }
      captions.add(index);
      pending = undefined;
      continue;
    }
    pending = undefined;
    if (resolved.kind !== "heading") {
      continue;
    }
    const { level } = resolved;
    if (label) {
      pending = { level, index, provision };
    }
    if (level === 2) {
      hasLevel2 = true;
    }
    if (provision) {
      hasProvision = true;
    }
    if (level === 3) {
      level3Count++;
    }
  }
  return {
    titles,
    captions,
    splitLevel: !hasLevel2 && !hasProvision && level3Count >= 2 ? 3 : 2,
    provisionLevel: clampHeadingLevel(deepestDivision + 1),
  };
};

// A centered designation can be followed by a bracketed link to the same
// provision. Keep the link in the text, but use only the designation in the outline.
const linkedProvisionLabel = (paragraph: Paragraph, text: string) => {
  if (paragraph.formatting?.alignment !== "center" || !text.endsWith("]")) {
    return null;
  }
  const bracket = text.indexOf("[");
  if (
    bracket < 1 ||
    !paragraph.content.some((item) => item.type === "hyperlink")
  ) {
    return null;
  }
  const label = text.slice(0, bracket).trim();
  return isDocxHeadingLabel(label) &&
    isLegalProvisionHeadingText(label) &&
    text
      .slice(bracket + 1, -1)
      .trim()
      .endsWith(label)
    ? label
    : null;
};

type ResolveBookHeadingOptions = {
  paragraph: Paragraph;
  headingResolution: ReturnType<ReturnType<typeof createDocxHeadingResolver>>;
  outline: ReturnType<typeof planBookOutline>;
  index: number;
  previous: RawSectionBuilder | undefined;
  text: string;
  inlines: readonly Inline[];
};

const resolveBookHeading = ({
  paragraph,
  headingResolution,
  outline,
  index,
  previous,
  text,
  inlines,
}: ResolveBookHeadingOptions) => {
  if (headingResolution.kind === "none") {
    const label = linkedProvisionLabel(paragraph, text);
    if (label !== null) {
      return { sectionLevel: 2, startsSection: true, title: label } as const;
    }
  }
  const caption = outline.titles.get(index);

  const boldCaption =
    headingResolution.kind === "none" &&
    previous?.blocks.length === 1 &&
    isLegalProvisionHeadingText(previous.baseTitle) &&
    isDocxHeadingLabel(previous.baseTitle) &&
    /^(?:\[.+\]|\(.+\))$/u.test(text) &&
    text.length <= CAPTION_MAX_LENGTH &&
    isAllBoldInlines(inlines);
  const isCaption = outline.captions.has(index) || boldCaption;
  let headingLevel: HeadingLevel | null = null;
  if (boldCaption) {
    previous.baseTitle += ` ${text}`;
    headingLevel = previous.headingLevel;
  } else if (headingResolution.kind === "heading") {
    headingLevel = headingResolution.level;
  } else if (headingResolution.kind === "none") {
    headingLevel = inferImplicitLegalHeadingLevel(inlines, text);
  }

  if (headingLevel === null) {
    return null;
  }
  const provision = !isCaption && isLegalProvisionHeadingText(text);
  const sectionLevel =
    provision && headingLevel > outline.provisionLevel
      ? outline.provisionLevel
      : headingLevel;
  return {
    sectionLevel,
    startsSection:
      !isCaption &&
      (sectionLevel <= outline.splitLevel ||
        provision ||
        caption !== undefined),
    title: caption ? `${text} ${caption}` : text,
  };
};

export const ingestDocxDocument = (
  document: DocxIngestionInput | FolioDocument,
  {
    maxBlocksPerShard = DEFAULT_MAX_BLOCKS_PER_SHARD,
    maxBytesPerShard = DEFAULT_MAX_BYTES_PER_SHARD,
  }: {
    maxBlocksPerShard?: number;
    maxBytesPerShard?: number;
  } = {},
): IngestedLibraryBook => {
  const noteLabels = new Map<string, string>();
  const footnotesMap = convertDocxNoteEntries(
    document.package.footnotes,
    "footnote",
    noteLabels,
  );
  const endnotesMap = convertDocxNoteEntries(
    document.package.endnotes,
    "endnote",
    noteLabels,
  );
  const allNotes = new Map<string, LibraryShardNote>([
    ...footnotesMap,
    ...endnotesMap,
  ]);

  const resolveHeading = createDocxHeadingResolver(
    document.package.styles?.styles,
  );
  const topLevelItems = flattenDocxBlockContent(
    document.package.document.content,
  );
  const outline = planBookOutline(topLevelItems, resolveHeading, noteLabels);

  const warnings: string[] = [];
  const rawSections: RawSectionBuilder[] = [];
  let globalBlockIndex = 0;
  let nextContinuationGroupId = 0;
  let sawExplicitOrImplicitHeading = false;

  const startNewSection = (
    baseTitle: string,
    headingLevel: HeadingLevel,
    continuation?: { groupId: number; partNumber: number },
  ): RawSectionBuilder => {
    const groupId = continuation
      ? continuation.groupId
      : nextContinuationGroupId++;
    const partNumber = continuation ? continuation.partNumber : 1;
    const section: RawSectionBuilder = {
      baseTitle,
      continuationGroupId: groupId,
      partNumber,
      headingLevel,
      blocks: [],
      byteSize: 0,
      noteIds: new Set(),
    };
    rawSections.push(section);
    return section;
  };

  let truncated = false;
  const appendBodyBlock = (
    block: Block,
    noteRefs: readonly DocxNoteReference[],
  ) => {
    const blockBytes = estimateBlockBytes(block);
    if (blockBytes > maxBytesPerShard) {
      truncated = true;
      warnings.push(
        `Skipped block ${block.anchorId} exceeding the ${String(maxBytesPerShard)}-byte shard budget.`,
      );
      return;
    }
    let target = rawSections.at(-1) ?? startNewSection("Front Matter", 1);
    if (
      target.blocks.length >= maxBlocksPerShard ||
      (target.blocks.length > 0 &&
        target.byteSize + blockBytes > maxBytesPerShard)
    ) {
      target = startNewSection(target.baseTitle, target.headingLevel, {
        groupId: target.continuationGroupId,
        partNumber: target.partNumber + 1,
      });
    }
    target.blocks.push(block);
    target.byteSize += blockBytes;
    for (const ref of noteRefs) {
      target.noteIds.add(ref.noteId);
    }
  };

  let extractedUnits = 0;
  for (const [index, item] of topLevelItems.entries()) {
    const noteRefs: DocxNoteReference[] = [];
    if (item.type === "paragraph") {
      const headingResolution = resolveHeading(item);
      const inlines = extractDocxParagraphInlines(item, noteRefs, noteLabels);
      const text = plainTextOf(inlines).trim();
      const heading = resolveBookHeading({
        paragraph: item,
        headingResolution,
        outline,
        index,
        previous: rawSections.at(-1),
        text,
        inlines,
      });
      if (text.length > 0) {
        const anchorId = `b-${String(globalBlockIndex)}`;
        globalBlockIndex += 1;

        if (heading !== null) {
          sawExplicitOrImplicitHeading = true;
          const { sectionLevel } = heading;
          const existing = rawSections.at(-1);
          const provisionalBlock: Block = {
            id: anchorId,
            anchorId,
            type: "heading",
            level: sectionLevel,
            plainText: text,
            inlines,
          };
          const headingBytes = estimateBlockBytes(provisionalBlock);
          if (headingBytes > maxBytesPerShard) {
            truncated = true;
            warnings.push(
              `Skipped heading ${anchorId} exceeding the ${String(maxBytesPerShard)}-byte shard budget.`,
            );
            continue;
          }
          const startsNewSection =
            heading.startsSection ||
            existing === undefined ||
            existing.blocks.length >= maxBlocksPerShard ||
            existing.byteSize + headingBytes > maxBytesPerShard;
          let renderedLevel: HeadingLevel = sectionLevel;
          if (!startsNewSection && sectionLevel <= existing.headingLevel) {
            renderedLevel = clampHeadingLevel(existing.headingLevel + 1);
          }
          const headingBlock: Block =
            renderedLevel === provisionalBlock.level
              ? provisionalBlock
              : { ...provisionalBlock, level: renderedLevel };
          const target = startsNewSection
            ? startNewSection(heading.title, sectionLevel)
            : existing;
          target.blocks.push(headingBlock);
          target.byteSize += headingBytes;
          for (const ref of noteRefs) {
            target.noteIds.add(ref.noteId);
          }
        } else {
          appendBodyBlock(
            {
              id: anchorId,
              anchorId,
              type: "paragraph",
              plainText: text,
              inlines,
            },
            noteRefs,
          );
        }
      }
    } else {
      const anchorId = `b-${String(globalBlockIndex)}`;
      globalBlockIndex += 1;
      const tableBlock = convertDocxTableToBlock({
        table: item,
        anchorId,
        noteRefs,
        noteLabels,
      });
      if (tableBlock) {
        appendBodyBlock(tableBlock, noteRefs);
      }
    }
    extractedUnits += 1;
  }

  const { sections, totalBlocks } = finalizeRawSections({
    rawSections,
    allNotes,
    sawExplicitOrImplicitHeading,
    warnings,
  });

  const toc = buildTocTree(sections);
  const completenessManifest: LibraryCompletenessManifest = {
    sourceFormat: "docx",
    expectedUnits: topLevelItems.length,
    extractedUnits,
    sectionCount: sections.length,
    blockCount: totalBlocks,
    footnoteCount: footnotesMap.size,
    endnoteCount: endnotesMap.size,
    truncated,
    warnings,
  };

  return { sections, toc, completenessManifest };
};

export const ingestDocxBook = async (
  file: ScannedFile,
  options?: {
    maxBlocksPerShard?: number;
    maxBytesPerShard?: number;
  },
): Promise<Result<IngestedLibraryBook, IngestDocxError>> => {
  const parsed = await Result.tryPromise({
    try: async () =>
      await parseScannedDocxReadOnly(
        file,
        {
          preloadFonts: false,
          parseHeadersFooters: false,
          detectVariables: false,
          unzipLimits: { maxXmlElementsPerPart: BOOK_XML_ELEMENTS_PER_PART },
        },
        "background",
      ),
    catch: (cause) =>
      new IngestDocxError({
        message: "Failed to parse DOCX library source.",
        cause,
      }),
  });
  if (Result.isError(parsed)) {
    return parsed;
  }

  const converted = Result.try({
    try: () => ingestDocxDocument(parsed.value, options),
    catch: (cause) =>
      new IngestDocxError({
        message: "Failed to convert parsed DOCX into library sections.",
        cause,
      }),
  });
  if (Result.isOk(converted) && converted.value.sections.length === 0) {
    return Result.err(
      new IngestDocxError({ message: "DOCX has no readable sections." }),
    );
  }
  return converted;
};

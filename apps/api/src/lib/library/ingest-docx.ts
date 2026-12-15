import { Result, TaggedError } from "better-result";

import type {
  BlockContent,
  Document as FolioDocument,
  Endnote,
  Footnote,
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
  isLegalProvisionHeadingText,
} from "@stll/docx-legal-ast";
import {
  type Block,
  type HeadingLevel,
  plainTextOf,
} from "@stll/legal-ast/document-ast";
import { slugify } from "@stll/text-normalize";

import type {
  LibraryCompletenessManifest,
  LibraryPageProvenanceEntry,
  LibraryShardNote,
  LibraryTocNode,
} from "@/api/db/schema";
import { parseScannedDocx } from "@/api/lib/file-scan/document-parsers";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";

export const DEFAULT_MAX_BLOCKS_PER_SHARD = 200;
export const DEFAULT_MAX_BYTES_PER_SHARD = 256 * 1024;
export const LIBRARY_DOCX_PROCESSOR_VERSION = 1;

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

const slugifyHeading = (title: string, fallbackIndex: number): string =>
  slugify(title, {
    charset: "ascii",
    separator: "-",
    fallback: `section-${String(fallbackIndex + 1)}`,
    maxLength: 80,
  });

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

const buildTocTree = (sections: IngestedLibrarySection[]): LibraryTocNode[] => {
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
  if (!sawExplicitOrImplicitHeading && rawSections.length > 0) {
    const firstBlock = rawSections.at(0)?.blocks.at(0);
    if (
      firstBlock?.type === "paragraph" &&
      firstBlock.plainText.length >= 2 &&
      firstBlock.plainText.length <= OPENING_TITLE_MAX_LENGTH &&
      isAllBoldInlines(firstBlock.inlines)
    ) {
      for (const section of rawSections) {
        section.baseTitle = firstBlock.plainText;
      }
    }
  }

  const groupCounts = new Map<number, number>();
  for (const raw of rawSections) {
    groupCounts.set(
      raw.continuationGroupId,
      (groupCounts.get(raw.continuationGroupId) ?? 0) + 1,
    );
  }

  const usedSlugs = new Set<string>();
  const sections: IngestedLibrarySection[] = [];
  let totalBlocks = 0;

  for (const [sectionIndex, raw] of rawSections.entries()) {
    const partCount = groupCounts.get(raw.continuationGroupId) ?? 1;
    const displayTitle =
      partCount > 1 && raw.partNumber > 1
        ? `${raw.baseTitle} (${String(raw.partNumber)}/${String(partCount)})`
        : raw.baseTitle;
    const baseSlug = slugifyHeading(displayTitle, sectionIndex);
    let slug = baseSlug;
    let suffix = 2;
    while (usedSlugs.has(slug)) {
      slug = `${baseSlug}-${String(suffix)}`;
      suffix += 1;
    }
    usedSlugs.add(slug);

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
      plainText: collectPlainText(raw.blocks, shardNotes),
    });
  }

  return { sections, totalBlocks };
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
  for (const item of topLevelItems) {
    const noteRefs: DocxNoteReference[] = [];
    if (item.type === "paragraph") {
      const headingResolution = resolveHeading(item);
      const inlines = extractDocxParagraphInlines(item, noteRefs, noteLabels);
      const text = plainTextOf(inlines).trim();
      let headingLevel: HeadingLevel | null = null;
      if (headingResolution.kind === "heading") {
        headingLevel = headingResolution.level;
      } else if (headingResolution.kind === "none") {
        headingLevel = inferImplicitLegalHeadingLevel(inlines, text);
      }

      if (text.length > 0) {
        const anchorId = `b-${String(globalBlockIndex)}`;
        globalBlockIndex += 1;

        if (headingLevel !== null) {
          sawExplicitOrImplicitHeading = true;
          const headingBlock: Block = {
            id: anchorId,
            anchorId,
            type: "heading",
            level: headingLevel,
            plainText: text,
            inlines,
          };
          const headingBytes = estimateBlockBytes(headingBlock);
          if (headingBytes > maxBytesPerShard) {
            truncated = true;
            warnings.push(
              `Skipped heading ${anchorId} exceeding the ${String(maxBytesPerShard)}-byte shard budget.`,
            );
            continue;
          }
          const existing = rawSections.at(-1);
          const target =
            headingLevel <= 2 ||
            isLegalProvisionHeadingText(text) ||
            existing === undefined ||
            existing.blocks.length >= maxBlocksPerShard ||
            existing.byteSize + headingBytes > maxBytesPerShard
              ? startNewSection(text, headingLevel)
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
    try: async () => await parseScannedDocx(file),
    catch: (cause) =>
      new IngestDocxError({
        message: "Failed to parse DOCX library source.",
        cause,
      }),
  });
  if (Result.isError(parsed)) {
    return parsed;
  }

  return Result.try({
    try: () => ingestDocxDocument(parsed.value, options),
    catch: (cause) =>
      new IngestDocxError({
        message: "Failed to convert parsed DOCX into library sections.",
        cause,
      }),
  });
};

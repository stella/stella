import { panic, Result, TaggedError } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import {
  type BlockContent,
  type Document as FolioDocument,
  type Endnote,
  type Footnote,
  headingLevelOf,
  type Hyperlink,
  type Paragraph as FolioParagraph,
  type ParagraphContent,
  type Run,
  type Style,
  type Table as FolioTable,
  type TrackedRunContent,
} from "@stll/docx-core/model";
import {
  type Block,
  type HeadingLevel,
  type Inline,
  plainTextOf,
  type TableCell,
} from "@stll/legal-ast/document-ast";
import { slugify } from "@stll/text-normalize";

import type {
  LibraryCompletenessManifest,
  LibraryPageProvenanceEntry,
  LibraryShardNote,
  LibraryTocNode,
} from "@/api/db/schema";
import { arrayOrEmpty } from "@/api/lib/array";
import { parseScannedDocx } from "@/api/lib/file-scan/document-parsers";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";

export const DEFAULT_MAX_BLOCKS_PER_SHARD = 200;
export const DEFAULT_MAX_BYTES_PER_SHARD = 256 * 1024;
export const LIBRARY_DOCX_PROCESSOR_VERSION = 1;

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
  pageProvenance?: LibraryPageProvenanceEntry[];
  plainText: string;
};

export type IngestedLibraryBook = {
  sections: IngestedLibrarySection[];
  toc: LibraryTocNode[];
  completenessManifest: LibraryCompletenessManifest;
};

export type DocxIngestionInput = {
  package: {
    document: { content: readonly BlockContent[] };
    styles?: { styles: readonly Style[] } | undefined;
    footnotes?: readonly Footnote[] | undefined;
    endnotes?: readonly Endnote[] | undefined;
  };
};

type InlineContent =
  ParagraphContent | TrackedRunContent | Hyperlink["children"][number];

type NoteRef = {
  noteId: string;
  kind: "footnote" | "endnote";
  rawId: number;
};

const HEADING_STYLE_NAME_PATTERN =
  /^(?:heading|nadpis|überschrift|nagłówek|titre|encabezado)\s*(\d+)$/iu;

const clampHeadingLevel = (level: number): HeadingLevel => {
  if (level <= 1) {
    return 1;
  }
  if (level >= 6) {
    return 6;
  }
  switch (level) {
    case 2:
      return 2;
    case 3:
      return 3;
    case 4:
      return 4;
    case 5:
      return 5;
    default:
      return 6;
  }
};

const createHeadingLevelResolver = (styles: readonly Style[] | undefined) => {
  const byId = new Map<string, Style>();
  for (const style of arrayOrEmpty(styles)) {
    byId.set(style.styleId, style);
  }
  const cache = new Map<string, HeadingLevel | null>();

  const resolveStyleHeading = (
    styleId: string,
    visited: Set<string>,
  ): HeadingLevel | null => {
    const cached = cache.get(styleId);
    if (cached !== undefined) {
      return cached;
    }
    if (visited.has(styleId)) {
      return null;
    }
    visited.add(styleId);

    const style = byId.get(styleId);
    if (!style) {
      const idMatch = HEADING_STYLE_NAME_PATTERN.exec(styleId);
      const parsedLevel = idMatch?.[1]
        ? parseIntegerToken(idMatch[1], { sign: "unsigned" }).unwrapOr(null)
        : null;
      const parsed =
        parsedLevel !== null ? clampHeadingLevel(parsedLevel) : null;
      cache.set(styleId, parsed);
      return parsed;
    }

    const outlineLevel = headingLevelOf(style.pPr?.outlineLevel);
    if (outlineLevel !== undefined) {
      const resolved = clampHeadingLevel(outlineLevel + 1);
      cache.set(styleId, resolved);
      return resolved;
    }

    const nameMatch =
      (style.name ? HEADING_STYLE_NAME_PATTERN.exec(style.name) : null) ??
      HEADING_STYLE_NAME_PATTERN.exec(style.styleId);
    if (nameMatch?.[1]) {
      const parsedLevel = parseIntegerToken(nameMatch[1], {
        sign: "unsigned",
      }).unwrapOr(null);
      if (parsedLevel !== null) {
        const resolved = clampHeadingLevel(parsedLevel);
        cache.set(styleId, resolved);
        return resolved;
      }
    }

    if (style.basedOn) {
      const inherited = resolveStyleHeading(style.basedOn, visited);
      cache.set(styleId, inherited);
      return inherited;
    }

    cache.set(styleId, null);
    return null;
  };

  return (paragraph: FolioParagraph): HeadingLevel | null => {
    const directOutline = headingLevelOf(paragraph.formatting?.outlineLevel);
    if (directOutline !== undefined) {
      return clampHeadingLevel(directOutline + 1);
    }
    const styleId = paragraph.formatting?.styleId;
    if (!styleId) {
      return null;
    }
    return resolveStyleHeading(styleId, new Set());
  };
};

const wrapFormattedInline = (
  text: string,
  formatting: Run["formatting"],
): Inline => {
  let node: Inline = { type: "text", text };
  if (formatting?.vertAlign === "superscript") {
    node = { type: "superscript", children: [node] };
  } else if (formatting?.vertAlign === "subscript") {
    node = { type: "subscript", children: [node] };
  }
  if (formatting?.underline) {
    node = { type: "underline", children: [node] };
  }
  if (formatting?.italic) {
    node = { type: "italic", children: [node] };
  }
  if (formatting?.bold) {
    node = { type: "bold", children: [node] };
  }
  return node;
};

const extractRunInlines = (
  run: Run,
  noteRefs: NoteRef[],
  noteLabels: ReadonlyMap<string, string>,
): Inline[] => {
  const inlines: Inline[] = [];
  for (const part of run.content) {
    switch (part.type) {
      case "text":
        if (part.text.length > 0) {
          inlines.push(wrapFormattedInline(part.text, run.formatting));
        }
        break;
      case "tab":
        inlines.push({ type: "text", text: "\t" });
        break;
      case "break":
        inlines.push({ type: "line-break" });
        break;
      case "footnoteRef": {
        const noteId = `fn:${String(part.id)}`;
        noteRefs.push({ noteId, kind: "footnote", rawId: part.id });
        const label = noteLabels.get(noteId) ?? String(part.id);
        inlines.push({
          type: "superscript",
          children: [{ type: "text", text: `[${label}]` }],
        });
        break;
      }
      case "endnoteRef": {
        const noteId = `en:${String(part.id)}`;
        noteRefs.push({ noteId, kind: "endnote", rawId: part.id });
        const label = noteLabels.get(noteId) ?? `e${String(part.id)}`;
        inlines.push({
          type: "superscript",
          children: [{ type: "text", text: `[${label}]` }],
        });
        break;
      }
      case "noBreakHyphen":
        inlines.push({ type: "text", text: "\u2011" });
        break;
      case "softHyphen":
        break;
      case "drawing":
      case "fieldChar":
      case "instrText":
      case "noteMarker":
      case "preservedXml":
      case "renderedPageBreak":
      case "shape":
      case "symbol":
        break;
      default:
        part satisfies never;
        panic("Unhandled run content in DOCX library ingestion");
    }
  }
  return inlines;
};

const extractParagraphInlines = (
  paragraph: FolioParagraph,
  noteRefs: NoteRef[],
  noteLabels: ReadonlyMap<string, string>,
): Inline[] => {
  const inlines: Inline[] = [];

  const visit = (items: readonly InlineContent[]): void => {
    for (const item of items) {
      switch (item.type) {
        case "run":
          inlines.push(...extractRunInlines(item, noteRefs, noteLabels));
          break;
        case "hyperlink": {
          const childInlines: Inline[] = [];
          for (const child of item.children) {
            if (child.type === "run") {
              childInlines.push(
                ...extractRunInlines(child, noteRefs, noteLabels),
              );
            }
          }
          if (childInlines.length > 0 && item.href) {
            inlines.push({
              type: "link",
              href: item.href,
              children: childInlines,
            });
          } else {
            inlines.push(...childInlines);
          }
          break;
        }
        case "complexField":
          for (const run of item.fieldResult) {
            inlines.push(...extractRunInlines(run, noteRefs, noteLabels));
          }
          break;
        case "simpleField":
        case "inlineSdt":
        case "inlineWrapper":
        case "insertion":
        case "moveTo":
          visit(item.content);
          break;
        case "mathEquation":
          if (item.plainText) {
            inlines.push({ type: "text", text: item.plainText });
          }
          break;
        case "preservedInline":
          if (item.text) {
            inlines.push({ type: "text", text: item.text });
          }
          break;
        case "deletion":
        case "moveFrom":
        case "bookmarkStart":
        case "bookmarkEnd":
        case "moveFromRangeStart":
        case "moveFromRangeEnd":
        case "moveToRangeStart":
        case "moveToRangeEnd":
        case "commentRangeStart":
        case "commentRangeEnd":
        case "commentReference":
          break;
        default:
          item satisfies never;
          panic("Unhandled paragraph content in DOCX library ingestion");
      }
    }
  };

  visit(paragraph.content);
  return inlines;
};

const flattenBlockContent = (
  content: readonly BlockContent[],
): (FolioParagraph | FolioTable)[] => {
  const result: (FolioParagraph | FolioTable)[] = [];
  for (const item of content) {
    switch (item.type) {
      case "paragraph":
      case "table":
        result.push(item);
        break;
      case "blockSdt":
      case "blockCustomXml":
        result.push(...flattenBlockContent(item.content));
        break;
      case "preservedBlock":
      case "bookmarkStart":
      case "bookmarkEnd":
      case "commentRangeStart":
      case "commentRangeEnd":
      case "moveFromRangeStart":
      case "moveFromRangeEnd":
      case "moveToRangeStart":
      case "moveToRangeEnd":
        break;
      default:
        item satisfies never;
        panic("Unhandled block content in DOCX library ingestion");
    }
  }
  return result;
};

const convertNoteEntries = (
  entries: readonly (Footnote | Endnote)[] | undefined,
  kind: "footnote" | "endnote",
  noteLabels: Map<string, string>,
): Map<string, LibraryShardNote> => {
  const map = new Map<string, LibraryShardNote>();
  let sequence = 0;
  for (const entry of arrayOrEmpty(entries)) {
    if (entry.noteType !== undefined && entry.noteType !== "normal") {
      continue;
    }
    sequence += 1;
    const prefix = kind === "footnote" ? "fn" : "en";
    const noteId = `${prefix}:${String(entry.id)}`;
    const label =
      kind === "footnote" ? String(sequence) : `e${String(sequence)}`;
    noteLabels.set(noteId, label);

    const blocks: Block[] = [];
    const items = flattenBlockContent(entry.content);
    let blockIdx = 0;
    for (const item of items) {
      if (item.type === "paragraph") {
        const nestedRefs: NoteRef[] = [];
        const inlines = extractParagraphInlines(item, nestedRefs, noteLabels);
        const text = plainTextOf(inlines).trim();
        if (text.length === 0) {
          continue;
        }
        const id = `${noteId}-p${String(blockIdx)}`;
        blockIdx += 1;
        blocks.push({
          id,
          anchorId: id,
          type: "paragraph",
          note: { type: "footnote", label, noteId },
          plainText: text,
          inlines,
        });
      }
    }

    if (blocks.length > 0) {
      map.set(noteId, { noteId, kind, label, blocks });
    }
  }
  return map;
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

const convertTableBlock = ({
  table,
  anchorId,
  noteRefs,
  noteLabels,
}: {
  table: FolioTable;
  anchorId: string;
  noteRefs: NoteRef[];
  noteLabels: ReadonlyMap<string, string>;
}): Block | null => {
  const rows: TableCell[][] = [];
  for (const [rowIndex, row] of table.rows.entries()) {
    const cells: TableCell[] = [];
    for (const cell of row.cells) {
      const paragraphs = flattenBlockContent(cell.content).filter(
        (item): item is FolioParagraph => item.type === "paragraph",
      );
      const cellInlines: Inline[] = [];
      for (const [pIndex, paragraph] of paragraphs.entries()) {
        const part = extractParagraphInlines(paragraph, noteRefs, noteLabels);
        if (part.length === 0) {
          continue;
        }
        if (pIndex > 0 && cellInlines.length > 0) {
          cellInlines.push({ type: "line-break" });
        }
        cellInlines.push(...part);
      }
      cells.push({
        inlines: cellInlines,
        plainText: plainTextOf(cellInlines).trim(),
        ...(rowIndex === 0 ? { header: true } : {}),
      });
    }
    if (cells.length > 0) {
      rows.push(cells);
    }
  }

  if (rows.length === 0) {
    return null;
  }

  const tablePlainText = rows
    .map((row) =>
      row
        .map((cell) => cell.plainText)
        .filter((text) => text.length > 0)
        .join(" | "),
    )
    .filter((line) => line.length > 0)
    .join("\n");

  return {
    id: anchorId,
    anchorId,
    type: "table",
    rows,
    plainText: tablePlainText,
  };
};

type RawSectionBuilder = {
  title: string;
  headingLevel: HeadingLevel;
  blocks: Block[];
  byteSize: number;
  noteIds: Set<string>;
};

const collectPlainText = (
  blocks: readonly Block[],
  notes: readonly LibraryShardNote[],
): string => {
  const parts: string[] = [];
  for (const block of blocks) {
    switch (block.type) {
      case "heading":
        parts.push(plainTextOf(block.inlines));
        break;
      case "paragraph":
        parts.push(block.plainText);
        break;
      case "table":
        for (const row of block.rows) {
          parts.push(
            row
              .map((cell) => plainTextOf(cell.inlines).trim())
              .filter((text) => text.length > 0)
              .join(" | "),
          );
        }
        break;
      case "image":
        break;
      default:
        block satisfies never;
        panic("Unhandled block type while collecting plain text");
    }
  }
  for (const note of notes) {
    for (const block of note.blocks) {
      if (block.type === "paragraph") {
        parts.push(block.plainText);
      }
    }
  }
  return parts.filter((part) => part.trim().length > 0).join("\n\n");
};

const buildTocTree = (
  sections: readonly IngestedLibrarySection[],
): LibraryTocNode[] => {
  const roots: LibraryTocNode[] = [];
  const stack: LibraryTocNode[] = [];

  for (const section of sections) {
    const node: LibraryTocNode = {
      sectionId: section.slug,
      slug: section.slug,
      title: section.title,
      headingLevel: section.headingLevel,
      sectionIndex: section.sectionIndex,
      children: [],
    };
    while (
      stack.length > 0 &&
      (stack.at(-1)?.headingLevel ?? 0) >= node.headingLevel
    ) {
      stack.pop();
    }
    const parent = stack.at(-1);
    if (parent) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }
    stack.push(node);
  }

  return roots;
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
  const footnotesMap = convertNoteEntries(
    document.package.footnotes,
    "footnote",
    noteLabels,
  );
  const endnotesMap = convertNoteEntries(
    document.package.endnotes,
    "endnote",
    noteLabels,
  );
  const allNotes = new Map<string, LibraryShardNote>([
    ...footnotesMap,
    ...endnotesMap,
  ]);

  const resolveHeadingLevel = createHeadingLevelResolver(
    document.package.styles?.styles,
  );
  const topLevelItems = flattenBlockContent(document.package.document.content);

  const warnings: string[] = [];
  const rawSections: RawSectionBuilder[] = [];
  let globalBlockIndex = 0;

  const startNewSection = (
    title: string,
    headingLevel: HeadingLevel,
  ): RawSectionBuilder => {
    const section: RawSectionBuilder = {
      title,
      headingLevel,
      blocks: [],
      byteSize: 0,
      noteIds: new Set(),
    };
    rawSections.push(section);
    return section;
  };

  let truncated = false;
  const appendBodyBlock = (block: Block, noteRefs: readonly NoteRef[]) => {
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
      target = startNewSection(`${target.title} (cont.)`, target.headingLevel);
    }
    target.blocks.push(block);
    target.byteSize += blockBytes;
    for (const ref of noteRefs) {
      target.noteIds.add(ref.noteId);
    }
  };

  let extractedUnits = 0;
  for (const item of topLevelItems) {
    const noteRefs: NoteRef[] = [];
    if (item.type === "paragraph") {
      const headingLevel = resolveHeadingLevel(item);
      const inlines = extractParagraphInlines(item, noteRefs, noteLabels);
      const text = plainTextOf(inlines).trim();
      if (text.length > 0) {
        const anchorId = `b-${String(globalBlockIndex)}`;
        globalBlockIndex += 1;

        if (headingLevel !== null) {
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
      const tableBlock = convertTableBlock({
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

  const usedSlugs = new Set<string>();
  const sections: IngestedLibrarySection[] = [];
  let totalBlocks = 0;

  for (const [sectionIndex, raw] of rawSections.entries()) {
    const baseSlug = slugifyHeading(raw.title, sectionIndex);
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
      title: raw.title.slice(0, 512),
      headingLevel: raw.headingLevel,
      parentSectionIndex: null,
      blocks: raw.blocks,
      notes: shardNotes,
      plainText: collectPlainText(raw.blocks, shardNotes),
    });
  }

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

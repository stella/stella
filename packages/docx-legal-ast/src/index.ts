import { panic } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { pushEach } from "@stll/collections";
import type {
  BlockContent,
  Endnote,
  Footnote,
  Hyperlink,
  Paragraph as FolioParagraph,
  ParagraphContent,
  Run,
  Style,
  Table as FolioTable,
  TrackedRunContent,
} from "@stll/docx-core/model";
import {
  type Block,
  type HeadingLevel,
  type Inline,
  plainTextOf,
  type TableCell,
} from "@stll/legal-ast/document-ast";

export type DocxNoteReference = {
  readonly noteId: string;
  readonly kind: "footnote" | "endnote";
  readonly rawId: number;
};

type DocxConvertedNote = {
  readonly noteId: string;
  readonly kind: "footnote" | "endnote";
  readonly label: string;
  readonly blocks: Block[];
};

type DocxHeadingResolution =
  | { readonly kind: "heading"; readonly level: HeadingLevel }
  | { readonly kind: "explicit-body-text" }
  | { readonly kind: "none" };

type InlineContent =
  ParagraphContent | TrackedRunContent | Hyperlink["children"][number];

const HEADING_STYLE_NAME_PATTERN =
  /^(?:heading|nadpis|überschrift|nagłówek|titre|encabezado|título|titolo|kop|rubrik|overskrift|címsor)\s*(\d+)$/iu;
const SHORT_HEADING_STYLE_NAME_PATTERN = /^h([1-6])(?:$|[\s_-])/iu;
const CHARACTER_STYLE_SUFFIX_PATTERN = /\bchar$/iu;
const IMPLICIT_HEADING_MAX_LENGTH = 160;

const parseHeadingStyleLevel = (value: string): HeadingLevel | null => {
  const trimmed = value.trim();
  if (trimmed.length === 0 || CHARACTER_STYLE_SUFFIX_PATTERN.test(trimmed)) {
    return null;
  }
  const match =
    HEADING_STYLE_NAME_PATTERN.exec(trimmed) ??
    SHORT_HEADING_STYLE_NAME_PATTERN.exec(trimmed);
  if (!match?.[1]) {
    return null;
  }
  const parsed = parseIntegerToken(match[1], { sign: "unsigned" }).unwrapOr(
    null,
  );
  return parsed !== null ? clampHeadingLevel(parsed) : null;
};

const PROVISION_LIST_SEPARATOR_PATTERN =
  /,\s*(?:§§?|čl\.|art\.|sec\.|\p{Nd}+)/iu;
const SECOND_SECTION_SIGN_PATTERN = /§.*§/u;

/**
 * Returns true when `plainText` is a concise standalone legal provision heading
 * (e.g. `§ 655`, `§ 1729 Pre-contractual liability`, `Art. 12 Scope`,
 * `Section 42 Definitions`, `المادة 12`), excluding comma-separated cross-reference
 * lists such as `§ 655, § 687, § 857`.
 */
export const isLegalProvisionHeadingText = (plainText: string): boolean => {
  const trimmed = plainText.trim();
  if (
    trimmed.length < 2 ||
    trimmed.length > IMPLICIT_HEADING_MAX_LENGTH ||
    trimmed.endsWith(";") ||
    trimmed.endsWith(",")
  ) {
    return false;
  }
  if (!IMPLICIT_PROVISION_HEADING_PATTERN.test(trimmed)) {
    return false;
  }
  if (PROVISION_LIST_SEPARATOR_PATTERN.test(trimmed)) {
    return false;
  }
  const withoutLeadingDoubleSign = trimmed.replace(/^§§\s*/u, "");
  if (SECOND_SECTION_SIGN_PATTERN.test(withoutLeadingDoubleSign)) {
    return false;
  }
  return true;
};

const IMPLICIT_DIVISION_HEADING_PATTERN =
  /^(?:chapter|part|title|subtitle|book|division|subdivision|subchapter|schedule|appendix|annex|volume|vol\.|kapitel|teil|buch|abschnitt|unterabschnitt|anhang|chapitre|partie|titre|sous-titre|livre|annexe|libro|título|capítulo|sección|parte|anexo|titolo|capo|sezione|allegato|seção|boek|afdeling|hoofdstuk|avdelning|kapittel|afsnit|kapitola|část|hlava|díl|oddíl|pododdíl|kniha|příloha|część|księga|tytuł|dział|rozdział|załącznik|rész|könyv|cím|fejezet|melléklet|osa|peatükk|jagu|skyrius|skirsnis|nodaļa|sadaļa|الباب|الفصل|القسم|الكتاب|الفرع|الملحق)\s+(?:\p{Nd}+|[ivxlcdm]+|\p{L}+)/iu;

const IMPLICIT_PROVISION_HEADING_PATTERN =
  /^(?:§§?\s*\p{Nd}+[a-z]{0,3}|art\.?\s*\p{Nd}+[a-z]?|article\s+\p{Nd}+[a-z]?|artikel\s+\p{Nd}+[a-z]?|articolo\s+\p{Nd}+[a-z]?|artículo\s+\p{Nd}+[a-z]?|artigo\s+\p{Nd}+[a-z]?|artykuł\s+\p{Nd}+[a-z]?|čl\.?\s*\p{Nd}+[a-z]?|článek\s+\p{Nd}+[a-z]?|článok\s+\p{Nd}+[a-z]?|section\s+\p{Nd}+[a-z]?|sec\.?\s*\p{Nd}+[a-z]?|ss?\.\s*\p{Nd}+[a-z]?|rule\s+\p{Nd}+[a-z]?|order\s+\p{Nd}+[a-z]?|regulation\s+\p{Nd}+[a-z]?|reg\.?\s*\p{Nd}+[a-z]?|clause\s+\p{Nd}+[a-z]?|المادة\s+\p{Nd}+)(?:\b|\s|$|(?=\p{P}))/iu;

export const isLegalDivisionHeadingText = (text: string): boolean =>
  IMPLICIT_DIVISION_HEADING_PATTERN.test(text);

/** Standalone labels can be followed by a separate title at the same outline level. */
export const isDocxHeadingLabel = (text: string): boolean =>
  /^(?:\p{Nd}+(?:\.\p{Nd}+)*\.?|[IVXLCDM]+\.|\p{Nd}+\/\p{Nd}{4}\s+\p{L}+\.)$/u.test(
    text,
  ) ||
  IMPLICIT_PROVISION_HEADING_PATTERN.exec(text)?.[0].trim() === text ||
  IMPLICIT_DIVISION_HEADING_PATTERN.exec(text)?.[0] === text;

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

/**
 * Resolves effective heading status for a Folio paragraph across direct
 * formatting and `basedOn` style inheritance. Explicit `bodyText` outline
 * levels stop style inheritance and prevent implicit heading promotion.
 */
export const createDocxHeadingResolver = (
  styles: readonly Style[] | undefined,
): ((paragraph: FolioParagraph) => DocxHeadingResolution) => {
  const byId = new Map<string, Style>();
  for (const style of styles ?? []) {
    byId.set(style.styleId, style);
  }
  const cache = new Map<string, DocxHeadingResolution>();

  const resolveStyleHeading = (
    styleId: string,
    visited: Set<string>,
  ): DocxHeadingResolution => {
    const cached = cache.get(styleId);
    if (cached !== undefined) {
      return cached;
    }
    if (visited.has(styleId)) {
      return { kind: "none" };
    }
    visited.add(styleId);

    const style = byId.get(styleId);
    if (!style) {
      const parsedLevel = parseHeadingStyleLevel(styleId);
      const resolved: DocxHeadingResolution =
        parsedLevel !== null
          ? { kind: "heading", level: parsedLevel }
          : { kind: "none" };
      cache.set(styleId, resolved);
      return resolved;
    }

    const outline = style.pPr?.outlineLevel;
    if (outline?.kind === "bodyText") {
      const resolved: DocxHeadingResolution = { kind: "explicit-body-text" };
      cache.set(styleId, resolved);
      return resolved;
    }
    if (outline?.kind === "heading") {
      const resolved: DocxHeadingResolution = {
        kind: "heading",
        level: clampHeadingLevel(outline.level + 1),
      };
      cache.set(styleId, resolved);
      return resolved;
    }

    const parsedLevel =
      (style.name ? parseHeadingStyleLevel(style.name) : null) ??
      parseHeadingStyleLevel(style.styleId);
    if (parsedLevel !== null) {
      const resolved: DocxHeadingResolution = {
        kind: "heading",
        level: parsedLevel,
      };
      cache.set(styleId, resolved);
      return resolved;
    }

    if (style.basedOn) {
      const inherited = resolveStyleHeading(style.basedOn, visited);
      cache.set(styleId, inherited);
      return inherited;
    }

    const none: DocxHeadingResolution = { kind: "none" };
    cache.set(styleId, none);
    return none;
  };

  return (paragraph: FolioParagraph): DocxHeadingResolution => {
    const directOutline = paragraph.formatting?.outlineLevel;
    if (directOutline?.kind === "bodyText") {
      return { kind: "explicit-body-text" };
    }
    if (directOutline?.kind === "heading") {
      return {
        kind: "heading",
        level: clampHeadingLevel(directOutline.level + 1),
      };
    }
    const styleId = paragraph.formatting?.styleId;
    if (!styleId) {
      return { kind: "none" };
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
  noteRefs: DocxNoteReference[],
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
        const supNode: Inline = {
          type: "superscript",
          children: [{ type: "text", text: `[${label}]` }],
        };
        inlines.push(
          run.formatting?.bold
            ? { type: "bold", children: [supNode] }
            : supNode,
        );
        break;
      }
      case "endnoteRef": {
        const noteId = `en:${String(part.id)}`;
        noteRefs.push({ noteId, kind: "endnote", rawId: part.id });
        const label = noteLabels.get(noteId) ?? `e${String(part.id)}`;
        const supNode: Inline = {
          type: "superscript",
          children: [{ type: "text", text: `[${label}]` }],
        };
        inlines.push(
          run.formatting?.bold
            ? { type: "bold", children: [supNode] }
            : supNode,
        );
        break;
      }
      case "noBreakHyphen":
        inlines.push({ type: "text", text: "\u2011" });
        break;
      case "softHyphen":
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
        panic("Unhandled run content in DOCX legal-ast conversion");
    }
  }
  return inlines;
};

export const extractDocxParagraphInlines = (
  paragraph: FolioParagraph,
  noteRefs: DocxNoteReference[],
  noteLabels: ReadonlyMap<string, string>,
): Inline[] => {
  const inlines: Inline[] = [];

  const visit = (items: readonly InlineContent[], target: Inline[]): void => {
    for (const item of items) {
      switch (item.type) {
        case "run":
          pushEach(target, extractRunInlines(item, noteRefs, noteLabels));
          break;
        case "hyperlink": {
          const childInlines: Inline[] = [];
          visit(item.children, childInlines);
          if (childInlines.length > 0 && item.href) {
            target.push({
              type: "link",
              href: item.href,
              children: childInlines,
            });
          } else {
            pushEach(target, childInlines);
          }
          break;
        }
        case "complexField":
          for (const run of item.fieldResult) {
            pushEach(target, extractRunInlines(run, noteRefs, noteLabels));
          }
          break;
        case "simpleField":
        case "inlineSdt":
        case "inlineWrapper":
        case "insertion":
        case "moveTo":
          visit(item.content, target);
          break;
        case "mathEquation":
          if (item.plainText) {
            target.push({ type: "text", text: item.plainText });
          }
          break;
        case "preservedInline":
          if (item.text) {
            target.push({ type: "text", text: item.text });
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
          panic("Unhandled paragraph content in DOCX legal-ast conversion");
      }
    }
  };

  visit(paragraph.content, inlines);
  return inlines;
};

export const flattenDocxBlockContent = (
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
        pushEach(result, flattenDocxBlockContent(item.content));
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
        panic("Unhandled block content in DOCX legal-ast conversion");
    }
  }
  return result;
};

export const convertDocxNoteEntries = (
  entries: readonly (Footnote | Endnote)[] | undefined,
  kind: "footnote" | "endnote",
  noteLabels: Map<string, string>,
): Map<string, DocxConvertedNote> => {
  const map = new Map<string, DocxConvertedNote>();
  let sequence = 0;
  for (const entry of entries ?? []) {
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
    const items = flattenDocxBlockContent(entry.content);
    let blockIdx = 0;
    for (const item of items) {
      if (item.type === "paragraph") {
        const nestedRefs: DocxNoteReference[] = [];
        const inlines = extractDocxParagraphInlines(
          item,
          nestedRefs,
          noteLabels,
        );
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

export const convertDocxTableToBlock = ({
  table,
  anchorId,
  noteRefs,
  noteLabels,
}: {
  table: FolioTable;
  anchorId: string;
  noteRefs: DocxNoteReference[];
  noteLabels: ReadonlyMap<string, string>;
}): Block | null => {
  const rows: TableCell[][] = [];
  for (const [rowIndex, row] of table.rows.entries()) {
    const cells: TableCell[] = [];
    for (const cell of row.cells) {
      const paragraphs = flattenDocxBlockContent(cell.content).filter(
        (item): item is FolioParagraph => item.type === "paragraph",
      );
      const cellInlines: Inline[] = [];
      for (const [pIndex, paragraph] of paragraphs.entries()) {
        const part = extractDocxParagraphInlines(
          paragraph,
          noteRefs,
          noteLabels,
        );
        if (part.length === 0) {
          continue;
        }
        if (pIndex > 0 && cellInlines.length > 0) {
          cellInlines.push({ type: "line-break" });
        }
        pushEach(cellInlines, part);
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
  const plainText = rows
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
    plainText,
    rows,
  };
};

const inlineHasBoldText = (
  inlines: readonly Inline[],
  insideBold: boolean,
): { hasText: boolean; allBold: boolean } => {
  let hasText = false;
  let allBold = true;
  for (const node of inlines) {
    switch (node.type) {
      case "text":
        if (node.text.trim().length > 0) {
          hasText = true;
          if (!insideBold) {
            allBold = false;
          }
        }
        break;
      case "bold": {
        const nested = inlineHasBoldText(node.children, true);
        if (nested.hasText) {
          hasText = true;
          if (!nested.allBold) {
            allBold = false;
          }
        }
        break;
      }
      case "italic":
      case "underline":
      case "superscript":
      case "subscript":
      case "link":
      case "citation": {
        const nested = inlineHasBoldText(node.children, insideBold);
        if (nested.hasText) {
          hasText = true;
          if (!nested.allBold) {
            allBold = false;
          }
        }
        break;
      }
      case "line-break":
      case "page-anchor":
      case "gap":
        break;
      default:
        node satisfies never;
        panic("Unhandled inline node while checking bold formatting");
    }
  }
  return { hasText, allBold };
};

export const isAllBoldInlines = (inlines: readonly Inline[]): boolean => {
  const { hasText, allBold } = inlineHasBoldText(inlines, false);
  return hasText && allBold;
};

/**
 * Infers a structural heading level for legal reference documents whose
 * division or provision headings (e.g. `§ 51`, `Art. 6`, `Chapter II`,
 * `الفصل ١`) are formatted as standalone bold paragraphs without Word Heading
 * styles.
 */
export const inferImplicitLegalHeadingLevel = (
  inlines: readonly Inline[],
  plainText: string,
): HeadingLevel | null => {
  if (
    plainText.length < 2 ||
    plainText.length > IMPLICIT_HEADING_MAX_LENGTH ||
    plainText.endsWith(";") ||
    !isAllBoldInlines(inlines)
  ) {
    return null;
  }
  if (isLegalDivisionHeadingText(plainText)) {
    return 1;
  }
  if (isLegalProvisionHeadingText(plainText)) {
    return 2;
  }
  return null;
};

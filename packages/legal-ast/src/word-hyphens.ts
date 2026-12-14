/**
 * Word's own hyphen codes, read once for every reader.
 *
 * Word stores its two hyphen characters under control codes of its own, and
 * text a publisher exports from a Word document can keep them: 0x1E is the
 * non-breaking hyphen (`není-li`, a hyphen a line never breaks at) and 0x1F
 * the optional hyphen (where a line may break inside a word; it prints
 * nothing unless it does). Word's DOCX and RTF forms spell the non-breaking
 * hyphen as `w:noBreakHyphen` and `\_`, and the readers of those forms emit
 * {@link WORD_NON_BREAKING_HYPHEN} for it.
 *
 * The codes read as U+2011 and as nothing. The ingestion boundary applies
 * {@link normalizeWordHyphens} to every text a decision carries, so a reader
 * that never sees the codes needs nothing; a reader that matches or joins
 * text before that boundary applies it first. Nowhere else spells the codes
 * or the character the first stands for.
 *
 * Unicode's own soft hyphen (U+00AD) is not one of these codes: it is a
 * printable character a reader keeps or drops on its own terms.
 *
 * {@link mapDecisionTexts} is the one walk over every text a decision
 * carries; the boundary's other text readings use it too.
 */

import { panic } from "better-result";

import type {
  Block,
  DocumentAst,
  DocumentAstMetadata,
  TableCell,
} from "./document-ast.js";
import type { DecisionSection, EmptyAst } from "./document-types.js";
import type { Inline } from "./inline.js";

/** What Word's non-breaking hyphen reads as. */
export const WORD_NON_BREAKING_HYPHEN = "‑";

/** What Word's optional hyphen reads as: nothing. */
export const WORD_OPTIONAL_HYPHEN = "";

const NON_BREAKING_HYPHEN_CODE = String.fromCodePoint(0x1e);
const OPTIONAL_HYPHEN_CODE = String.fromCodePoint(0x1f);

/** `text` with Word's hyphen codes read; `text` itself when it has none. */
export const normalizeWordHyphens = (text: string): string =>
  text.includes(NON_BREAKING_HYPHEN_CODE) || text.includes(OPTIONAL_HYPHEN_CODE)
    ? text
        .replaceAll(NON_BREAKING_HYPHEN_CODE, () => WORD_NON_BREAKING_HYPHEN)
        .replaceAll(OPTIONAL_HYPHEN_CODE, () => WORD_OPTIONAL_HYPHEN)
    : text;

/** `items` mapped, or `items` itself when no item changed. */
const mapSame = <T>(items: T[], map: (item: T) => T): T[] => {
  let mapped: T[] | undefined;
  for (const [index, item] of items.entries()) {
    const next = map(item);
    if (next !== item && mapped === undefined) {
      mapped = items.slice(0, index);
    }
    mapped?.push(next);
  }
  return mapped ?? items;
};

/** The texts a parsed decision carries: its full text, AST and sections. */
type DecisionText = {
  fulltext?: string | undefined;
  documentAst: DocumentAst | EmptyAst;
  sections?: DecisionSection[] | undefined;
};

const isDocumentAst = (ast: DocumentAst | EmptyAst): ast is DocumentAst =>
  "blocks" in ast;

/** A reading of one text: the text itself when the reading changes nothing. */
type TextReading = (text: string) => string;

const inlineReader = (read: TextReading) => {
  const readInline = (inline: Inline): Inline => {
    switch (inline.type) {
      case "text": {
        const text = read(inline.text);
        return text === inline.text ? inline : { ...inline, text };
      }
      case "line-break":
        return inline;
      case "page-anchor": {
        const label = read(inline.label);
        return label === inline.label ? inline : { ...inline, label };
      }
      case "bold":
      case "italic":
      case "underline":
      case "superscript":
      case "subscript":
      case "link": {
        const children = mapSame(inline.children, readInline);
        return children === inline.children ? inline : { ...inline, children };
      }
      case "citation": {
        const cite = read(inline.cite);
        const children = mapSame(inline.children, readInline);
        if (inline.pin === undefined) {
          return cite === inline.cite && children === inline.children
            ? inline
            : { ...inline, cite, children };
        }
        const raw = read(inline.pin.raw);
        return cite === inline.cite &&
          children === inline.children &&
          raw === inline.pin.raw
          ? inline
          : {
              ...inline,
              cite,
              children,
              pin: raw === inline.pin.raw ? inline.pin : { ...inline.pin, raw },
            };
      }
      default:
        inline satisfies never;
        return panic("Unhandled inline kind");
    }
  };
  return readInline;
};

const blockReader = (read: TextReading) => {
  const readInline = inlineReader(read);
  const readCell = (cell: TableCell): TableCell => {
    const inlines = mapSame(cell.inlines, readInline);
    const plainText = read(cell.plainText);
    return inlines === cell.inlines && plainText === cell.plainText
      ? cell
      : { ...cell, inlines, plainText };
  };
  const readNote = <T extends { note?: { label: string } | undefined }>(
    block: T,
  ): T["note"] => {
    if (block.note === undefined) {
      return undefined;
    }
    const label = read(block.note.label);
    return label === block.note.label ? block.note : { ...block.note, label };
  };
  return (block: Block): Block => {
    const plainText = read(block.plainText);
    switch (block.type) {
      case "heading": {
        const inlines = mapSame(block.inlines, readInline);
        return inlines === block.inlines && plainText === block.plainText
          ? block
          : { ...block, inlines, plainText };
      }
      case "paragraph": {
        const inlines = mapSame(block.inlines, readInline);
        const note = readNote(block);
        return inlines === block.inlines &&
          plainText === block.plainText &&
          note === block.note
          ? block
          : {
              ...block,
              inlines,
              plainText,
              ...(note === undefined ? {} : { note }),
            };
      }
      case "table": {
        const rows = mapSame(block.rows, (row) => mapSame(row, readCell));
        const note = readNote(block);
        return rows === block.rows &&
          plainText === block.plainText &&
          note === block.note
          ? block
          : {
              ...block,
              rows,
              plainText,
              ...(note === undefined ? {} : { note }),
            };
      }
      case "image": {
        const alt = block.alt === undefined ? undefined : read(block.alt);
        return alt === block.alt && plainText === block.plainText
          ? block
          : { ...block, plainText, ...(alt === undefined ? {} : { alt }) };
      }
      default:
        block satisfies never;
        return panic("Unhandled block kind");
    }
  };
};

const metadataReader =
  (read: TextReading) =>
  (metadata: DocumentAstMetadata): DocumentAstMetadata => {
    const readNullable = (text: string | null): string | null =>
      text === null ? null : read(text);
    if (metadata.type === "guidance") {
      const title = read(metadata.title);
      const reference = readNullable(metadata.reference);
      const name = read(metadata.issuer.name);
      return title === metadata.title &&
        reference === metadata.reference &&
        name === metadata.issuer.name
        ? metadata
        : {
            ...metadata,
            title,
            reference,
            issuer:
              name === metadata.issuer.name
                ? metadata.issuer
                : { ...metadata.issuer, name },
          };
    }
    const caseNumber = readNullable(metadata.caseNumber);
    const ecli = readNullable(metadata.ecli);
    const court = readNullable(metadata.court);
    const decisionType = readNullable(metadata.decisionType);
    const keywords = mapSame(metadata.keywords, read);
    const statutes = mapSame(metadata.statutes, read);
    return caseNumber === metadata.caseNumber &&
      ecli === metadata.ecli &&
      court === metadata.court &&
      decisionType === metadata.decisionType &&
      keywords === metadata.keywords &&
      statutes === metadata.statutes
      ? metadata
      : {
          ...metadata,
          caseNumber,
          ecli,
          court,
          decisionType,
          keywords,
          statutes,
        };
  };

const sectionReader =
  (read: TextReading) =>
  (section: DecisionSection): DecisionSection => {
    const title = section.title === null ? null : read(section.title);
    const text = read(section.text);
    return title === section.title && text === section.text
      ? section
      : { ...section, title, text };
  };

/**
 * `read` applied to every text a decision carries: the full text, every
 * text node, block and cell text, note label, image alt text, printed
 * citation and metadata text of the AST, and the sections. The decision
 * itself, unchanged, when `read` changes none of them.
 */
export const mapDecisionTexts = (read: TextReading) => {
  const readBlock = blockReader(read);
  const readMetadata = metadataReader(read);
  const readSection = sectionReader(read);
  const readAst = <T extends DocumentAst>(ast: T): T => {
    const blocks = mapSame(ast.blocks, readBlock);
    const metadata = readMetadata(ast.metadata);
    return blocks === ast.blocks && metadata === ast.metadata
      ? ast
      : { ...ast, blocks, metadata };
  };
  return <T extends DecisionText>(decision: T): T => {
    const fulltext =
      decision.fulltext === undefined ? undefined : read(decision.fulltext);
    const ast = decision.documentAst;
    const documentAst = isDocumentAst(ast) ? readAst(ast) : ast;
    const sections =
      decision.sections === undefined
        ? undefined
        : mapSame(decision.sections, readSection);
    if (
      fulltext === decision.fulltext &&
      documentAst === ast &&
      sections === decision.sections
    ) {
      return decision;
    }
    return {
      ...decision,
      ...(fulltext === undefined ? {} : { fulltext }),
      ...(sections === undefined ? {} : { sections }),
      documentAst,
    };
  };
};

/**
 * `decision` with Word's hyphen codes read in every text it carries. The
 * decision itself, unchanged, when none of them holds a code.
 */
export const normalizeWordHyphensInDecision =
  mapDecisionTexts(normalizeWordHyphens);

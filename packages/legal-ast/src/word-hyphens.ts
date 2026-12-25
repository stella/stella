// parser-output-unchanged: passes on the statute text gap, an inline no decision parser writes; every other inline is read as before.
// parser-output-unchanged: [case-law-citations] the gap is written for statutes only; citation extraction reads decisions, which refuse it.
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
export const WORD_NON_BREAKING_HYPHEN = "\u2011";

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

const inlineWithWordHyphens = (inline: Inline): Inline => {
  switch (inline.type) {
    case "text": {
      const text = normalizeWordHyphens(inline.text);
      return text === inline.text ? inline : { ...inline, text };
    }
    case "line-break":
    case "gap":
      return inline;
    case "page-anchor": {
      const label = normalizeWordHyphens(inline.label);
      return label === inline.label ? inline : { ...inline, label };
    }
    case "bold":
    case "italic":
    case "underline":
    case "superscript":
    case "subscript":
    case "link": {
      const children = mapSame(inline.children, inlineWithWordHyphens);
      return children === inline.children ? inline : { ...inline, children };
    }
    case "citation": {
      const cite = normalizeWordHyphens(inline.cite);
      const children = mapSame(inline.children, inlineWithWordHyphens);
      if (inline.pin === undefined) {
        return cite === inline.cite && children === inline.children
          ? inline
          : { ...inline, cite, children };
      }
      const raw = normalizeWordHyphens(inline.pin.raw);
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

const cellWithWordHyphens = (cell: TableCell): TableCell => {
  const inlines = mapSame(cell.inlines, inlineWithWordHyphens);
  const plainText = normalizeWordHyphens(cell.plainText);
  return inlines === cell.inlines && plainText === cell.plainText
    ? cell
    : { ...cell, inlines, plainText };
};

const noteWithWordHyphens = <
  T extends { note?: { label: string } | undefined },
>(
  block: T,
): T["note"] => {
  if (block.note === undefined) {
    return undefined;
  }
  const label = normalizeWordHyphens(block.note.label);
  return label === block.note.label ? block.note : { ...block.note, label };
};

const blockWithWordHyphens = (block: Block): Block => {
  const plainText = normalizeWordHyphens(block.plainText);
  switch (block.type) {
    case "heading": {
      const inlines = mapSame(block.inlines, inlineWithWordHyphens);
      return inlines === block.inlines && plainText === block.plainText
        ? block
        : { ...block, inlines, plainText };
    }
    case "paragraph": {
      const inlines = mapSame(block.inlines, inlineWithWordHyphens);
      const note = noteWithWordHyphens(block);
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
      const rows = mapSame(block.rows, (row) =>
        mapSame(row, cellWithWordHyphens),
      );
      const note = noteWithWordHyphens(block);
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
      const alt =
        block.alt === undefined ? undefined : normalizeWordHyphens(block.alt);
      return alt === block.alt && plainText === block.plainText
        ? block
        : { ...block, plainText, ...(alt === undefined ? {} : { alt }) };
    }
    default:
      block satisfies never;
      return panic("Unhandled block kind");
  }
};

const nullableWithWordHyphens = (text: string | null): string | null =>
  text === null ? null : normalizeWordHyphens(text);

const metadataWithWordHyphens = (
  metadata: DocumentAstMetadata,
): DocumentAstMetadata => {
  if (metadata.type === "guidance") {
    const title = normalizeWordHyphens(metadata.title);
    const reference = nullableWithWordHyphens(metadata.reference);
    const name = normalizeWordHyphens(metadata.issuer.name);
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
  const caseNumber = nullableWithWordHyphens(metadata.caseNumber);
  const ecli = nullableWithWordHyphens(metadata.ecli);
  const court = nullableWithWordHyphens(metadata.court);
  const decisionType = nullableWithWordHyphens(metadata.decisionType);
  const keywords = mapSame(metadata.keywords, normalizeWordHyphens);
  const statutes = mapSame(metadata.statutes, normalizeWordHyphens);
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

const isDocumentAst = (ast: DocumentAst | EmptyAst): ast is DocumentAst =>
  "blocks" in ast;

/** `ast` with Word's hyphen codes read in its blocks and metadata. */
const astWithWordHyphens = <T extends DocumentAst>(ast: T): T => {
  const blocks = mapSame(ast.blocks, blockWithWordHyphens);
  const metadata = metadataWithWordHyphens(ast.metadata);
  return blocks === ast.blocks && metadata === ast.metadata
    ? ast
    : { ...ast, blocks, metadata };
};

const sectionWithWordHyphens = (section: DecisionSection): DecisionSection => {
  const title =
    section.title === null ? null : normalizeWordHyphens(section.title);
  const text = normalizeWordHyphens(section.text);
  return title === section.title && text === section.text
    ? section
    : { ...section, title, text };
};

/** The texts a parsed decision carries: its full text, AST and sections. */
type DecisionText = {
  fulltext?: string | undefined;
  documentAst: DocumentAst | EmptyAst;
  sections?: DecisionSection[] | undefined;
};

/**
 * `decision` with Word's hyphen codes read in every text it carries: the
 * full text, every text node, block and cell text, note label, image alt
 * text, printed citation and metadata text of the AST, and the sections.
 * The decision itself, unchanged, when none of them holds a code.
 */
export const normalizeWordHyphensInDecision = <T extends DecisionText>(
  decision: T,
): T => {
  const fulltext =
    decision.fulltext === undefined
      ? undefined
      : normalizeWordHyphens(decision.fulltext);
  const ast = decision.documentAst;
  const documentAst = isDocumentAst(ast) ? astWithWordHyphens(ast) : ast;
  const sections =
    decision.sections === undefined
      ? undefined
      : mapSame(decision.sections, sectionWithWordHyphens);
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

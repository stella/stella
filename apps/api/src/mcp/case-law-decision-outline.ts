import { panic, Result } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import type { ReadDecisionTextFields } from "@stll/api-contract/case-law-text-field";
import { decisionBodyContent } from "@stll/decision-reader/reader-text-pieces.logic";
import { headingPathsByAnchor } from "@stll/legal-ast";
import { courtParagraphNumber } from "@stll/legal-ast/court-paragraph-number";
import {
  type Block,
  type DocumentAst,
  documentParts,
} from "@stll/legal-ast/document-ast";

import { corpusBlockTextProjection } from "@/api/lib/case-law/corpus-plain-text";
import { parseCachedDecisionAst } from "@/api/lib/case-law/decision-ast-normalization";
import { resolvedDecisionBodyOf } from "@/api/lib/case-law/decision-body-payload";
import {
  resolveTextWindowBounds,
  toPlainCorpusText,
} from "@/api/mcp/tool-utils";

const OUTLINE_LIMIT = 100;
// A navigation label, not a preview: a numbered paragraph is named by its
// opening words, and a hundred long openings would outweigh the page itself.
const TITLE_LIMIT = 80;
const NUMBERED_SECTION = /^(?:[IVXLCDM]+[.)]|\d+[.)]|\[\d+\])(?:\s|$)/u;
// Anonymised names print as capital initials, and `M.`, `L.`, `D.`, `C.`
// (or `V.`, `I.`) read as Roman numerals. A run of two initials that goes on
// in lower case or after a comma ("M. T. poznała", "M. D., poszukując") is a
// party. A lone `L.`, `C.`, `D.` or `M.` that goes on in lower case, after a
// comma or with a second initial ("M. T. Pozwana") is one too: those numerals
// never open a lettered subsection. "I. zasądza" (a lone I, V or X) and
// "I. A. Stan" (a numeral, then a lettered subsection) stay sections.
const ANONYMISED_INITIALS =
  /^(?:\p{Lu}\.\s*){2,}(?:[,;:]|\p{Ll})|^[LCDM]\.\s*(?:[,;:]|\p{Ll}|\p{Lu}\.)/u;
// `I.`, `V.` or `X.` followed by a letter: a lettered subsection or a party's
// initials. Only the text tells them apart.
const LETTERED_SUBSECTION = /^([IVX])\.\s*(\p{Lu})\.\s/u;

const letteredKey = (numeral: string, letter: string): string =>
  `${numeral}.${letter}`;

/**
 * The numeral-and-letter pairs the text prints. Lettered subsections come in
 * runs ("I. A.", "I. B."), while a party's initials stand alone, so a pair
 * whose neighbouring letter also opens a line is a subsection.
 */
const letteredSubsections = (text: string): ReadonlySet<string> => {
  const keys = new Set<string>();
  for (const line of text.matchAll(/[^\r\n]+/gu)) {
    const match = LETTERED_SUBSECTION.exec(line[0].trim());
    if (match?.[1] !== undefined && match[2] !== undefined) {
      keys.add(letteredKey(match[1], match[2]));
    }
  }
  return keys;
};

const inLetteredRun = (
  title: string,
  lettered: ReadonlySet<string>,
): boolean => {
  const match = LETTERED_SUBSECTION.exec(title);
  const numeral = match?.[1];
  const code = match?.[2]?.codePointAt(0);
  if (numeral === undefined || code === undefined) {
    return false;
  }
  return [code - 1, code + 1].some((neighbour) =>
    lettered.has(letteredKey(numeral, String.fromCodePoint(neighbour))),
  );
};

const opensNumberedSection = (
  title: string,
  lettered: ReadonlySet<string>,
): boolean =>
  NUMBERED_SECTION.test(title) &&
  (!ANONYMISED_INITIALS.test(title) || inLetteredRun(title, lettered));

/** A block found in the served plain text, with where it sits there. */
export type LocatedDecisionBlock = {
  otherEdition?: string;
  anchorId: string | null;
  number?: number | undefined;
  end: number;
  start: number;
  text: string;
  type: Block["type"];
  headingPath: string[];
  label: string | null;
};

export const printedParagraphLabel = (text: string): string | null => {
  const match = /^\s*(?:\[(\d+)\]|(\d+)\.)(?:\s|$)/u.exec(text);
  return match?.[1] ?? match?.[2] ?? null;
};

/** The paragraph numbers the parser recovered as structure. */
const courtNumbersOf = (blocks: readonly Block[]): ReadonlySet<number> =>
  new Set(
    blocks.flatMap((block) => {
      const number = courtParagraphNumber(block);
      return number === null ? [] : [number];
    }),
  );

/**
 * A located block's label: the court's number where the parser recovered
 * one, else the number a paragraph prints at its start.
 *
 * A printed number that is also one of the court's structural numbers is
 * not a label: the figure opening a heading (`2. The provisional
 * nature…`), a quoted provision (`2. The adequacy of…`) or a list item
 * (`1) disciplinary proceedings:`) would otherwise name a second
 * "paragraph 2". A heading is never labelled as a paragraph.
 */
const blockLabel = ({
  text,
  block,
  number,
  courtNumbers,
}: {
  block: Block;
  text: string;
  number: number | null;
  courtNumbers: ReadonlySet<number>;
}): string | null => {
  if (number !== null) {
    return String(number);
  }
  const printed =
    block.type === "paragraph" ? printedParagraphLabel(text) : null;
  if (printed === null) {
    return null;
  }
  const printedNumber = parseIntegerToken(printed, { sign: "unsigned" });
  return Result.isOk(printedNumber) && courtNumbers.has(printedNumber.value)
    ? null
    : printed;
};

/**
 * Every block with text, located in the served plain text in document order.
 * The plain text is built from these blocks, so each is found after the one
 * before it; a block that cannot be found (a fallback text that differs) is
 * left out rather than guessed at.
 */
export const locateDecisionBlocks = (
  blocks: readonly Block[],
  text: string,
): LocatedDecisionBlock[] => {
  const located: LocatedDecisionBlock[] = [];
  const paths = headingPathsByAnchor(blocks);
  const courtNumbers = courtNumbersOf(blocks);
  const project = corpusBlockTextProjection(blocks);
  let offset = 0;
  for (const block of blocks) {
    const blockText = project(block);
    const found = text.indexOf(blockText, offset);
    if (blockText.length === 0 || found === -1) {
      continue;
    }
    offset = found + blockText.length;
    const number = courtParagraphNumber(block);
    located.push({
      anchorId: block.anchorId,
      ...(number === null ? {} : { number }),
      end: offset,
      start: found,
      text: blockText,
      type: block.type,
      headingPath: (
        paths.get(block.anchorId) ??
        panic("Every AST anchor has a heading path")
      ).map(({ title }) => title),
      label: blockLabel({ block, number, courtNumbers, text: blockText }),
    });
  }
  return located;
};

/** Mark exports without putting editorial labels in the searchable or quotable text. */
export const decisionEditions = (ast: DocumentAst) => {
  const { primary, editions } = documentParts(ast);
  if (editions.length === 0) {
    return null;
  }
  const project = (blocks: Block[]) =>
    toPlainCorpusText({ blocks, fulltext: null }) ?? panic("Missing AST text");
  const primaryText = project(primary);
  let text = primaryText;
  const parts = [
    { blocks: primary, text: primaryText, start: 0, sourceRowId: null },
    ...editions.map(({ blocks, sourceRowId }) => {
      text += "\n\n[Further text of this decision from the source]\n\n";
      const part = {
        blocks,
        sourceRowId,
        text: project(blocks),
        start: text.length,
      };
      text += part.text;
      return part;
    }),
  ];
  return { primary, primaryText, text, parts };
};

type DecisionBodyTextRead = {
  documentAst: unknown;
  fulltext: string | null;
  textFields: ReadDecisionTextFields;
};

/** Keep AST text behavior while including the reader's plaintext fallback. */
export const decisionBodyText = (read: DecisionBodyTextRead) => {
  const resolved = resolvedDecisionBodyOf(read);
  const ast = resolved?.ast ?? parseCachedDecisionAst(read.documentAst);
  if (ast === null || ast.blocks.length === 0) {
    return { blocks: null, text: read.fulltext, editions: null };
  }
  const editions = decisionEditions(ast);
  if (editions) {
    return { blocks: ast.blocks, text: editions.text, editions };
  }
  const projection =
    resolved?.projection ??
    decisionBodyContent({
      ast,
      fulltext: read.fulltext,
      textFields: read.textFields,
    });
  // An AST with no printed text already used the plaintext source, page
  // boundaries and outline behavior. Keep that existing response shape.
  if (projection.content.type === "fulltext") {
    const previousText = toPlainCorpusText({
      blocks: ast.blocks,
      fulltext: null,
    });
    if (previousText === null || previousText.length === 0) {
      return { blocks: null, text: read.fulltext, editions: null };
    }
  }
  const parsedBlocks = ast.blocks;
  const selectedBlocks =
    projection.content.type === "fulltext"
      ? [...ast.blocks, ...projection.fulltextBlocks]
      : parsedBlocks;
  const astText = toPlainCorpusText({ blocks: selectedBlocks, fulltext: null });
  const blocks = astText !== null && astText.length > 0 ? selectedBlocks : null;
  return {
    blocks,
    text: blocks === null ? read.fulltext : astText,
    editions: null,
  };
};

/**
 * The same body in the words the search index holds: no paragraph signs and
 * no note labels, so a hit's own excerpt is found in it.
 */
export const decisionIndexText = (read: DecisionBodyTextRead): string => {
  const { blocks, editions, text } = decisionBodyText(read);
  if (blocks === null) {
    return text ?? "";
  }
  return (editions?.parts ?? [{ blocks }])
    .flatMap((part) =>
      part.blocks.map(corpusBlockTextProjection(part.blocks, "index")),
    )
    .filter((blockText) => blockText.length > 0)
    .join("\n\n");
};

type DecisionOutlineOptions = {
  blocks: readonly Block[] | null;
  text: string;
};

type DecisionOutlineEntry = {
  /** The reader's fragment for the block the entry opens, when it has one. */
  anchorId: string | null;
  number?: number | undefined;
  /** Where the entry starts in the served plain text. */
  start: number;
  title: string;
};

type DecisionOutlineResult = {
  entries: DecisionOutlineEntry[];
  numberedEntriesTruncated: boolean;
};

/** A numbered passage the outline may name, in served-text order. */
type NumberedCandidate = {
  anchorId: string | null;
  number?: number | undefined;
  start: number;
  title: string;
};

/**
 * The court's numbered paragraphs, where the parser recovered the
 * numbering: each block that carries a number, titled by its opening words.
 */
const structuralNumberedCandidates = (
  located: readonly LocatedDecisionBlock[],
): NumberedCandidate[] =>
  located.flatMap((block) =>
    block.number === undefined
      ? []
      : [
          {
            anchorId: block.anchorId,
            number: block.number,
            start: block.start,
            title: block.text.split(/\r?\n/u, 1)[0]?.trim() ?? "",
          },
        ],
  );

/**
 * Lines of the served text that open with a section or paragraph marker,
 * where the parser recovered no numbering and the text is all there is. A
 * line inside a heading block is the heading's, which travels already.
 */
const printedNumberedCandidates = (
  located: readonly LocatedDecisionBlock[],
  text: string,
): NumberedCandidate[] => {
  const candidates: NumberedCandidate[] = [];
  const lettered = letteredSubsections(text);
  let blockIndex = 0;
  for (const line of text.matchAll(/[^\r\n]+/gu)) {
    const title = line[0].trim();
    if (!opensNumberedSection(title, lettered)) {
      continue;
    }
    const start = line.index + line[0].indexOf(title);
    let block = located.at(blockIndex);
    while (block !== undefined && block.end <= start) {
      blockIndex += 1;
      block = located.at(blockIndex);
    }
    const enclosingBlock =
      block !== undefined && block.start <= start ? block : undefined;
    if (enclosingBlock?.type === "heading") {
      continue;
    }
    candidates.push({
      anchorId: enclosingBlock?.anchorId ?? null,
      ...(enclosingBlock?.number !== undefined
        ? { number: enclosingBlock.number }
        : {}),
      start,
      title,
    });
  }
  return candidates;
};

export const decisionOutline = ({
  blocks,
  text,
}: DecisionOutlineOptions): DecisionOutlineResult => {
  const located = blocks === null ? [] : locateDecisionBlocks(blocks, text);
  const entries = new Map<number, DecisionOutlineEntry>();
  let numberedEntriesTruncated = false;
  for (const block of located) {
    if (block.type === "heading") {
      entries.set(block.start, {
        anchorId: block.anchorId,
        start: block.start,
        title: block.text,
      });
    }
  }
  // AST headings always travel verbatim; numbered passages fill the
  // remaining navigation budget. Where the parser recovered the court's
  // numbering, the numbered passages are its paragraphs: a line that still
  // opens with a figure there is a quoted provision or a list item
  // (`2. The adequacy of…`, `1) disciplinary proceedings:`), not a section.
  const numbered =
    blocks !== null && courtNumbersOf(blocks).size > 0
      ? structuralNumberedCandidates(located)
      : printedNumberedCandidates(located, text);
  for (const { title, ...candidate } of numbered) {
    if (entries.has(candidate.start)) {
      continue;
    }
    if (entries.size >= OUTLINE_LIMIT) {
      numberedEntriesTruncated = true;
      continue;
    }
    entries.set(candidate.start, {
      ...candidate,
      title: title.slice(
        0,
        resolveTextWindowBounds({ text: title, offset: 0, size: TITLE_LIMIT })
          .end,
      ),
    });
  }
  return {
    entries: [...entries.values()].toSorted(
      (left, right) => left.start - right.start,
    ),
    numberedEntriesTruncated,
  };
};

/**
 * Extract plain-text content from a DOCX for AI context, annotated with block
 * directive metadata. Markdown extraction now lives in `@stll/folio-core`
 * (`docxToMarkdown`), which owns the DOCX parser and its full fidelity.
 */

import type {
  ExtractedDocument,
  ExtractedParagraph,
  FieldMeta,
} from "@stll/docx-engine/types";
import type { ExtractedDocxParagraph } from "@stll/folio-core/server";
import {
  blockDirectiveLinePattern,
  isBlockDirectiveKind,
} from "@stll/template-conditions";

import { extractScannedDocxText } from "@/api/lib/file-scan/document-parsers";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";

// ── Directive detection ─────────────────────────────────

/** Matches a block tag as the sole paragraph content. */
const DIRECTIVE_RE = blockDirectiveLinePattern();

const directiveCandidate = ({
  tableRow,
  text,
}: ExtractedDocxParagraph): string => {
  if (tableRow?.kind !== "cells") {
    return text;
  }

  // Folio renders a source table row as `| cell | cell |`. Removing only the
  // two outer delimiters lets a sole-cell directive retain its semantics;
  // internal delimiters remain, so mixed-content rows cannot become blocks.
  return text.startsWith("|") && text.endsWith("|")
    ? text.slice(1, -1).trim()
    : text;
};

// ── Public API ───────────────────────────────────────────

const annotateDirective = (
  extractedParagraph: ExtractedDocxParagraph,
): ExtractedParagraph => {
  const paragraph: ExtractedParagraph = { ...extractedParagraph };
  const directiveMatch = DIRECTIVE_RE.exec(
    directiveCandidate(extractedParagraph),
  );
  if (!directiveMatch) {
    return paragraph;
  }

  paragraph.isDirective = true;
  const tag = directiveMatch.groups?.["tag"];
  const expression = directiveMatch.groups?.["expr"];
  if (isBlockDirectiveKind(tag)) {
    paragraph.directiveKind = tag;
  }
  if (expression !== undefined) {
    paragraph.directiveExpression = expression.trim();
  }
  return paragraph;
};

export const extractDocxDocument = async (
  file: ScannedFile,
  options?: {
    readonly signal?: AbortSignal | undefined;
    readonly deadlineAtMs?: number | undefined;
  },
): Promise<ExtractedDocument> => {
  const result = await extractScannedDocxText(
    file,
    "interactive",
    options?.signal,
    options?.deadlineAtMs,
  );
  return {
    paragraphs: result.paragraphs.map(annotateDirective),
    charCount: result.charCount,
    view: result.view,
  };
};

export const extractTextForPreview = async (
  file: ScannedFile,
  options?: {
    readonly signal?: AbortSignal | undefined;
    readonly deadlineAtMs?: number | undefined;
  },
): Promise<ExtractedDocument> => {
  const result = await extractScannedDocxText(
    file,
    "interactive",
    options?.signal,
    options?.deadlineAtMs,
  );
  const extractedParagraphs: ExtractedDocxParagraph[] = [];
  for (const paragraph of result.paragraphs) {
    if (paragraph.tableRow === undefined) {
      extractedParagraphs.push({
        ...paragraph,
        index: extractedParagraphs.length,
      });
      continue;
    }
    if (paragraph.tableRow.kind !== "cells") {
      continue;
    }
    for (const cell of paragraph.tableRow.cells) {
      for (const cellParagraph of cell.paragraphs) {
        extractedParagraphs.push({
          index: extractedParagraphs.length,
          source: paragraph.source,
          ...cellParagraph,
        });
      }
    }
  }
  const paragraphs = extractedParagraphs.map(annotateDirective);
  return {
    paragraphs,
    charCount: extractedParagraphs.reduce(
      (count, paragraph) => count + paragraph.text.length,
      0,
    ),
    view: result.view,
  };
};

/**
 * Rendered document body for AI-draft fields that opted into seeing it
 * ({@link FieldMeta.aiSeesDocument}). Returns `undefined` — and skips the
 * extraction entirely — when no AI-draft field opted in, so the generator
 * prompt and token cost stay unchanged for non-opted templates.
 */
export const documentTextForAiFields = async (
  file: ScannedFile,
  fields: readonly FieldMeta[],
): Promise<string | undefined> => {
  const wantsDocumentText = fields.some(
    (field) =>
      field.aiPrompt !== undefined &&
      field.aiPrompt !== "" &&
      field.aiSeesDocument === true,
  );
  if (!wantsDocumentText) {
    return undefined;
  }
  const { paragraphs } = await extractDocxDocument(file);
  return paragraphs.map((paragraph) => paragraph.text).join("\n");
};

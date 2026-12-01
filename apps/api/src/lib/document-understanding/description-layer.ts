/**
 * The description layer of a document understanding record: what one file is,
 * in free text, with one line per section and an optional match to one of the
 * organization's document types. A small model writes it from the stored text
 * and the structure layer; this module owns its shape, its input budget and
 * its prompt. Nothing here names a kind of document: the organization's own
 * types are the only list.
 *
 * Like every layer it is an index, never evidence: a consumer uses it to pick
 * what to read, then re-reads and cites the source itself.
 */
import * as v from "valibot";

import { AGENT_HARNESSES } from "@stll/api-contract/agent-harness";

import type { AIExecutionRecord } from "@/api/lib/rate-limit/action-desktop-paths";

import type { DocumentStructure } from "./layers";

export const DOCUMENT_DESCRIPTION_LIMITS = {
  summaryChars: 2000,
  sections: 200,
  sectionLineChars: 300,
  locatorChars: 200,
  documentTypes: 200,
  /**
   * Characters of extracted text the model reads. About 15k tokens: enough
   * for the opening and most sections of a long file at a small model's
   * price, and the layer records when the text was cut here.
   */
  inputTextChars: 60_000,
  /** Headings of the structure outline the model reads. */
  inputHeadings: 300,
} as const;

const truncatedString = (max: number) =>
  v.pipe(
    v.string(),
    v.transform((value) => value.trim().slice(0, max)),
  );

/** What the model answers. */
export const documentDescriptionOutputSchema = v.object({
  summary: truncatedString(DOCUMENT_DESCRIPTION_LIMITS.summaryChars),
  sections: v.pipe(
    v.array(
      v.object({
        locator: truncatedString(DOCUMENT_DESCRIPTION_LIMITS.locatorChars),
        line: truncatedString(DOCUMENT_DESCRIPTION_LIMITS.sectionLineChars),
      }),
    ),
    v.transform((sections) =>
      sections.slice(0, DOCUMENT_DESCRIPTION_LIMITS.sections),
    ),
  ),
  documentTypeKey: v.nullable(v.string()),
});
type DocumentDescriptionOutput = v.InferOutput<
  typeof documentDescriptionOutputSchema
>;

const executionSchema = v.variant("target", [
  v.object({
    target: v.literal("desktop"),
    actionKind: v.string(),
    harness: v.picklist(AGENT_HARNESSES),
    model: v.string(),
    desktopId: v.string(),
    runId: v.string(),
  }),
  v.object({
    target: v.literal("cloud"),
    actionKind: v.string(),
    model: v.string(),
    fallbackReason: v.string(),
  }),
]);

/** What the description layer stores. */
export const documentDescriptionSchema = v.strictObject({
  summary: v.string(),
  sections: v.array(v.object({ locator: v.string(), line: v.string() })),
  /** The organization's document type it matched, as named when built. */
  documentType: v.nullable(v.object({ key: v.string(), label: v.string() })),
  /** What the model read, so a consumer knows what the description covers. */
  input: v.strictObject({
    textChars: v.number(),
    readChars: v.number(),
    textTruncated: v.boolean(),
    headingsOmitted: v.number(),
  }),
  /**
   * Where it ran: the member's computer or the cloud, and why; null when the
   * file had no text to describe and no model ran.
   */
  execution: v.nullable(executionSchema),
});
export type DocumentDescription = v.InferOutput<
  typeof documentDescriptionSchema
>;

export type DocumentTypeChoice = { key: string; label: string };

type DescriptionInput = {
  fileName: string;
  structure: DocumentStructure | null;
  text: string;
  documentTypes: readonly DocumentTypeChoice[];
};

export const DOCUMENT_DESCRIPTION_SYSTEM_PROMPT = `You describe one file so that later work can decide where to look in it.

Return JSON with:
- "summary": a few plain sentences on what the file is and what it covers.
- "sections": one entry per section of the file, in order. "locator" says where the section is (a heading, a page or a sheet name, as the outline or text names it); "line" says in one sentence what it holds.
- "documentTypeKey": the key of the one listed document type the file is, or null when none fits or no types are listed.

Describe only what the text and outline show. Do not invent sections, names, dates or amounts. Write in the language of the file.`;

const outlineOf = (structure: DocumentStructure | null) => {
  if (structure === null) {
    return { outline: "", headingsOmitted: 0 };
  }
  const headings = structure.headings.slice(
    0,
    DOCUMENT_DESCRIPTION_LIMITS.inputHeadings,
  );
  const sheets = structure.units.flatMap((unit) =>
    unit.kind === "sheet"
      ? [
          `sheet ${String(unit.number)}: ${unit.name} (${String(unit.rowCount)} rows)`,
        ]
      : [],
  );
  const pages = structure.units.filter((unit) => unit.kind === "page").length;
  const lines = [
    pages > 0 ? `pages: ${String(pages + structure.unitsOmitted)}` : null,
    ...sheets,
    ...headings.map(
      (heading) => `${"#".repeat(heading.level)} ${heading.text}`,
    ),
  ].filter((line): line is string => line !== null);
  return {
    outline: lines.join("\n"),
    headingsOmitted:
      structure.headings.length - headings.length + structure.headingsOmitted,
  };
};

/**
 * The prompt for one file, cut to the stated budget, and what it read. The
 * organization's document types are listed by key and label only.
 */
export const describeDocumentPrompt = ({
  fileName,
  structure,
  text,
  documentTypes,
}: DescriptionInput) => {
  const readText = text.slice(0, DOCUMENT_DESCRIPTION_LIMITS.inputTextChars);
  const { outline, headingsOmitted } = outlineOf(structure);
  const types = documentTypes
    .slice(0, DOCUMENT_DESCRIPTION_LIMITS.documentTypes)
    .map((type) => `- ${type.key}: ${type.label}`)
    .join("\n");
  const prompt = [
    `File name: ${fileName}`,
    outline.length > 0 ? `Outline:\n${outline}` : null,
    types.length > 0 ? `Document types:\n${types}` : "Document types: none",
    `Text${readText.length < text.length ? " (cut)" : ""}:\n${readText}`,
  ]
    .filter((part): part is string => part !== null)
    .join("\n\n");
  return {
    prompt,
    input: {
      textChars: text.length,
      readChars: readText.length,
      textTruncated:
        readText.length < text.length || (structure?.textTruncated ?? false),
      headingsOmitted,
    },
  };
};

/** The stored layer from the model's answer, its input and where it ran. */
export const documentDescriptionOf = ({
  output,
  input,
  documentTypes,
  execution,
}: {
  output: DocumentDescriptionOutput;
  input: DocumentDescription["input"];
  documentTypes: readonly DocumentTypeChoice[];
  execution: AIExecutionRecord;
}): DocumentDescription => {
  const documentType =
    output.documentTypeKey === null
      ? null
      : (documentTypes.find((type) => type.key === output.documentTypeKey) ??
        null);
  return {
    summary: output.summary,
    sections: output.sections,
    documentType,
    input,
    execution,
  };
};

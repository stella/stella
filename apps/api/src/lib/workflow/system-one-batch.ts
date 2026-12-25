/**
 * The System One half of a matter-table extraction batch.
 *
 * A property whose answer space is closed (a select, a date, an integer) is a
 * judgment over the matter's files, not a generation, so Jev answers it from
 * the same files the generative model reads. This module holds that path's
 * pure logic: the sources a prepared file yields, the split by kind, and the
 * outcomes read back as the `WorkflowDataOutput` entries the generative path
 * writes. The request itself lives in `ai-generate-batch.ts`.
 *
 * A cited answer may only carry a locator the justification validators
 * already accept: a bates stamp for a PDF page, a folio block id for a DOCX
 * block. Extracted text and text inputs have no locator at all, exactly as in
 * the generative prompt, so an answer from one of them is written without a
 * citation rather than with an invented one.
 */

import { panic, Result } from "better-result";

import { classifyFailure } from "@stll/errors";

import type { SafeId } from "@/api/lib/branded-types";
import { WorkflowIntegrationError } from "@/api/lib/errors/tagged-errors";
import { readIsolatedPdfTextPages } from "@/api/lib/files/pdf-text-lines";
import { LIMITS } from "@/api/lib/limits";
import type { WorkflowDataOutput } from "@/api/lib/workflow/ai-generate-batch";
import type {
  AnswerOutcome,
  AnswerQuestion,
  AnswerSource,
} from "@/api/lib/workflow/decisions/answer-questions";
import {
  isSystemOneAnswerable,
  SYSTEM_ONE_SOURCE_BUDGET_CHARS,
} from "@/api/lib/workflow/decisions/answer-questions";
import { graverUndecided } from "@/api/lib/workflow/decisions/decide";
import type {
  PreparedInputFile,
  PreparedPdfFile,
} from "@/api/lib/workflow/generate-batch";
import type { TextInput } from "@/api/lib/workflow/generate-batch-shared";
import type { AIBatchProperty } from "@/api/lib/workflow/get-execution-plan";
import type { AIJustificationOutput } from "@/api/lib/workflow/parse-justifications";

/**
 * The batch carries no locale: a matter's files are not tagged with a
 * language and `GenerateWorkflowDataProps` never took one. English is the
 * reading convention for the date and number candidates until the batch
 * carries the matter's locale end to end.
 */
export const SYSTEM_ONE_BATCH_LANGUAGE = "en";

/**
 * The page stamp `labelPdfForModel` draws, and the citation the justification
 * validators parse back. Owned here because the System One sources cite the
 * same stamp: one format, one definition.
 */
export const batesStamp = (simplifiedName: string, pageIndex: number): string =>
  `${simplifiedName}-${String(pageIndex + 1).padStart(4, "0")}`;

/**
 * Where a source sits, for the justification an accepted answer carries.
 * `uncited` keeps a citation structurally impossible for a source that has no
 * locator, rather than leaving it to the caller's discipline.
 */
type SourceLocator =
  { type: "cited"; file: string; citation: string } | { type: "uncited" };

export type BatchSources = {
  sources: AnswerSource[];
  locators: Map<string, SourceLocator>;
};

type LocatedSource = { source: AnswerSource; locator: SourceLocator };

const pdfPageSources = async (
  file: PreparedPdfFile,
): Promise<Result<LocatedSource[], WorkflowIntegrationError>> => {
  const pages = await readIsolatedPdfTextPages(
    file.content.bytes,
    LIMITS.extractionTimeoutMs,
  );
  if (pages.isErr()) {
    return Result.err(
      new WorkflowIntegrationError({
        message: "Workflow PDF page extraction failed",
        cause: pages.error,
      }),
    );
  }
  const located: LocatedSource[] = [];
  for (const [pageIndex, page] of pages.value.entries()) {
    const stamp = batesStamp(file.simplifiedName, pageIndex);
    // The prepared bytes carry the stamp drawn in all four corners, so it
    // reads back as page text; dropping it keeps it out of the date and
    // number candidates the plan offers.
    const text = page.replaceAll(stamp, " ").trim();
    if (text.length === 0) {
      continue;
    }
    located.push({
      source: { id: stamp, text },
      locator: { type: "cited", file: file.simplifiedName, citation: stamp },
    });
  }
  return Result.ok(located);
};

const PARAGRAPH_BREAK = /\n\s*\n/u;

/** DOCX block ids are only unique within one file, not across a batch. */
const docxSourceId = (simplifiedName: string, blockId: string): string =>
  `${simplifiedName}#${blockId}`;

const fileSources = (
  file: Exclude<PreparedInputFile, PreparedPdfFile>,
): LocatedSource[] => {
  switch (file.kind) {
    case "docx":
      return file.blocks.flatMap((block) =>
        block.text.trim().length === 0
          ? []
          : [
              {
                source: {
                  id: docxSourceId(file.simplifiedName, block.id),
                  text: block.text,
                },
                locator: {
                  type: "cited",
                  file: file.simplifiedName,
                  citation: block.id,
                },
              } satisfies LocatedSource,
            ],
      );
    case "extracted-text":
      return file.content
        .split(PARAGRAPH_BREAK)
        .map((paragraph) => paragraph.trim())
        .filter((paragraph) => paragraph.length > 0)
        .map((paragraph, index) => ({
          source: {
            id: `${file.simplifiedName}#${String(index + 1)}`,
            text: paragraph,
          },
          locator: { type: "uncited" },
        }));
    default:
      file satisfies never;
      return panic("Unhandled prepared input file kind");
  }
};

/**
 * The batch's files and text inputs as System One sources, in the order the
 * generative prompt presents them, trimmed to the per-request budget. A
 * source that does not fit what the budget has left is dropped and the
 * shorter ones after it are still offered, so one long page cannot cut off
 * the rest of the matter.
 */
export const sourcesFromPreparedFiles = async (
  files: readonly PreparedInputFile[],
  textInputs: readonly TextInput[],
): Promise<Result<BatchSources, WorkflowIntegrationError>> => {
  // Each PDF starts an isolated parser. Bound the number alive per batch.
  const located: LocatedSource[] = [];
  for (const file of files) {
    const entries =
      file.kind === "pdf"
        ? await pdfPageSources(file)
        : Result.ok(fileSources(file));
    if (entries.isErr()) {
      return Result.err(entries.error);
    }
    for (const source of entries.value) {
      located.push(source);
    }
  }
  for (const { propertyId, value } of textInputs) {
    const text = value.trim();
    if (text.length === 0) {
      continue;
    }
    located.push({
      source: { id: `input-${propertyId}`, text },
      locator: { type: "uncited" },
    });
  }

  const sources: AnswerSource[] = [];
  const locators = new Map<string, SourceLocator>();
  let used = 0;
  for (const entry of located) {
    if (used + entry.source.text.length > SYSTEM_ONE_SOURCE_BUDGET_CHARS) {
      continue;
    }
    used += entry.source.text.length;
    sources.push(entry.source);
    locators.set(entry.source.id, entry.locator);
  }
  return Result.ok({ sources, locators });
};

/** Named facts about the row; the file names the prompt already uses, nothing else. */
export const systemOneDocumentHeader = (
  files: readonly PreparedInputFile[],
): Record<string, string> => ({
  files: files.map((file) => file.simplifiedName).join(", "),
});

export type SystemOnePropertySplit = {
  systemOne: AIBatchProperty[];
  generative: AIBatchProperty[];
};

export const splitPropertiesForSystemOne = (
  properties: readonly AIBatchProperty[],
): SystemOnePropertySplit => {
  const systemOne: AIBatchProperty[] = [];
  const generative: AIBatchProperty[] = [];
  for (const property of properties) {
    // System One cites one block, and a graded clause needs every block that
    // qualifies it.
    if (
      property.answerShape === "value" &&
      isSystemOneAnswerable(property.content)
    ) {
      systemOne.push(property);
      continue;
    }
    generative.push(property);
  }
  return { systemOne, generative };
};

/** One question per property: the column's prompt, asked under the property id. */
export const questionsFromProperties = (
  properties: readonly AIBatchProperty[],
): AnswerQuestion[] =>
  properties.flatMap((property) =>
    isSystemOneAnswerable(property.content)
      ? [
          {
            id: property.id,
            question: property.tool.prompt,
            content: property.content,
          },
        ]
      : [],
  );

const justificationFor = (
  rationale: string,
  locator: SourceLocator | undefined,
): AIJustificationOutput =>
  locator === undefined || locator.type === "uncited"
    ? []
    : [
        {
          file: locator.file,
          statements: [{ text: rationale, citations: [locator.citation] }],
        },
      ];

export type SystemOneOutcomeOptions = {
  /** The properties asked of System One, in batch order. */
  properties: readonly AIBatchProperty[];
  outcomes: ReadonlyMap<string, AnswerOutcome>;
  locators: ReadonlyMap<string, SourceLocator>;
};

export type SystemOneOutcomeResult = {
  output: WorkflowDataOutput;
  /** Properties outside the typed plan. */
  fallbackPropertyIds: SafeId<"property">[];
  refusedPropertyIds: SafeId<"property">[];
};

type DecisionFailure = Extract<AnswerOutcome, { reason: "failed" }> & {
  propertyId: SafeId<"property">;
};

/**
 * Planned decisions are terminal. A genuine refusal is a null answer;
 * operational failures propagate so the batch cannot silently succeed. The
 * batch fails with the grade of the decision that failed, a defect first.
 */
export const outputFromSystemOneOutcomes = ({
  properties,
  outcomes,
  locators,
}: SystemOneOutcomeOptions): Result<
  SystemOneOutcomeResult,
  WorkflowIntegrationError
> => {
  const outputEntries: [string, WorkflowDataOutput[string]][] = [];
  const fallbackPropertyIds: SafeId<"property">[] = [];
  const refusedPropertyIds: SafeId<"property">[] = [];
  let failure: DecisionFailure | null = null;
  for (const property of properties) {
    const outcome = outcomes.get(property.id);
    if (outcome === undefined) {
      fallbackPropertyIds.push(property.id);
      continue;
    }
    switch (outcome.state) {
      case "undecided":
        switch (outcome.reason) {
          case "refusal":
            refusedPropertyIds.push(property.id);
            break;
          case "failed":
            failure = graverUndecided(failure, {
              ...outcome,
              propertyId: property.id,
            });
            break;
          default:
            outcome satisfies never;
            panic("Unhandled workflow decision reason");
        }
        break;
      case "not_stated":
        break;
      case "answered":
        outputEntries.push([
          property.id,
          {
            answer: outcome.answer,
            justification: justificationFor(
              outcome.rationale,
              outcome.sourceId === null
                ? undefined
                : locators.get(outcome.sourceId),
            ),
          },
        ]);
        continue;
      default:
        outcome satisfies never;
        panic("Unhandled System One outcome state");
    }
    outputEntries.push([property.id, { answer: null, justification: [] }]);
  }
  if (failure !== null) {
    return Result.err(
      classifyFailure(
        new WorkflowIntegrationError({
          message: "Workflow typed decision could not be completed",
          cause: {
            propertyId: failure.propertyId,
            failureReason: failure.failureReason,
            source: failure.source,
            model: failure.model,
          },
        }),
        failure.failureReason,
      ),
    );
  }
  return Result.ok({
    output: Object.fromEntries(outputEntries),
    fallbackPropertyIds,
    refusedPropertyIds,
  });
};

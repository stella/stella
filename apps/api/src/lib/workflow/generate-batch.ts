import { panic, Result } from "better-result";

import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import type { FolioAIBlock } from "@stll/folio-core/server";

import {
  resolveTeamSkillRefs,
  teamSkillRefsMessage,
} from "@/api/lib/agent-skills/team-skill-refs";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { WorkflowIntegrationError } from "@/api/lib/errors/tagged-errors";
import { openScannedDocxReviewer } from "@/api/lib/file-scan/document-parsers";
import { readStoredFile } from "@/api/lib/file-scan/stored-file";
import { createFileKey } from "@/api/lib/files/utils";
import { ModelPdf } from "@/api/lib/files/visible-pdf";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { readS3BytesBounded } from "@/api/lib/s3";
import { extractOfficeDocumentTextResult } from "@/api/lib/search/extract-content";
import {
  canPrepareExtractedTextFile,
  isAISupportedFile,
} from "@/api/lib/workflow/ai-file-support";
import {
  generateWorkflowData,
  propertyOutput,
} from "@/api/lib/workflow/ai-generate-batch";
import {
  fieldContentFromValidated,
  isEmptyFieldContent,
  validateAIOutput,
} from "@/api/lib/workflow/ai-validators";
import { withGradingSource } from "@/api/lib/workflow/cited-passages";
import {
  fetchInputFieldsForBatch,
  prepareBatchInput,
  readDocumentTypeColumn,
} from "@/api/lib/workflow/generate-batch-shared";
import type {
  AIJustification,
  AIResult,
  BatchSettlement,
  GenerateBatchProps,
  GenerateBatchResult,
  ResolvedFile,
} from "@/api/lib/workflow/generate-batch-shared";
import type { AIBatchProperty } from "@/api/lib/workflow/get-execution-plan";
import { normalizeJustification } from "@/api/lib/workflow/parse-justifications";
import type { JustificationFilenames } from "@/api/lib/workflow/parse-justifications";
import { batesStamp } from "@/api/lib/workflow/system-one-batch";

/**
 * A file is AI-supported when it can be sent to the model in some
 * form: a non-encrypted PDF, a file that's already been converted
 * to PDF (`pdfFileId`), a DOCX whose folio blocks we serialise, or a
 * natively rendered Office file whose anydoc text we serialise.
 */
// Exported (with `fetchAndPrepareFiles` / `buildJustificationFilenames` below)
// so the single-doc ephemeral review (`lib/document-review/review-extract.ts`)
// reuses the exact same file-preparation + citation-allow-list wiring the batch
// workflow uses, instead of forking a parallel DOCX→blocks / PDF→bates path.
export { isAISupportedFile };

export type PreparedPdfFile = {
  kind: "pdf";
  fileFieldId: SafeId<"field">;
  fileId: string;
  content: ModelPdf;
  pageCount: number;
  mimeType: typeof PDF_MIME_TYPE;
  simplifiedName: string;
};

export type PreparedDocxFile = {
  kind: "docx";
  fileFieldId: SafeId<"field">;
  fileId: string;
  blocks: FolioAIBlock[];
  /**
   * Each editable paragraph's content hash, from the same snapshot as `blocks`.
   * An edit derived from this reading carries it, so the editor can tell a
   * paragraph that changed since. A read-only block has none.
   */
  paragraphHashes: ReadonlyMap<string, string>;
  simplifiedName: string;
};

export type PreparedExtractedTextFile = {
  kind: "extracted-text";
  fileFieldId: SafeId<"field">;
  fileId: string;
  content: string;
  simplifiedName: string;
};

export type PreparedInputFile =
  PreparedPdfFile | PreparedDocxFile | PreparedExtractedTextFile;

export const fetchAndPrepareFiles = async (
  resolvedFiles: ResolvedFile[],
  organizationId: SafeId<"organization">,
  workspaceId: SafeId<"workspace">,
  signal: AbortSignal | undefined,
): Promise<PreparedInputFile[]> =>
  await Promise.all(
    resolvedFiles.map(async (meta, index): Promise<PreparedInputFile> => {
      const simplifiedName = `F${index}`;
      const reading = signal === undefined ? {} : { signal };

      // DOCX without a converted PDF: parse to folio blocks and let
      // the AI cite block IDs directly. Falling through to the PDF
      // path when `pdfFileId` exists keeps existing converted-DOCX
      // matters on the bates-citation flow they're already indexed
      // against.
      if (meta.mimeType === DOCX_MIME_TYPE && meta.pdfFileId === null) {
        const fileKey = createFileKey({
          organizationId,
          workspaceId,
          fileId: meta.fileId,
          mimeType: DOCX_MIME_TYPE,
        });
        const reviewer = await openScannedDocxReviewer(
          await readStoredFile({
            key: fileKey,
            mimeType: DOCX_MIME_TYPE,
            ...reading,
          }),
        );
        const { anchors, blocks } = reviewer.snapshot();
        return {
          kind: "docx",
          fileFieldId: meta.fileFieldId,
          fileId: meta.fileId,
          blocks: [...blocks],
          paragraphHashes: new Map(
            Object.values(anchors).map(({ id, contentHash }) => [
              id,
              contentHash,
            ]),
          ),
          simplifiedName,
        };
      }

      if (canPrepareExtractedTextFile(meta)) {
        const fileKey = createFileKey({
          organizationId,
          workspaceId,
          fileId: meta.fileId,
          mimeType: meta.mimeType,
        });
        // `canPrepareExtractedTextFile` admits Office documents alone.
        const extracted = await extractOfficeDocumentTextResult(
          await readStoredFile({
            key: fileKey,
            mimeType: meta.mimeType,
            ...reading,
          }),
          reading,
        );
        if (Result.isError(extracted)) {
          throw new WorkflowIntegrationError({
            message: "Failed to extract native Office file for AI review",
            cause: extracted.error,
          });
        }
        return {
          kind: "extracted-text",
          fileFieldId: meta.fileFieldId,
          fileId: meta.fileId,
          content: extracted.value ?? "",
          simplifiedName,
        };
      }

      // PDF or PDF-converted file. Prefer the converted PDF; fall
      // back to source if the source is already a PDF.
      const pdfFileId = meta.pdfFileId ?? meta.fileId;
      const fileKey = createFileKey({
        organizationId,
        workspaceId,
        fileId: pdfFileId,
        mimeType: PDF_MIME_TYPE,
      });
      const fileBuffer = await readS3BytesBounded({
        key: fileKey,
        maxBytes: FILE_SIZE_LIMIT_BYTES.document,
        ...reading,
      });
      const modelPdf = await ModelPdf.read(fileBuffer, reading);
      if (modelPdf.isErr()) {
        throw new WorkflowIntegrationError({
          message: "Failed to prepare a PDF for AI review",
          cause: modelPdf.error,
        });
      }
      const preparedPdf = await modelPdf.value.labelled((pageIndex) =>
        batesStamp(simplifiedName, pageIndex),
      );
      return {
        kind: "pdf",
        fileFieldId: meta.fileFieldId,
        fileId: meta.fileId,
        content: preparedPdf.content,
        pageCount: preparedPdf.pageCount,
        mimeType: PDF_MIME_TYPE,
        simplifiedName,
      };
    }),
  );

export const buildJustificationFilenames = (
  files: PreparedInputFile[],
): JustificationFilenames => {
  const filenames: JustificationFilenames = [];
  for (const file of files) {
    if (file.kind === "pdf") {
      filenames.push({
        kind: "pdf-bates",
        original: file.fileId,
        simplified: file.simplifiedName,
        fileFieldId: file.fileFieldId,
      });
      continue;
    }
    if (file.kind === "extracted-text") {
      continue;
    }
    filenames.push({
      kind: "docx-folio",
      original: file.fileId,
      simplified: file.simplifiedName,
      fileFieldId: file.fileFieldId,
      blocksById: new Map(file.blocks.map((block) => [block.id, block.text])),
    });
  }
  return filenames;
};

export type GenerateBatchDependencies = {
  fetchInputFieldsForBatch: typeof fetchInputFieldsForBatch;
  readDocumentTypeColumn: typeof readDocumentTypeColumn;
  fetchAndPrepareFiles: typeof fetchAndPrepareFiles;
  generateWorkflowData: typeof generateWorkflowData;
};

const defaultGenerateBatchDependencies = {
  fetchInputFieldsForBatch,
  readDocumentTypeColumn,
  fetchAndPrepareFiles,
  generateWorkflowData,
} satisfies GenerateBatchDependencies;

export const generateBatch = async (
  {
    abortSignal,
    batch,
    entityVersionId,
    organizationId,
    admission,
    workspaceId,
    scopedDb,
    orgAIConfig,
    managedAIResidency,
    promptCachingEnabled,
    serviceTier,
    usageMetering,
    onPartialAnswer,
  }: GenerateBatchProps,
  dependencies: GenerateBatchDependencies = defaultGenerateBatchDependencies,
): Promise<GenerateBatchResult> =>
  await Result.gen(async function* () {
    const inputFields = await dependencies.fetchInputFieldsForBatch({
      entityVersionId,
      inputPropertyIds: batch.inputs,
      scopedDb,
    });
    const documentTypes = await dependencies.readDocumentTypeColumn({
      organizationId,
      workspaceId,
      scopedDb,
      properties: batch.properties,
      inputFields,
    });
    const { inputProperties, resolvedFiles, textInputs, skippedPropertyIds } =
      yield* prepareBatchInput(inputFields, batch, documentTypes);

    // The LLM extraction path only handles ai-model columns; verdict columns
    // in the same level are graded by the verdict engine (dispatched upstream
    // in `processOneBatch`), so they never reach here.
    const aiInputProperties = inputProperties.filter(
      (property): property is AIBatchProperty =>
        property.tool.type === "ai-model",
    );

    if (aiInputProperties.length === 0) {
      return Result.ok({
        aiResults: [],
        aiJustifications: [],
        skippedPropertyIds,
        unsupportedPropertyIds: [],
        settlements: new Map(),
        withheld: [],
      });
    }

    const hasUnsupportedFiles = resolvedFiles.some(
      (f) => !isAISupportedFile(f),
    );

    if (hasUnsupportedFiles) {
      const settlements = new Map<SafeId<"property">, BatchSettlement>();
      for (const property of aiInputProperties) {
        settlements.set(property.id, "unsupported");
      }
      return Result.ok({
        aiResults: [],
        aiJustifications: [],
        skippedPropertyIds,
        unsupportedPropertyIds: aiInputProperties.map((p) => p.id),
        settlements,
        withheld: [],
      });
    }

    // `fetchAndPrepareFiles` signals failure by rejecting (S3 reads, DOCX
    // parsing, bates stamping, text extraction). Awaiting it bare would let
    // that rejection escape `Result.gen` as a panic, so the integration
    // failure this function declares in its error union would never reach
    // the caller's retry and status classification.
    const preparedFiles = yield* Result.await(
      Result.tryPromise({
        try: async () =>
          await dependencies.fetchAndPrepareFiles(
            resolvedFiles,
            organizationId,
            workspaceId,
            abortSignal,
          ),
        catch: (cause) =>
          new WorkflowIntegrationError({
            message: "Failed to prepare workflow input files",
            cause,
          }),
      }),
    );

    const filenames = buildJustificationFilenames(preparedFiles);
    const linkedSkills = yield* Result.await(
      Result.tryPromise({
        try: async () =>
          await resolveTeamSkillRefs(scopedDb, {
            workspaceId,
            organizationId,
            prompts: aiInputProperties.map((property) => property.tool.prompt),
          }),
        catch: (cause) =>
          new WorkflowIntegrationError({
            message: "Failed to read the skills property prompts link",
            cause,
          }),
      }),
    );

    const generation = yield* Result.await(
      dependencies.generateWorkflowData({
        entityVersionId,
        files: preparedFiles,
        properties: aiInputProperties,
        filenames,
        textInputs,
        linkedSkillsMessage: teamSkillRefsMessage(linkedSkills),
        abortSignal,
        organizationId,
        admission,
        orgAIConfig: orgAIConfig ?? null,
        managedAIResidency,
        promptCachingEnabled,
        serviceTier,
        usageMetering,
        onPartialAnswer,
        workspaceId,
      }),
    );

    const aiResults: AIResult[] = [];
    const aiJustifications: AIJustification[] = [];
    const settlements = new Map<SafeId<"property">, BatchSettlement>();
    const noAnswer =
      generation.fit.type === "cut" ? "notFoundInCutDocument" : "notStated";

    for (const property of generation.properties) {
      const output = propertyOutput(generation, property);
      switch (output.type) {
        case "returned":
          break;
        case "refused":
          settlements.set(property.id, "refused");
          continue;
        case "not-asked":
          settlements.set(property.id, noAnswer);
          continue;
        // A missing entry is a failed request, not a model saying the
        // document is silent: settling it as "not stated" would grade the
        // position as a missing clause.
        case "omitted":
          return Result.err(
            new WorkflowIntegrationError({
              message:
                "Workflow AI generation returned no answer for a property",
              cause: { propertyId: property.id },
            }),
          );
        default:
          output satisfies never;
          return panic("Unhandled workflow property output");
      }

      const validated = yield* validateAIOutput({
        aiResult: output.result,
        property,
      });

      const content = fieldContentFromValidated(validated);
      // In a cut document an empty answer says nothing about the document: the
      // value may sit in the text the model never read.
      if (
        content === null ||
        (generation.fit.type === "cut" && isEmptyFieldContent(content))
      ) {
        settlements.set(property.id, noAnswer);
        continue;
      }

      const fieldId = createSafeId<"field">();

      const justification = yield* normalizeJustification({
        justification: validated.justification,
        filenames,
      });

      if (justification) {
        const justificationId = createSafeId<"justification">();
        aiJustifications.push({
          fieldId,
          justificationId,
          ...justification,
          content: withGradingSource(
            justification.content,
            property.answerShape,
          ),
        });
      }

      aiResults.push({
        fieldId,
        propertyId: property.id,
        content,
      });
      settlements.set(property.id, "answered");
    }

    return Result.ok({
      aiResults,
      aiJustifications,
      skippedPropertyIds,
      unsupportedPropertyIds: [],
      settlements,
      withheld: generation.fit.type === "cut" ? generation.fit.withheld : [],
    });
  });

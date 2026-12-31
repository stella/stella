import { Result } from "better-result";
import { and, eq, inArray } from "drizzle-orm";

import type { AiCellSettlement } from "@stll/api-contract";
import { toMajorUnitsText } from "@stll/money";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { fields } from "@/api/db/schema";
import type { JustificationContent } from "@/api/db/schema";
import type { FieldContent } from "@/api/db/schema-validators";
import type { AIRequestServiceTier, OrgAIConfig } from "@/api/lib/ai-config";
import type { AIUsageMetering } from "@/api/lib/analytics/tanstack-ai";
import type { SafeId } from "@/api/lib/branded-types";
import type { ManagedAIResidency } from "@/api/lib/chat/ai-data-policy";
import type { ReviewWithheldSource } from "@/api/lib/document-review/contract";
import { areColumnGatesOpen } from "@/api/lib/document-types/column-gate";
import type { DocumentTypeColumn } from "@/api/lib/document-types/column-gate";
import { readDocumentTypes } from "@/api/lib/document-types/read-types";
import {
  Unreachable,
  WorkflowValidationError,
} from "@/api/lib/errors/tagged-errors";
import type {
  DocumentTooLargeError,
  WorkflowIntegrationError,
} from "@/api/lib/errors/tagged-errors";
import { recordText } from "@/api/lib/fields/record-text";
import type { ModelDispatchAdmission } from "@/api/lib/rate-limit/model-dispatch-admission";
import type {
  BatchProperty,
  PropertyBatch,
} from "@/api/lib/workflow/get-execution-plan";
import { resolveDocTypeClassifier } from "@/api/lib/workflow/materialize-playbook-run";
import type { PartialAnswerUpdate } from "@/api/lib/workflow/streaming-answer";

// Types shared between mock and real AI implementations
export type FieldContentForAI = Exclude<
  FieldContent,
  | { type: "error" }
  | { type: "pending" }
  | { type: "unsupported" }
  | { type: "clip" }
>;

export type AIResult = {
  fieldId: SafeId<"field">;
  propertyId: SafeId<"property">;
  content: Exclude<FieldContentForAI, { type: "file" }>;
};

export type AIJustification = {
  fieldId: SafeId<"field">;
  justificationId: SafeId<"justification">;
  content: JustificationContent;
  fileFieldIds: SafeId<"field">[];
};

/**
 * What a batch is decided from: the values its columns read, and what the
 * names in the matter's document type column mean. Read once, before the batch
 * claims its cells, and handed on: with a second reading, a type deleted or
 * renamed meanwhile could close a column whose old answer is gone by then.
 */
export type BatchReading = {
  inputFields: readonly InputFieldRow[];
  documentTypes: DocumentTypeColumn | null;
};

export type GenerateBatchProps = {
  abortSignal: AbortSignal;
  organizationId: SafeId<"organization">;
  admission: ModelDispatchAdmission;
  workspaceId: SafeId<"workspace">;
  scopedDb: ScopedDb;
  batch: PropertyBatch;
  reading: BatchReading;
  entityVersionId: SafeId<"entityVersion">;
  orgAIConfig?: OrgAIConfig | null;
  managedAIResidency: ManagedAIResidency;
  promptCachingEnabled: boolean;
  serviceTier: AIRequestServiceTier;
  usageMetering: AIUsageMetering;
  onPartialAnswer?:
    ((update: PartialAnswerUpdate) => Promise<void> | void) | undefined;
};

export type BatchSettlement =
  | "answered"
  | "notStated"
  | "notFoundInCutDocument"
  | "unsupported"
  | "refused";

export type GenerateBatchResult = Result<
  {
    aiResults: AIResult[];
    aiJustifications: AIJustification[];
    skippedPropertyIds: SafeId<"property">[];
    unsupportedPropertyIds: SafeId<"property">[];
    /** One terminal disposition for every property claimed by this batch. */
    settlements: ReadonlyMap<SafeId<"property">, BatchSettlement>;
    /** Sources cut to fit the request, empty when all were read whole. */
    withheld: readonly ReviewWithheldSource[];
  },
  WorkflowValidationError | WorkflowIntegrationError | DocumentTooLargeError
>;

const isFieldContentEmpty = (content: FieldContentForAI): boolean => {
  switch (content.type) {
    case "text":
      return content.value.trim().length === 0;
    case "single-select":
      return content.value === null || content.value.trim().length === 0;
    case "multi-select":
      return content.value.length === 0;
    case "file":
      return false;
    case "date":
      return content.value === null || content.value.trim().length === 0;
    case "int":
    case "money":
      return false;
    case "person":
      return content.name.trim().length === 0;
    case "record":
      return recordText(content.state).length === 0;
    default:
      throw new Unreachable({
        message: "Field type not matched",
      });
  }
};

export type TextInput = {
  propertyId: SafeId<"property">;
  value: string;
  /** A `label` is a select option; `content` can hold any wording. */
  valueKind: "label" | "content";
};

type PreparedBatchInput = {
  inputProperties: BatchProperty[];
  inputFieldsForAI: FieldContentForAI[];
  resolvedFiles: ResolvedFile[];
  textInputs: TextInput[];
  skippedPropertyIds: SafeId<"property">[];
};

type PrepareBatchInputResult = Result<
  PreparedBatchInput,
  WorkflowValidationError
>;

export type InputFieldRow = {
  id: SafeId<"field">;
  propertyId: SafeId<"property">;
  content: FieldContent;
  aiSettlement: AiCellSettlement | null;
};

type FetchInputFieldsForBatchProps = {
  entityVersionId: SafeId<"entityVersion">;
  inputPropertyIds: SafeId<"property">[];
  scopedDb: ScopedDb;
};

const fetchInputFieldsForBatch = async ({
  entityVersionId,
  inputPropertyIds,
  scopedDb,
}: FetchInputFieldsForBatchProps): Promise<InputFieldRow[]> => {
  if (inputPropertyIds.length === 0) {
    return [];
  }

  return await scopedDb((tx) =>
    tx
      .select({
        id: fields.id,
        propertyId: fields.propertyId,
        content: fields.content,
        aiSettlement: fields.aiSettlement,
      })
      .from(fields)
      .where(
        and(
          eq(fields.entityVersionId, entityVersionId),
          inArray(fields.propertyId, inputPropertyIds),
        ),
      ),
  );
};

type ReadDocumentTypeColumnProps = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  scopedDb: ScopedDb;
  properties: readonly Pick<BatchProperty, "dependencies">[];
  inputFields: readonly Pick<InputFieldRow, "content">[];
};

/**
 * What the names in the matter's document type column mean, for a batch whose
 * conditions can ask for it. Read after the batch's fields: a rename in between
 * then only adds a name the type had, and none of those read is unknown.
 */
const readDocumentTypeColumn = async ({
  organizationId,
  workspaceId,
  scopedDb,
  properties,
  inputFields,
}: ReadDocumentTypeColumnProps): Promise<DocumentTypeColumn | null> => {
  const isAsked =
    properties.some(({ dependencies }) =>
      dependencies.some(({ condition }) => condition !== null),
    ) &&
    inputFields.some(
      ({ content }) =>
        content.type === "single-select" && content.value !== null,
    );
  if (!isAsked) {
    return null;
  }
  return await scopedDb(async (tx) => {
    const classifier = await resolveDocTypeClassifier(tx, workspaceId);
    return {
      propertyId: classifier?.id ?? null,
      types: await readDocumentTypes(tx, organizationId),
    };
  });
};

type ReadBatchProps = Pick<
  GenerateBatchProps,
  "organizationId" | "workspaceId" | "entityVersionId" | "scopedDb" | "batch"
>;

export const readBatch = async ({
  organizationId,
  workspaceId,
  entityVersionId,
  scopedDb,
  batch,
}: ReadBatchProps): Promise<BatchReading> => {
  const inputFields = await fetchInputFieldsForBatch({
    entityVersionId,
    inputPropertyIds: batch.inputs,
    scopedDb,
  });
  return {
    inputFields,
    documentTypes: await readDocumentTypeColumn({
      organizationId,
      workspaceId,
      scopedDb,
      properties: batch.properties,
      inputFields,
    }),
  };
};

export type ResolvedFile = {
  fileFieldId: SafeId<"field">;
  fileId: string;
  mimeType: string;
  sha256Hex: string;
  encrypted: boolean;
  pdfFileId: string | null;
};

export const prepareBatchInput = (
  batch: PropertyBatch,
  { inputFields, documentTypes }: BatchReading,
): PrepareBatchInputResult => {
  const skippedPropertyIds: SafeId<"property">[] = [];

  const fieldContentByPropertyId = new Map<string, FieldContent>(
    inputFields.map((field) => [field.propertyId, field.content]),
  );

  // Filter properties based on dependency conditions
  const inputProperties = batch.properties.filter((property) => {
    const conditionsMet = areColumnGatesOpen({
      dependencies: property.dependencies,
      contents: fieldContentByPropertyId,
      documentTypes,
    });

    if (!conditionsMet) {
      skippedPropertyIds.push(property.id);
      return false;
    }

    return true;
  });

  // Filter out empty/error/pending input fields and collect
  // text inputs
  const inputFieldsForAI: FieldContentForAI[] = [];
  const resolvedFiles: ResolvedFile[] = [];
  const textInputs: TextInput[] = [];
  const pushTextInput = (propertyId: SafeId<"property">, value: string) => {
    textInputs.push({
      propertyId,
      value,
      valueKind: "content",
    });
  };
  const pushLabelInput = (propertyId: SafeId<"property">, value: string) => {
    textInputs.push({
      propertyId,
      value,
      valueKind: "label",
    });
  };

  for (const field of inputFields) {
    const content = field.content;

    if (
      content.type === "error" ||
      content.type === "pending" ||
      content.type === "unsupported" ||
      content.type === "clip" ||
      isFieldContentEmpty(content)
    ) {
      skippedPropertyIds.push(field.propertyId);
      continue;
    }

    inputFieldsForAI.push(content);

    if (content.type === "file") {
      resolvedFiles.push({
        fileFieldId: field.id,
        fileId: content.id,
        mimeType: content.mimeType,
        sha256Hex: content.sha256Hex,
        encrypted: content.encrypted,
        pdfFileId: content.pdfFileId,
      });
    }

    if (content.type === "text") {
      pushTextInput(field.propertyId, content.value);
    } else if (content.type === "single-select" && content.value !== null) {
      pushLabelInput(field.propertyId, content.value);
    } else if (content.type === "multi-select") {
      pushLabelInput(field.propertyId, content.value.join(", "));
    } else if (content.type === "date" && content.value) {
      pushTextInput(field.propertyId, content.value);
    } else if (content.type === "record") {
      pushTextInput(field.propertyId, recordText(content.state));
    } else if (content.type === "int") {
      pushTextInput(
        field.propertyId,
        content.currency
          ? `${content.value} ${content.currency}`
          : String(content.value),
      );
    } else if (content.type === "money") {
      pushTextInput(
        field.propertyId,
        `${toMajorUnitsText({ amountCents: content.amountCents, currency: content.currency })} ${content.currency}`,
      );
    } else if (content.type === "person") {
      pushTextInput(field.propertyId, content.name);
    }
  }

  if (inputFieldsForAI.length === 0) {
    return Result.err(
      new WorkflowValidationError({
        message: "No valid input fields",
      }),
    );
  }

  return Result.ok({
    inputProperties,
    inputFieldsForAI,
    resolvedFiles,
    textInputs,
    skippedPropertyIds,
  });
};

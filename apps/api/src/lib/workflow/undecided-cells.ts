import type { ScopedDb } from "@/api/db/safe-db-types";
import type { FieldContent } from "@/api/db/schema-validators";
import type { SafeId } from "@/api/lib/branded-types";
import { isColumnUndecided } from "@/api/lib/document-types/column-gate";
import {
  fetchInputFieldsForBatch,
  readDocumentTypeColumn,
} from "@/api/lib/workflow/generate-batch-shared";
import type { PropertyBatch } from "@/api/lib/workflow/get-execution-plan";
import { isAnsweredContent } from "@/api/lib/workflow/utils";

type LeaveUndecidedAnswersOptions = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  entityVersionId: SafeId<"entityVersion">;
  scopedDb: ScopedDb;
  batch: PropertyBatch;
  /** What each of the batch's columns has for the document now. */
  contentTypes: ReadonlyMap<string, FieldContent["type"]>;
};

/**
 * The batch without the answers nobody can say are for another type. Taken out
 * before the run claims its cells: a claimed cell has no answer to go back to.
 */
export const leaveUndecidedAnswers = async ({
  organizationId,
  workspaceId,
  entityVersionId,
  scopedDb,
  batch,
  contentTypes,
}: LeaveUndecidedAnswersOptions): Promise<PropertyBatch> => {
  const atRisk = batch.properties.filter(
    ({ id, dependencies }) =>
      isAnsweredContent(contentTypes.get(id)) &&
      dependencies.some(({ condition }) => condition !== null),
  );
  if (atRisk.length === 0) {
    return batch;
  }
  const inputFields = await fetchInputFieldsForBatch({
    entityVersionId,
    inputPropertyIds: batch.inputs,
    scopedDb,
  });
  const documentTypes = await readDocumentTypeColumn({
    organizationId,
    workspaceId,
    scopedDb,
    properties: atRisk,
    inputFields,
  });
  const contents = new Map<string, FieldContent>(
    inputFields.map(({ propertyId, content }) => [propertyId, content]),
  );
  const left = new Set<string>(
    atRisk
      .filter(({ dependencies }) =>
        isColumnUndecided({ dependencies, contents, documentTypes }),
      )
      .map(({ id }) => id),
  );
  return left.size === 0
    ? batch
    : {
        ...batch,
        properties: batch.properties.filter(({ id }) => !left.has(id)),
      };
};

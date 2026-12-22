import { fields, properties } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { EntityWorkflow } from "@/api/tests/helpers/entity-workflow";

type SourceOptions = Pick<EntityWorkflow, "scopedDb" | "workspaceId"> & {
  entityVersionId: EntityWorkflow["target"]["currentVersionId"];
  sourceFileName: string;
  sourceMimeType: string;
};

export const seedWorkflowSourceFile = async ({
  workspaceId,
  scopedDb,
  entityVersionId,
  sourceFileName,
  sourceMimeType,
}: SourceOptions) => {
  const fieldId = createSafeId<"field">();
  const propertyId = createSafeId<"property">();
  const sourceFileId = createSafeId<"userFile">();

  const file = {
    propertyId,
    entityVersionId,
    content: {
      version: 1 as const,
      type: "file" as const,
      id: sourceFileId,
      fileName: sourceFileName,
      mimeType: sourceMimeType,
      sizeBytes: 1024,
      encrypted: false,
      sha256Hex: "a".repeat(64),
      pdfFileId: null,
    },
  };
  await scopedDb(async (tx) => {
    await tx.insert(properties).values({
      id: propertyId,
      workspaceId,
      name: "File",
      content: { type: "file", version: 1 },
      tool: { type: "manual-input", version: 1 },
      status: "fresh",
    });
    await tx.insert(fields).values({ id: fieldId, workspaceId, ...file });
  });

  return { fieldId, sourceFileId, file };
};

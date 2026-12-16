import * as v from "valibot";

import { DOCUMENT_VERSION_ANNOTATION_LIMITS } from "@stll/api-contract/limits";

import { updateVersionAnnotation } from "@/api/handlers/entities/version-annotation";
import type { VersionAnnotationTarget } from "@/api/handlers/entities/version-annotation";
import { entityVersionRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";

const paramsSchema = workspaceParams({
  entityId: resourceIdSchema("entity"),
  versionId: resourceIdSchema("entityVersion"),
});

const bodySchema = v.object({
  description: v.union([
    v.pipe(
      v.string(),
      v.maxLength(DOCUMENT_VERSION_ANNOTATION_LIMITS.descriptionMaxLength),
    ),
    v.null(),
  ]),
});

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Set or clear the free-text description on one version of a document, up " +
    `to ${DOCUMENT_VERSION_ANNOTATION_LIMITS.descriptionMaxLength} characters. An annotation only: no file and no field value ` +
    "changes. A version tombstoned by entities.versions.delete is refused. " +
    "Use entities.versions.label.update for the short label instead.",
  permissions: { entity: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: entityVersionRealtimeUpdates,
  mcp: { type: "covered", by: "save_document" },
  params: paramsSchema,
  body: bodySchema,
} satisfies WorkspaceHandlerConfig;

type UpdateVersionDescriptionHandlerProps = VersionAnnotationTarget & {
  description: string | null;
};

export const updateVersionDescriptionHandler = async function* ({
  description,
  ...target
}: UpdateVersionDescriptionHandlerProps) {
  return yield* updateVersionAnnotation({
    ...target,
    annotation: { field: "description", value: description },
  });
};

export default createSafeHandler(
  config,
  async function* ({ safeDb, workspaceId, params, body, recordAuditEvent }) {
    return yield* updateVersionDescriptionHandler({
      safeDb,
      workspaceId,
      entityId: params.entityId,
      versionId: params.versionId,
      description: body.description,
      recordAuditEvent,
    });
  },
);

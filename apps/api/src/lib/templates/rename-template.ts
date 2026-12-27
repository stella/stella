/**
 * Rename a stored template without touching its bytes. `writeStoredTemplate`
 * always republishes a body, so a rename routed through it would mint a
 * version whose only change is metadata; a rename is not a new version of the
 * document, so it gets its own metadata-only write.
 *
 * Backs `create_template`'s upsert branch, which treats `template_id` plus a
 * `name` and no document as a rename.
 */

import { Result } from "better-result";

import type { SafeDb } from "@/api/db/safe-db-types";
import { templates } from "@/api/db/schema";
import type { SafeHandlerGenerator } from "@/api/lib/api-handlers";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { lockTemplateForMetadataEdit } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { enforceWritePrecondition } from "@/api/lib/write-contract/write-contract";

type RenameStoredTemplateOptions = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  templateId: SafeId<"template">;
  name: string;
  expectedUpdatedAt: string;
  /** The person renaming it, recorded as its last editor. */
  editorId: SafeId<"user">;
  recordAuditEvent: AuditRecorder;
};

export type RenamedTemplate = {
  id: SafeId<"template">;
  name: string;
  fieldCount: number;
};

export const renameStoredTemplate = async function* ({
  safeDb,
  organizationId,
  templateId,
  name,
  expectedUpdatedAt,
  editorId,
  recordAuditEvent,
}: RenameStoredTemplateOptions): SafeHandlerGenerator<RenamedTemplate> {
  const updated = yield* Result.await(
    safeDb(async (tx) => {
      const locked = await lockTemplateForMetadataEdit(tx, {
        organizationId,
        templateId,
      });
      const previous = locked.rows.at(0);
      if (!previous) {
        return null;
      }
      const conflict = enforceWritePrecondition({
        type: "updatedAt",
        field: "expectedUpdatedAt",
        resource: "Template",
        expectedUpdatedAt,
        storedUpdatedAt: previous.updatedAt,
      });
      if (conflict) {
        return { conflict };
      }
      const [row] = await tx
        .update(templates)
        .set({ name, updatedAt: new Date(), updatedBy: editorId })
        .where(locked.where())
        .returning({
          id: templates.id,
          name: templates.name,
          fieldCount: templates.fieldCount,
        });
      if (!row) {
        return null;
      }
      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.TEMPLATE,
        resourceId: templateId,
        workspaceId: null,
        changes: { name: { old: previous.name, new: name } },
      });
      return row;
    }),
  );

  if (updated === null) {
    return Result.err(
      new HandlerError({ status: 404, message: "Template not found" }),
    );
  }
  if ("conflict" in updated) {
    return Result.err(updated.conflict);
  }
  return Result.ok(updated);
};

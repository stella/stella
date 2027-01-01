import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { documentTypes } from "@/api/db/schema";
import {
  documentTypeFormerNamesFull,
  documentTypeNameTaken,
  lockDocumentTypeNames,
} from "@/api/handlers/document-types/names";
import {
  documentTypeParamsSchema,
  updateDocumentTypeBodySchema,
} from "@/api/handlers/document-types/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { renameDocumentType } from "@/api/lib/document-types/rename-type";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Rename one document type. The key is immutable, and the display order is " +
    "set through document-types.reorder. The type keeps its former names, so " +
    "documents classified under them still belong to it. Refused when another " +
    "document type has or had the name, and when the type has no room for " +
    "one more former name.",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.standard,
  mcp: {
    type: "capability",
    reason: "workspace_schema",
    consumesServices: false,
  },
  params: documentTypeParamsSchema,
  body: updateDocumentTypeBodySchema,
} satisfies HandlerConfig;

// Rename only. `key` and `sortOrder` are not touched here (key is immutable;
// order changes go through the reorder endpoint).
const updateDocumentType = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, params, body, recordAuditEvent }) {
    const organizationId = session.activeOrganizationId;
    const label = body.label.trim();
    if (label.length === 0) {
      return Result.err(
        new HandlerError({ status: 400, message: "Label is required" }),
      );
    }

    const outcome = yield* Result.await(
      safeDb(async (tx) => {
        const types = await lockDocumentTypeNames(tx, organizationId);
        const existing = types.find(({ id }) => id === params.documentTypeId);
        if (!existing) {
          return { type: "not-found" } as const;
        }
        const rename = renameDocumentType(types, existing, label);
        if (rename.type !== "renamed") {
          return rename;
        }

        const row = (
          await tx
            .update(documentTypes)
            .set({
              label: rename.label,
              formerNames: rename.formerNames,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(documentTypes.id, params.documentTypeId),
                eq(documentTypes.organizationId, organizationId),
              ),
            )
            .returning({
              id: documentTypes.id,
              key: documentTypes.key,
              label: documentTypes.label,
              sortOrder: documentTypes.sortOrder,
            })
        ).at(0);
        if (!row) {
          panic("Document type vanished mid-update");
        }

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.DOCUMENT_TYPE,
          resourceId: row.id,
          changes: { label: { old: existing.label, new: label } },
        });

        return { type: "renamed", row } as const;
      }),
    );

    switch (outcome.type) {
      case "not-found":
        return Result.err(
          new HandlerError({ status: 404, message: "Document type not found" }),
        );
      case "name-taken":
        return Result.err(documentTypeNameTaken(outcome.by, label));
      case "former-names-full":
        return Result.err(documentTypeFormerNamesFull());
      case "renamed":
        return Result.ok(outcome.row);
      default:
        outcome satisfies never;
        return panic("Unhandled document type outcome", outcome);
    }
  },
);

export default updateDocumentType;

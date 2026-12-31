import { panic, Result } from "better-result";

import { documentTypeHoldingName } from "@stll/api-contract/document-type-names";

import { documentTypes } from "@/api/db/schema";
import {
  slugifyDocumentTypeKey,
  uniqueDocumentTypeKey,
} from "@/api/handlers/document-types/keys";
import {
  documentTypeNameTaken,
  lockDocumentTypeNames,
} from "@/api/handlers/document-types/names";
import { createDocumentTypeBodySchema } from "@/api/handlers/document-types/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { authorizeOrganizationReplay } from "@/api/lib/idempotency/organization-replay-authorization";
import { LIMITS } from "@/api/lib/limits";

const config = {
  effect: "write",
  contract: "patch",
  idempotency: { type: "replay" },
  description:
    "Add one document type to the organization's classification list. Its " +
    "key is slugified from the label and de-duplicated automatically, and " +
    "the type is appended at the end of the display order. Refused when " +
    "another document type has or had the name, and once the organization holds the " +
    "maximum number of document types.",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.standard,
  mcp: {
    type: "capability",
    reason: "workspace_schema",
    consumesServices: false,
  },
  body: createDocumentTypeBodySchema,
} satisfies HandlerConfig;

const createDocumentType = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, body, recordAuditEvent }) {
    const organizationId = session.activeOrganizationId;
    const label = body.label.trim();
    if (label.length === 0) {
      return Result.err(
        new HandlerError({ status: 400, message: "Label is required" }),
      );
    }

    const outcome = yield* Result.await(
      safeDb(async (tx) => {
        const existing = await lockDocumentTypeNames(tx, organizationId);

        if (existing.length >= LIMITS.documentTypesCount) {
          return { type: "limit-reached" } as const;
        }
        const holder = documentTypeHoldingName(existing, label);
        if (holder !== undefined) {
          return { type: "name-taken", holder } as const;
        }

        const key = uniqueDocumentTypeKey(
          slugifyDocumentTypeKey(label),
          new Set(existing.map((row) => row.key)),
        );
        // Append after the current tail so a new type lands last.
        let maxSortOrder = -1;
        for (const row of existing) {
          if (row.sortOrder > maxSortOrder) {
            maxSortOrder = row.sortOrder;
          }
        }
        const sortOrder = maxSortOrder + 1;

        const row = (
          await tx
            .insert(documentTypes)
            .values({ organizationId, key, label, sortOrder })
            .returning({
              id: documentTypes.id,
              key: documentTypes.key,
              label: documentTypes.label,
              sortOrder: documentTypes.sortOrder,
            })
        ).at(0);
        if (!row) {
          panic("Failed to insert document type");
        }

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.CREATE,
          resourceType: AUDIT_RESOURCE_TYPE.DOCUMENT_TYPE,
          resourceId: row.id,
          changes: {
            created: { old: null, new: { key: row.key, label: row.label } },
          },
        });

        return { type: "created", row } as const;
      }),
    );

    switch (outcome.type) {
      case "limit-reached":
        return Result.err(
          new HandlerError({
            status: 400,
            message: `Document type limit reached (max ${String(LIMITS.documentTypesCount)})`,
          }),
        );
      case "name-taken":
        return Result.err(documentTypeNameTaken(outcome.holder, label));
      case "created":
        return Result.ok(outcome.row);
      default:
        outcome satisfies never;
        return panic("Unhandled document type outcome", outcome);
    }
  },
  { authorize: authorizeOrganizationReplay },
);

export default createDocumentType;

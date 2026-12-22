import { Result } from "better-result";
import * as v from "valibot";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { requireInternalMember } from "@/api/lib/docx-authoring/letterhead-access";
import { readOrganizationLetterhead } from "@/api/lib/docx-authoring/letterhead-storage";
import { markContentDeliveryIntent } from "@/api/lib/files/content-delivery";
import { enforceWritePrecondition } from "@/api/lib/write-contract/write-contract";

import { revisionSchema } from "../common";

export default createSafeRootHandler(
  {
    effect: "write",
    contract: "patch",
    access: "read",
    description:
      "Read the normalized letterhead for browser document creation. A changed revision requires a fresh read of organization-settings.letterhead.get.",
    permissions: { workspace: ["read"] },
    accountAccess: ACCOUNT_ACCESS.standard,
    contentDelivery: { type: "audited" },
    mcp: { type: "internal", reason: "document_processing" },
    query: v.object({ revision: v.optional(revisionSchema) }),
  },
  async function* ({ safeDb, session, memberRole, recordAuditEvent, query }) {
    yield* requireInternalMember(memberRole);
    const organizationId = session.activeOrganizationId;
    const outcome = yield* Result.await(
      safeDb(async (tx) => {
        const row = await readOrganizationLetterhead(tx, organizationId);
        if (query.revision !== undefined) {
          const conflict = enforceWritePrecondition({
            type: "revision",
            field: "revision",
            expectedRevision: query.revision,
            storedRevision: row.revision,
            resource: "Organization letterhead",
          });
          if (conflict) {
            return Result.err(conflict);
          }
        }
        if (row.docx) {
          markContentDeliveryIntent();
          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.ACCESS,
            resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
            resourceId: organizationId,
            metadata: { field: "letterhead", revision: row.revision },
          });
        }
        return Result.ok(row.docx);
      }),
    );
    const bytes = yield* outcome;
    return Result.ok({ docxBase64: bytes?.toBase64() ?? null });
  },
);

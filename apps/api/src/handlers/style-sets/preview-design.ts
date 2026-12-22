import { Result } from "better-result";
import * as v from "valibot";

import {
  documentStarterSchema,
  stationerySchema,
} from "@stll/api-contract/document-design";
import { OCTET_STREAM_MIME_TYPE } from "@stll/api-contract/mime-types";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { renderDocumentDesign } from "@/api/lib/docx-authoring/document-design";
import { requireInternalMember } from "@/api/lib/docx-authoring/letterhead-access";
import { prepareAuthoredDocument } from "@/api/lib/docx-authoring/organization-letterhead";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";
import { secureDocumentResponse } from "@/api/lib/secure-document-response";

export default createSafeRootHandler(
  {
    effect: "write",
    contract: "patch",
    access: "read",
    aggregateMutation: {
      type: "independent",
      reason:
        "Renders a transient DOCX and records access without changing the source styles, letterhead or saved designs.",
    },
    contentDelivery: { type: "audited" },
    description:
      "Preview a document design with the selected styles, starter and stationery without saving a document.",
    permissions: { styleSet: ["use"] },
    accountAccess: ACCOUNT_ACCESS.standard,
    mcp: { type: "internal", reason: "native_tool_ui" },
    transport: {
      type: "file-response",
      response: { mediaTypes: [OCTET_STREAM_MIME_TYPE] as const },
      alternative: {
        type: "none",
        reason: "the response is a transient Folio rendering input for the UI",
      },
    },
    body: v.strictObject({
      styleSetId: v.nullable(resourceIdSchema("styleSet")),
      stationery: stationerySchema,
      starter: v.exactOptional(documentStarterSchema),
    }),
  },
  async function* ({
    body: { styleSetId, stationery, starter },
    safeDb,
    session,
    memberRole,
    recordAuditEvent,
  }) {
    yield* requireInternalMember(memberRole);
    const organizationId = session.activeOrganizationId;
    const document = yield* Result.await(
      renderDocumentDesign({ safeDb, organizationId, styleSetId, starter }),
    );
    const buffer = yield* Result.await(
      prepareAuthoredDocument({
        safeDb,
        organizationId,
        document,
        kind: "generated",
        stationery,
      }),
    );
    yield* Result.await(
      safeDb(async (tx) => {
        if (styleSetId !== null) {
          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.ACCESS,
            resourceType: AUDIT_RESOURCE_TYPE.STYLE_SET,
            resourceId: styleSetId,
            metadata: { operation: "preview" },
          });
        }
        if (stationery.type !== "none" || styleSetId === null) {
          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.ACCESS,
            resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
            resourceId: organizationId,
            metadata: {
              field:
                stationery.type === "none" ? "documentDesign" : "letterhead",
              operation: "preview",
              stationery: stationery.type,
              ...(stationery.type === "named"
                ? { stationeryId: stationery.id }
                : {}),
            },
          });
        }
      }),
    );

    return Result.ok(
      secureDocumentResponse({
        body: buffer,
        contentType: OCTET_STREAM_MIME_TYPE,
        disposition: "inline",
        fileName: sanitizeFilename("document-design.docx"),
        contentLength: buffer.byteLength,
      }),
    );
  },
);

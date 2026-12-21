import { Result } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  LETTERHEAD_NOT_APPLIED_CODE,
  MAX_ORGANIZATION_LETTERHEAD_BYTES,
} from "@stll/api-contract/organization-letterhead";
import { validateLetterhead } from "@stll/docx-authoring/letterhead";

import { organizationSettings } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { fileSchema } from "@/api/lib/custom-schema";
import { withAggregateRowQuery } from "@/api/lib/db/aggregate-lock";
import { EMPTY_LETTERHEAD_REVISION } from "@/api/lib/docx-authoring/letterhead-storage";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { scanTemplateUpload } from "@/api/lib/templates/scan-template-upload";
import { enforceWritePrecondition } from "@/api/lib/write-contract/write-contract";

import { letterheadUpdates, revisionSchema } from "./common";

export default createSafeRootHandler(
  {
    effect: "write",
    contract: "replace",
    precondition: { type: "revision", fields: ["revision"] },
    description:
      "Replace the organization's letterhead for future documents with the headers, footers and page settings of one DOCX. Pass revision from organization-settings.letterhead.get. On version_conflict reload the setting and confirm your choice.",
    permissions: { organizationSettings: ["update"] },
    accountAccess: ACCOUNT_ACCESS.standard,
    aggregateMutation: {
      type: "aggregate",
      aggregates: ["organizationSettings"],
    },
    realtime: letterheadUpdates,
    contentDelivery: {
      type: "none",
      reason:
        "Stores a normalized letterhead and returns only configuration status.",
    },
    mcp: {
      type: "capability",
      reason: "organization_admin",
      consumesServices: false,
    },
    transport: {
      type: "file-input",
      input: { field: "file", required: true, mediaTypes: [DOCX_MIME_TYPE] },
      alternative: {
        type: "none",
        reason:
          "Letterhead setup requires the source DOCX with its embedded images and page settings.",
      },
    },
    body: v.strictObject({
      file: fileSchema({ maxBytes: MAX_ORGANIZATION_LETTERHEAD_BYTES }),
      revision: revisionSchema,
    }),
  },
  async function* ({ body, safeDb, session, recordAuditEvent }) {
    if (
      body.file.type !== DOCX_MIME_TYPE &&
      !body.file.name.toLowerCase().endsWith(".docx")
    ) {
      return Result.err(
        new HandlerError({
          status: 400,
          code: "document_format_unsupported",
          message: "Upload a DOCX file for the organization letterhead.",
        }),
      );
    }
    const scanned = yield* Result.await(scanTemplateUpload(body.file));
    const prepared = await validateLetterhead(new Uint8Array(scanned.bytes));
    if (Result.isError(prepared)) {
      return Result.err(
        new HandlerError({
          status: 422,
          code: LETTERHEAD_NOT_APPLIED_CODE,
          message: prepared.error.message,
        }),
      );
    }
    if (prepared.value.byteLength > MAX_ORGANIZATION_LETTERHEAD_BYTES) {
      return Result.err(
        new HandlerError({
          status: 413,
          code: LETTERHEAD_NOT_APPLIED_CODE,
          message:
            "The prepared letterhead is too large. Reduce the size of its images and upload it again.",
        }),
      );
    }

    // Older organizations need not have settings yet. Establish the lock target
    // only after the upload has passed validation. A concurrent insert wins.
    if (body.revision === EMPTY_LETTERHEAD_REVISION) {
      yield* Result.await(
        safeDb(async (tx) => {
          const [created] = await tx
            .insert(organizationSettings)
            .values({
              id: createSafeId<"organizationSettings">(),
              organizationId: session.activeOrganizationId,
            })
            .onConflictDoNothing({
              target: organizationSettings.organizationId,
            })
            .returning({ organizationId: organizationSettings.organizationId });
          if (created) {
            await recordAuditEvent(tx, {
              action: AUDIT_ACTION.CREATE,
              resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
              resourceId: created.organizationId,
            });
          }
        }),
      );
    }
    const outcome = yield* Result.await(
      safeDb(async (tx) => {
        const acquisition = await withAggregateRowQuery({
          aggregate: "organizationSettings",
          id: session.activeOrganizationId,
          tx,
          mode: "update",
          select: (lockTx) => lockTx.select().from(organizationSettings),
        });
        const existing = acquisition.rows.at(0);
        if (!existing) {
          return Result.err(
            new HandlerError({
              status: 404,
              code: "not_found",
              message: "Organization settings not found. Reload and try again.",
            }),
          );
        }
        const conflict = enforceWritePrecondition({
          type: "revision",
          field: "revision",
          expectedRevision: body.revision,
          storedRevision: existing.letterheadRevision,
          resource: "Organization letterhead",
        });
        if (conflict) {
          return Result.err(conflict);
        }
        const revision = Bun.randomUUIDv7();
        await tx
          .update(organizationSettings)
          .set({
            letterheadDocx: Buffer.from(prepared.value),
            letterheadRevision: revision,
            updatedAt: new Date(),
          })
          .where(
            eq(
              organizationSettings.organizationId,
              session.activeOrganizationId,
            ),
          );
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
          resourceId: session.activeOrganizationId,
          metadata: { field: "letterhead", change: "set", revision },
        });
        return Result.ok({ configured: true });
      }),
    );
    const status = yield* outcome;
    return Result.ok(status);
  },
);

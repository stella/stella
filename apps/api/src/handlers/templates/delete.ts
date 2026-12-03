import { Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import type { SafeDb } from "@/api/db/safe-db-types";
import { templateDeletionCleanupRequests, templates } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const deleteTemplateParamsSchema = v.object({
  templateId: resourceIdSchema("template"),
});

export type DeleteTemplateProps = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  templateId: SafeId<"template">;
  recordAuditEvent: AuditRecorder;
};

// Shared template-delete logic reused by the HTTP handler and the review
// organization reset, so both record the same storage cleanup and audit event.
export const deleteTemplateHandler = async function* ({
  safeDb,
  organizationId,
  templateId,
  recordAuditEvent,
}: DeleteTemplateProps) {
  const outcome = yield* Result.await(
    safeDb(async (tx) => {
      // Template writes use the same fence. Collecting the keys only after
      // taking it prevents a concurrent save from adding a version between
      // the read and the deletion.
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${templateId}))`,
      );
      const existing = await tx.query.templates.findFirst({
        where: {
          id: { eq: templateId },
          organizationId: { eq: organizationId },
        },
        columns: { id: true, name: true, s3Key: true },
        with: {
          versions: { columns: { s3Key: true } },
        },
      });
      if (!existing) {
        return { status: "not-found" as const };
      }

      // Collect all S3 keys (current + historical versions) before the
      // cascade delete removes the version rows.
      const s3Keys = new Set<string>();
      s3Keys.add(existing.s3Key);
      for (const version of existing.versions) {
        s3Keys.add(version.s3Key);
      }

      // Storage cannot join the database transaction. Record the exact keys
      // before deleting their source rows; the recurring cleanup task retries
      // this durable request until erasure succeeds.
      await tx.insert(templateDeletionCleanupRequests).values({
        id: createSafeId<"templateDeletionCleanupRequest">(),
        organizationId,
        s3Keys: [...s3Keys],
      });

      await tx
        .delete(templates)
        .where(
          and(
            eq(templates.id, templateId),
            eq(templates.organizationId, organizationId),
          ),
        );

      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.DELETE,
        resourceType: AUDIT_RESOURCE_TYPE.TEMPLATE,
        resourceId: templateId,
        workspaceId: null,
        changes: {
          deleted: {
            old: { name: existing.name, s3Key: existing.s3Key },
            new: null,
          },
        },
        metadata: { versionCount: existing.versions.length },
      });
      return { status: "deleted" as const };
    }),
  );

  if (outcome.status === "not-found") {
    return Result.err(
      new HandlerError({ status: 404, message: "Template not found" }),
    );
  }

  return Result.ok({});
};

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Permanently delete an organization template with its version history, its " +
    "clause slots, and the stored file of every version. Recorded fills of the " +
    "template survive as history, but the template and its files cannot be " +
    "recovered.",
  permissions: { template: ["delete"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "template_authoring_ui",
    consumesServices: false,
  },
  params: deleteTemplateParamsSchema,
} satisfies HandlerConfig;

const deleteTemplate = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, params, recordAuditEvent }) {
    return yield* deleteTemplateHandler({
      safeDb,
      organizationId: session.activeOrganizationId,
      templateId: params.templateId,
      recordAuditEvent,
    });
  },
);

export default deleteTemplate;

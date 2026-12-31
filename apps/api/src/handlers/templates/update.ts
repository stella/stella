import { panic, Result } from "better-result";
import { deepEquals } from "bun";
import * as v from "valibot";

import { TEMPLATE_GUIDANCE_MAX_LENGTH } from "@stll/api-contract/limits";

import type { SafeDb } from "@/api/db/safe-db-types";
import { templates } from "@/api/db/schema";
import { templateRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { displayNameSchema, resourceIdSchema } from "@/api/lib/custom-schema";
import { lockTemplateForMetadataEdit } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { libraryEdit } from "@/api/lib/library/last-editor";
import { expectedUpdatedAtSchema } from "@/api/lib/optimistic-concurrency";
import { pickDefined } from "@/api/lib/pick-defined";
import {
  MAX_TEMPLATE_LANGUAGES,
  normalizeTemplateLanguages,
} from "@/api/lib/templates/template-languages";
import type { TemplateMetadataUpdate } from "@/api/lib/templates/write-template";
import { enforceWritePrecondition } from "@/api/lib/write-contract/write-contract";

const updateTemplateBodySchema = v.object({
  expectedUpdatedAt: expectedUpdatedAtSchema,
  name: v.exactOptional(displayNameSchema()),
  categoryId: v.exactOptional(v.nullable(resourceIdSchema("templateCategory"))),
  tags: v.exactOptional(
    v.pipe(
      v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(64))),
      v.maxLength(32),
    ),
  ),
  whenToUse: v.exactOptional(
    v.nullable(v.pipe(v.string(), v.maxLength(TEMPLATE_GUIDANCE_MAX_LENGTH))),
  ),
  whenNotToUse: v.exactOptional(
    v.nullable(v.pipe(v.string(), v.maxLength(TEMPLATE_GUIDANCE_MAX_LENGTH))),
  ),
  languages: v.exactOptional(
    v.pipe(
      v.array(v.pipe(v.string(), v.maxLength(35))),
      v.maxLength(MAX_TEMPLATE_LANGUAGES),
    ),
  ),
});

const updateTemplateParamsSchema = v.object({
  templateId: resourceIdSchema("template"),
});

type UpdateTemplateBody = v.InferOutput<typeof updateTemplateBodySchema>;

type UpdateTemplateProps = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  templateId: SafeId<"template">;
  body: UpdateTemplateBody;
  editorId: SafeId<"user">;
  recordAuditEvent: AuditRecorder;
};

const updateTemplateHandler = async function* ({
  safeDb,
  organizationId,
  templateId,
  body,
  editorId,
  recordAuditEvent,
}: UpdateTemplateProps) {
  const categoryId = body.categoryId;
  const updates: TemplateMetadataUpdate = pickDefined(body, [
    "name",
    "categoryId",
  ]);

  if (body.tags !== undefined) {
    updates.tags = [
      ...new Set(
        body.tags.flatMap((tag) => {
          const trimmed = tag.trim();
          return trimmed.length > 0 ? [trimmed] : [];
        }),
      ),
    ];
  }
  if (body.whenToUse !== undefined) {
    updates.whenToUse = body.whenToUse?.trim() || null;
  }
  if (body.whenNotToUse !== undefined) {
    updates.whenNotToUse = body.whenNotToUse?.trim() || null;
  }
  if (body.languages !== undefined) {
    const normalized = normalizeTemplateLanguages(body.languages);
    if (!normalized.ok) {
      return Result.err(
        new HandlerError({ status: 400, message: normalized.message }),
      );
    }
    updates.languages = normalized.languages;
  }

  const updateResult = yield* Result.await(
    safeDb(async (tx) => {
      const locked = await lockTemplateForMetadataEdit(tx, {
        organizationId,
        templateId,
      });
      const current = locked.rows.at(0);
      if (!current) {
        return { status: "template-not-found" as const };
      }
      const conflict = enforceWritePrecondition({
        type: "updatedAt",
        field: "expectedUpdatedAt",
        resource: "Template",
        expectedUpdatedAt: body.expectedUpdatedAt,
        storedUpdatedAt: current.updatedAt,
        recovery: "editor",
      });
      if (conflict) {
        return { status: "conflict" as const, conflict };
      }
      if (categoryId !== undefined && categoryId !== null) {
        const category = await tx.query.templateCategories.findFirst({
          where: {
            id: { eq: categoryId },
            organizationId: { eq: organizationId },
          },
          columns: { id: true },
        });
        if (!category) {
          return { status: "category-not-found" as const };
        }
      }

      // Compare after normalization so equivalent input cannot claim a later edit.
      const previous: Record<string, unknown> =
        current satisfies Required<TemplateMetadataUpdate>;
      const changed = Object.entries(updates).filter(
        ([field, next]) => !deepEquals(previous[field], next),
      );
      if (changed.length === 0) {
        const { id, name, fieldCount, updatedAt } = current;
        return {
          status: "ok" as const,
          row: { id, name, fieldCount, updatedAt },
        };
      }

      const [row] = await tx
        .update(templates)
        .set({ ...updates, ...libraryEdit(editorId) })
        .where(locked.where())
        .returning({
          id: templates.id,
          name: templates.name,
          fieldCount: templates.fieldCount,
          updatedAt: templates.updatedAt,
        });

      if (!row) {
        return panic("Locked template update returned no row");
      }

      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.TEMPLATE,
        resourceId: templateId,
        workspaceId: null,
        changes: Object.fromEntries(
          changed.map(([field, next]) => [
            field,
            { old: previous[field], new: next },
          ]),
        ),
      });

      return { status: "ok" as const, row };
    }),
  );

  switch (updateResult.status) {
    case "conflict":
      return Result.err(updateResult.conflict);
    case "template-not-found":
      return Result.err(
        new HandlerError({ status: 404, message: "Template not found" }),
      );
    case "category-not-found":
      return Result.err(
        new HandlerError({ status: 400, message: "Category not found" }),
      );
    case "ok":
      break;
    default:
      updateResult satisfies never;
      return panic("Unhandled template update result");
  }
  const updated = updateResult.row;

  return Result.ok(updated);
};

const config = {
  effect: "write",
  contract: "replace",
  precondition: {
    type: "updatedAt",
    field: "expectedUpdatedAt",
  },
  description:
    "Change a template's record: name, category, tags, languages, whenToUse " +
    "and whenNotToUse guidance. Only the fields you pass are written. The " +
    "fields a template asks for live in its document, so change those by " +
    "storing a new body with templates.document.update or by calling " +
    "configure_template_fields.",
  permissions: { template: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: templateRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "template_authoring_ui",
    consumesServices: false,
  },
  params: updateTemplateParamsSchema,
  body: updateTemplateBodySchema,
} satisfies HandlerConfig;

const updateTemplate = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, user, params, body, recordAuditEvent }) {
    return yield* updateTemplateHandler({
      safeDb,
      organizationId: session.activeOrganizationId,
      templateId: params.templateId,
      body,
      editorId: user.id,
      recordAuditEvent,
    });
  },
);

export default updateTemplate;

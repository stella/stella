import { Result } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { anonymizationAllowlistEntries, entities } from "@/api/db/schema";
import { workspaceRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { countWorkspaceAnonymizationAllowlistForWrite } from "@/api/lib/anonymization-write-cap";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";

// Org-wide entries are deliberately NOT writable from this
// workspace endpoint. Creating or removing rows that apply to
// every workspace in the firm requires firm-admin context;
// otherwise any workspace editor could mask data org-wide. A
// dedicated org-settings endpoint with `organizationSettings`
// permissions will land alongside the org-wide management UI.
const SCOPE_VALUES = ["document", "workspace"] as const;

const config = {
  effect: "write",
  contract: "patch",
  idempotency: { type: "replay" },
  description:
    "Add a never-mask entry to a matter's anonymization allowlist, so a term " +
    "that detection finds is left in the clear. scope workspace covers the " +
    "whole matter; scope document covers one document and needs an entityId " +
    "belonging to this matter. Only matter-scoped entries can be created " +
    "here, never organization-wide ones. A term already listed is a no-op, " +
    "until the matter reaches its allowlist limit: the cap is checked before " +
    "the duplicate is detected, so replaying an existing entry is refused " +
    "there rather than reported as a no-op.",
  permissions: { workspace: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: workspaceRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "anonymization_admin",
    consumesServices: false,
  },
  body: v.object({
    canonical: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
    label: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
    scope: v.picklist(SCOPE_VALUES),
    entityId: v.optional(resourceIdSchema("entity")),
  }),
} satisfies WorkspaceHandlerConfig;

const createWorkspaceAnonymizationAllowlistEntry = createSafeHandler(
  config,
  async function* ({
    body,
    safeDb,
    session,
    user,
    workspaceId,
    recordAuditEvent,
  }) {
    const canonical = body.canonical.trim();
    if (canonical.length === 0) {
      return Result.ok({ inserted: 0 });
    }
    const scope = body.scope;
    if (scope === "document" && !body.entityId) {
      return Result.ok({ inserted: 0 });
    }
    const result = yield* Result.await(
      safeDb(async (tx) => {
        // Org-scoped RLS lets a workspace editor see entity IDs
        // outside their workspace, so doc-scope inserts MUST
        // confirm the entity actually belongs to the URL's
        // workspace. Without this, a caller could pin a doc-level
        // ignore on another workspace's file (the entity_canonical
        // unique index would then block the rightful owner from
        // ever toggling their own override).
        if (scope === "document" && body.entityId) {
          const owner = await tx
            .select({ workspaceId: entities.workspaceId })
            .from(entities)
            .where(eq(entities.id, body.entityId))
            .limit(1);
          if (owner.length === 0 || owner[0]?.workspaceId !== workspaceId) {
            return { type: "ok" as const, inserted: 0 };
          }
        }

        // Cap the per-workspace set (workspace + doc-scoped rows) so the
        // allowlist read stays bounded; org-wide rows are managed elsewhere.
        // The count locks the workspace's set for the rest of this
        // transaction, so two concurrent creates cannot both find room
        // for the last slot.
        const existing = await countWorkspaceAnonymizationAllowlistForWrite(
          tx,
          workspaceId,
        );
        if (existing >= LIMITS.anonymizationAllowlistEntriesPerWorkspace) {
          return { type: "limit-exceeded" as const };
        }

        const id = createSafeId<"anonymizationAllowlistEntry">();
        const values = {
          id,
          organizationId: session.activeOrganizationId,
          workspaceId,
          entityId: scope === "document" ? (body.entityId ?? null) : null,
          label: body.label,
          canonical,
          createdBy: user.id,
        };
        const inserted = await tx
          .insert(anonymizationAllowlistEntries)
          .values(values)
          .onConflictDoNothing()
          .returning({ id: anonymizationAllowlistEntries.id });

        if (inserted.length > 0) {
          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE,
            resourceId: workspaceId,
            changes: {
              anonymizationAllowlist: {
                old: null,
                new: {
                  added: {
                    id,
                    scope,
                    canonical,
                    label: body.label,
                    entityId: values.entityId,
                  },
                },
              },
            },
          });
        }

        return { type: "ok" as const, inserted: inserted.length };
      }),
    );
    if (result.type === "limit-exceeded") {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Workspace anonymization allowlist limit reached",
        }),
      );
    }
    return Result.ok({ inserted: result.inserted });
  },
);

export default createWorkspaceAnonymizationAllowlistEntry;

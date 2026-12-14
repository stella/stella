import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { AI_MEMORY_READ_MODES, aiMemoryUserSettings } from "@/api/db/schema";
import type { AiMemoryReadMode } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { AI_MEMORY_FEATURE_ID } from "@/api/lib/feature-access/registry";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

const DEFAULT_READ_MODE: AiMemoryReadMode = "on";

const getConfig = {
  effect: "unverified",
  featureAccess: { type: "required", featureId: AI_MEMORY_FEATURE_ID },
  contract: "patch",
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "assistant_chat" },
  access: "read",
} satisfies HandlerConfig;

export const getMemoryPreferences = createSafeRootHandler(
  getConfig,
  async function* ({ safeDb, session, user }) {
    const row = yield* Result.await(
      safeDb(async (tx) =>
        (
          await tx
            .select({ readMode: aiMemoryUserSettings.readMode })
            .from(aiMemoryUserSettings)
            .where(
              and(
                eq(
                  aiMemoryUserSettings.organizationId,
                  session.activeOrganizationId,
                ),
                eq(aiMemoryUserSettings.userId, user.id),
              ),
            )
            .limit(1)
        ).at(0),
      ),
    );
    return Result.ok({ readMode: row?.readMode ?? DEFAULT_READ_MODE });
  },
);

export const updateMemoryPreferencesBodySchema = v.object({
  readMode: v.picklist(AI_MEMORY_READ_MODES),
});

const patchConfig = {
  effect: "write",
  featureAccess: { type: "required", featureId: AI_MEMORY_FEATURE_ID },
  contract: "patch",
  permissions: { chat: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "assistant_chat" },
  realtime: noResourceSetUpdates(
    "Memory preference mutations invalidate the caller-scoped preference query after completion.",
  ),
  body: updateMemoryPreferencesBodySchema,
  aggregateMutation: {
    type: "independent",
    reason:
      "Upserts the calling member's own AI memory read-mode row in one transaction; no cross-row aggregate state.",
  },
} satisfies HandlerConfig;

export const updateMemoryPreferences = createSafeRootHandler(
  patchConfig,
  async function* ({
    body: { readMode },
    recordAuditEvent,
    safeDb,
    session,
    user,
  }) {
    const nextReadMode = yield* Result.await(
      safeDb(async (tx) => {
        const previous = (
          await tx
            .select({ readMode: aiMemoryUserSettings.readMode })
            .from(aiMemoryUserSettings)
            .where(
              and(
                eq(
                  aiMemoryUserSettings.organizationId,
                  session.activeOrganizationId,
                ),
                eq(aiMemoryUserSettings.userId, user.id),
              ),
            )
            .limit(1)
        ).at(0);
        const oldReadMode = previous?.readMode ?? DEFAULT_READ_MODE;

        await tx
          .insert(aiMemoryUserSettings)
          .values({
            organizationId: session.activeOrganizationId,
            userId: user.id,
            readMode,
          })
          .onConflictDoUpdate({
            target: [
              aiMemoryUserSettings.organizationId,
              aiMemoryUserSettings.userId,
            ],
            set: { readMode, updatedAt: new Date() },
          });

        if (oldReadMode !== readMode) {
          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.AI_MEMORY,
            resourceId: user.id,
            workspaceId: null,
            changes: { readMode: { old: oldReadMode, new: readMode } },
          });
        }

        return readMode;
      }),
    );

    return Result.ok({ readMode: nextReadMode });
  },
);

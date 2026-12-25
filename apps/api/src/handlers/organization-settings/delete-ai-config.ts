import { Result } from "better-result";
import { eq } from "drizzle-orm";

import { ABSENT_AI_CONFIG_REVISION } from "@stll/api-contract/organization-ai-config";

import { organizationSettings } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";

const config = {
  effect: "write",
  contract: "patch",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  mcp: { type: "internal", reason: "provider_secret" },
} satisfies HandlerConfig;

/**
 * Remove the org's AI config. Nulls the encrypted columns
 * so the org reverts to instance-level AI defaults.
 */
const deleteAIConfig = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, recordAuditEvent }) {
    yield* Result.await(
      safeDb(async (tx) => {
        await tx
          .update(organizationSettings)
          .set({
            aiConfigEncrypted: null,
            aiConfigIv: null,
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
          metadata: { field: "aiConfig", change: "cleared" },
        });
      }),
    );

    return Result.ok({
      deleted: true,
      revision: ABSENT_AI_CONFIG_REVISION,
    });
  },
);

export default deleteAIConfig;

import { Result } from "better-result";
import { and, eq, isNotNull, or } from "drizzle-orm";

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

/** Clear the org's stored DeepL API key. */
const deleteDeepLKey = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, recordAuditEvent }) {
    yield* Result.await(
      safeDb(async (tx) => {
        // Only a stored key is cleared, so only that is logged.
        const cleared = await tx
          .update(organizationSettings)
          .set({
            deeplApiKeyEncrypted: null,
            deeplApiKeyIv: null,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(
                organizationSettings.organizationId,
                session.activeOrganizationId,
              ),
              or(
                isNotNull(organizationSettings.deeplApiKeyEncrypted),
                isNotNull(organizationSettings.deeplApiKeyIv),
              ),
            ),
          )
          .returning({ id: organizationSettings.id });
        if (cleared.length === 0) {
          return;
        }

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
          resourceId: session.activeOrganizationId,
          metadata: { field: "deeplApiKey", change: "cleared" },
        });
      }),
    );

    return Result.ok({ deleted: true });
  },
);

export default deleteDeepLKey;

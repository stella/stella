import { Result } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { organizationSettings } from "@/api/db/schema";
import { organizationRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import {
  WEB_SEARCH_KEY_KINDS,
  webSearchKeyAuditField,
  webSearchKeyColumns,
} from "@/api/lib/web-search/keys";

const deleteWebSearchKeyBody = v.object({
  kind: v.picklist(WEB_SEARCH_KEY_KINDS),
});

const config = {
  effect: "write",
  contract: "patch",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  realtime: organizationRealtimeUpdates,
  mcp: { type: "internal", reason: "provider_secret" },
  body: deleteWebSearchKeyBody,
} satisfies HandlerConfig;

/** Clear one of the org's stored web-search BYOK keys. */
const deleteWebSearchKey = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, body, recordAuditEvent }) {
    const { kind } = body;
    const columns = webSearchKeyColumns(kind, null);

    yield* Result.await(
      safeDb(async (tx) => {
        await tx
          .update(organizationSettings)
          .set({
            ...(columns.webSearchApiKeyEncrypted !== undefined
              ? {
                  webSearchApiKeyEncrypted: columns.webSearchApiKeyEncrypted,
                }
              : {}),
            ...(columns.webSearchApiKeyIv !== undefined
              ? {
                  webSearchApiKeyIv: columns.webSearchApiKeyIv,
                }
              : {}),
            ...(columns.urlFetchApiKeyEncrypted !== undefined
              ? {
                  urlFetchApiKeyEncrypted: columns.urlFetchApiKeyEncrypted,
                }
              : {}),
            ...(columns.urlFetchApiKeyIv !== undefined
              ? {
                  urlFetchApiKeyIv: columns.urlFetchApiKeyIv,
                }
              : {}),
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
          metadata: { field: webSearchKeyAuditField(kind), change: "cleared" },
        });
      }),
    );

    return Result.ok({ kind, deleted: true });
  },
);

export default deleteWebSearchKey;

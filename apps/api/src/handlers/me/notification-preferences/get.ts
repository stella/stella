import { Result } from "better-result";

import type { NotificationPreferencesResponse } from "@stll/api-contract/notification-preferences";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { readNotificationOverrides } from "@/api/lib/db/account-row";
import { resolveNotificationPreferences } from "@/api/lib/notifications/notification-preferences";
import { hasPushDevice } from "@/api/lib/push/push-devices";

const config = {
  effect: "read",
  contract: "patch",
  // Every member reads their own preferences; nothing here is shared.
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "auth_plumbing" },
  access: "read",
} satisfies HandlerConfig;

/**
 * `GET /v1/me/notification-preferences`: how each kind of notification
 * reaches the caller, and whether they have a phone registered in this
 * organization for alerts.
 */
const readNotificationPreferences = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, user }) {
    const read = yield* Result.await(
      safeDb(async (tx) => ({
        overrides: (await readNotificationOverrides(tx, [user.id])).get(
          user.id,
        ),
        pushDeviceRegistered: await hasPushDevice(tx, {
          organizationId: session.activeOrganizationId,
          userId: user.id,
        }),
      })),
    );
    return Result.ok({
      preferences: resolveNotificationPreferences(read.overrides ?? {}),
      pushDeviceRegistered: read.pushDeviceRegistered,
    } satisfies NotificationPreferencesResponse);
  },
);

export default readNotificationPreferences;

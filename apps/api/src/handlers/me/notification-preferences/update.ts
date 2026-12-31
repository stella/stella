import { Result } from "better-result";

import { notificationPreferenceUpdateSchema } from "@stll/api-contract/notification-preferences";
import type { NotificationPreferencesResponse } from "@stll/api-contract/notification-preferences";
import { classifyFailure } from "@stll/errors";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { changeOwnNotificationOverrides } from "@/api/lib/db/account-row";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  answerNotificationPreferences,
  withNotificationChannel,
} from "@/api/lib/notifications/notification-preferences";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

const config = {
  effect: "write",
  contract: "patch",
  // permissions-exempt: the write touches only the caller's own account row;
  // workspace:read is the access floor every member has. A member route so
  // the phone app's token reaches it as a browser session does.
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: noResourceSetUpdates(
    "Each device reads the preferences when its settings open; the one that saves keeps the answer",
  ),
  mcp: { type: "internal", reason: "auth_plumbing" },
  body: notificationPreferenceUpdateSchema,
  aggregateMutation: {
    type: "independent",
    reason:
      "Sets one cell of the caller's own notification preferences under their account row lock; no other row shares an invariant with it.",
  },
} satisfies HandlerConfig;

/**
 * `PATCH /v1/me/notification-preferences`: turn one kind of notification on
 * or off on one channel for the caller, everywhere they are signed in.
 */
export const createUpdateNotificationPreferences = (
  changeOverrides: typeof changeOwnNotificationOverrides = changeOwnNotificationOverrides,
) =>
  createSafeRootHandler(config, async function* ({ body, user }) {
    const stored = yield* Result.await(
      Result.tryPromise({
        try: async () =>
          await changeOverrides(user.id, (current) =>
            withNotificationChannel(
              current,
              body.kind,
              body.channel,
              body.enabled,
            ),
          ),
        catch: (cause) =>
          classifyFailure(
            new HandlerError({
              status: 503,
              code: "service_unavailable",
              message:
                "Your notification settings could not be saved. Try again.",
              cause,
            }),
            "notification_preference_write_failed",
          ),
      }),
    );
    if (stored === null) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: "notification_preferences_account_missing",
          message: "User not found",
        }),
      );
    }
    return Result.ok({
      preferences: answerNotificationPreferences(
        stored,
      ) satisfies NotificationPreferencesResponse["preferences"],
    });
  });

const updateNotificationPreferences = createUpdateNotificationPreferences();
export default updateNotificationPreferences;

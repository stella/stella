import { Result } from "better-result";

import { dictationPreferencesSchema } from "@stll/api-contract/dictation-preferences";

import {
  ACCOUNT_ACCESS,
  createSafeRootHandler,
  safeHandlerResponseSchemas,
} from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { writeSyncedDictationPreferences } from "@/api/lib/dictation/learned-fixes";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

const config = {
  effect: "write",
  contract: "patch",
  permissions: { dictationLearnedFix: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: noResourceSetUpdates(
    "Each device syncs dictation preferences on launch and after its own changes",
  ),
  mcp: { type: "internal", reason: "native_tool_ui" },
  body: dictationPreferencesSchema,
  response: safeHandlerResponseSchemas(dictationPreferencesSchema),
  aggregateMutation: {
    type: "independent",
    reason:
      "One row per member, replaced only at the revision it read with monotonic updatedAt LWW.",
  },
} as const satisfies HandlerConfig;

/** Updates the member's synced dictation preferences and returns the winning copy. */
const updateDictationPreferencesHandler = createSafeRootHandler(
  config,
  async function* ({ body, safeDb, session, user }) {
    const preferences = yield* Result.await(
      safeDb(
        async (tx) =>
          await writeSyncedDictationPreferences(
            tx,
            { organizationId: session.activeOrganizationId, userId: user.id },
            body,
          ),
      ),
    );
    return Result.ok(preferences);
  },
);

export default updateDictationPreferencesHandler;

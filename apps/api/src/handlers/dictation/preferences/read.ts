import { Result } from "better-result";

import { dictationPreferencesSchema } from "@stll/api-contract/dictation-preferences";

import {
  ACCOUNT_ACCESS,
  createSafeRootHandler,
  safeHandlerResponseSchemas,
} from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { readSyncedDictationPreferences } from "@/api/lib/dictation/learned-fixes";

const config = {
  effect: "unverified",
  contract: "patch",
  permissions: { dictationLearnedFix: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: { type: "internal", reason: "native_tool_ui" },
  response: safeHandlerResponseSchemas(dictationPreferencesSchema),
} as const satisfies HandlerConfig;

/** The member's synced dictation preferences in the active organization. */
const readDictationPreferencesHandler = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, user }) {
    const preferences = yield* Result.await(
      safeDb(
        async (tx) =>
          await readSyncedDictationPreferences(tx, {
            organizationId: session.activeOrganizationId,
            userId: user.id,
          }),
      ),
    );
    return Result.ok(preferences);
  },
);

export default readDictationPreferencesHandler;

import { Result } from "better-result";
import * as v from "valibot";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { revokeMachineApiKey } from "@/api/lib/machine-api-keys/personal-lifecycle";

const revokeApiKeyBody = v.object({
  keyId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
});

const config = {
  effect: "write",
  contract: "patch",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  mcp: { type: "internal", reason: "provider_secret" },
  body: revokeApiKeyBody,
  aggregateMutation: {
    type: "independent",
    reason:
      "Revokes a single organization API key row with no cross-table aggregate invariant.",
  },
} satisfies HandlerConfig;

/**
 * Revoke a machine API key by disabling it.
 *
 * The row is kept: it carries the audit trail and the `start` prefix an
 * operator needs to match a leaked credential back to the key that leaked, and
 * a deleted row would take both with it. `mcp/api-key-auth.ts` rejects a
 * disabled key, so this takes effect on the next request the credential makes.
 */
export default createSafeRootHandler(
  config,
  async function* ({ session, user, body, recordAuditEvent }) {
    const revoked = yield* Result.await(
      revokeMachineApiKey({
        keyId: body.keyId,
        organizationId: session.activeOrganizationId,
        userId: user.id,
        recordAuditEvent,
      }),
    );
    return Result.ok(revoked);
  },
);

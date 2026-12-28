import { Result } from "better-result";
import * as v from "valibot";

import { machineApiKeyExpiresInDaysSchema } from "@/api/handlers/api-keys/mint";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { rotateMachineApiKey } from "@/api/lib/machine-api-keys/personal-lifecycle";

const rotateApiKeyBody = v.object({
  keyId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  expiresInDays: machineApiKeyExpiresInDaysSchema,
});

const config = {
  effect: "write",
  contract: "patch",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  mcp: { type: "internal", reason: "provider_secret" },
  body: rotateApiKeyBody,
  aggregateMutation: {
    type: "independent",
    reason:
      "Rotates a single organization API key row with no cross-table aggregate invariant.",
  },
} satisfies HandlerConfig;

/**
 * Rotate a machine API key: replace it with one carrying the same name, scopes,
 * and permissions, and end the original.
 *
 * The secret is returned only for a rotation that was saved. When saving fails,
 * nothing changes: the original keeps working and the request can be repeated.
 *
 * The stored permissions are re-validated against the caller's *current* role,
 * not grandfathered: a rotation performed after the caller was demoted must not
 * re-issue authority they no longer hold.
 */
export default createSafeRootHandler(
  config,
  async function* ({ session, user, body, recordAuditEvent }) {
    const rotated = yield* Result.await(
      rotateMachineApiKey({
        keyId: body.keyId,
        expiresInDays: body.expiresInDays,
        organizationId: session.activeOrganizationId,
        userId: user.id,
        sessionId: session.id,
        recordAuditEvent,
      }),
    );

    return Result.ok({
      id: rotated.id,
      name: rotated.name,
      start: rotated.start,
      key: rotated.key,
      scopes: rotated.scopes,
      expiresAt: rotated.expiresAt,
      revokedKeyId: rotated.revokedKeyId,
    });
  },
);

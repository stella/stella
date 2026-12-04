import { Result } from "better-result";
import * as v from "valibot";

import {
  machineApiKeyAudienceSchema,
  machineApiKeyExpiresInDaysSchema,
  machineApiKeyNameSchema,
  machineApiKeyPermissionsBodySchema,
  machineApiKeyScopesSchema,
  validateGrantablePermissions,
} from "@/api/handlers/api-keys/mint";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { issueMachineApiKey } from "@/api/lib/machine-api-keys/personal-lifecycle";

const createApiKeyBody = v.object({
  name: machineApiKeyNameSchema,
  scopes: machineApiKeyScopesSchema,
  permissions: machineApiKeyPermissionsBodySchema,
  expiresInDays: machineApiKeyExpiresInDaysSchema,
  audience: machineApiKeyAudienceSchema,
});

const config = {
  effect: "write",
  contract: "patch",
  // Owner/admin only. Minting a credential that acts inside the organization is
  // an organization-configuration act, and this is the same statement the other
  // org-scoped secret endpoints (AI provider config, DeepL key) are gated on.
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  // Secret material must never transit an agent surface: the response carries
  // the plaintext credential, and an agent able to mint credentials could grant
  // itself durable access outside the consent flow that granted it its own.
  mcp: { type: "internal", reason: "provider_secret" },
  body: createApiKeyBody,
  aggregateMutation: {
    type: "independent",
    reason:
      "Inserts a new organization API key row with no cross-table aggregate invariant.",
  },
} satisfies HandlerConfig;

/**
 * Mint a machine (CI / agent / CLI) API key for the caller, scoped to their
 * active organization.
 *
 * The plaintext key in the response is shown exactly once: only a SHA-256
 * digest is stored, and there is deliberately no read-back endpoint. The audit
 * record therefore holds the id, name, and scopes — never the secret or its
 * digest.
 */
const createMachineApiKey = createSafeRootHandler(
  config,
  async function* ({ session, user, body, memberRole, recordAuditEvent }) {
    const validation = validateGrantablePermissions({
      memberRole,
      requested: body.permissions,
    });

    if (validation.type === "error") {
      return Result.err(validation.error);
    }

    const minted = yield* Result.await(
      issueMachineApiKey({
        sessionId: session.id,
        name: body.name,
        scopes: [...body.scopes],
        permissions: body.permissions,
        expiresInDays: body.expiresInDays,
        audience: body.audience,
        // Ownership never comes from the body: the key belongs to the caller,
        // in the organization the session says they are acting in.
        userId: user.id,
        organizationId: session.activeOrganizationId,
        recordAuditEvent,
        auditEvent: (key) => ({
          action: AUDIT_ACTION.CREATE,
          resourceType: AUDIT_RESOURCE_TYPE.MACHINE_API_KEY,
          resourceId: key.id,
          metadata: {
            name: key.name,
            scopes: key.scopes,
            permissions: key.permissions,
            audience: key.audience ?? null,
          },
        }),
      }),
    );

    return Result.ok({
      id: minted.id,
      name: minted.name,
      start: minted.start,
      key: minted.key,
      scopes: minted.scopes,
      audience: minted.audience,
      expiresAt: minted.expiresAt,
    });
  },
);

export default createMachineApiKey;

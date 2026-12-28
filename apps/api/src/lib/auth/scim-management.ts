import { runWithTransaction } from "@better-auth/core/context";
import { isAPIError } from "@better-auth/core/utils/is-api-error";
import type { SCIMManagedCredential } from "@better-auth/scim";
import { Result, TaggedError } from "better-result";
import { randomBytes } from "node:crypto";

import type {
  CreateOrganizationScimTokenResponse,
  OrganizationScimTokenSummary,
} from "@stll/api-contract/sso";
import { declareFingerprintFields } from "@stll/errors";
import { DAY_IN_MS, Temporal } from "@stll/time";

import { getAuth } from "@/api/lib/auth";
import { requireAuthAdapterTransaction } from "@/api/lib/auth/auth-adapter-transaction";
import { SCIM_ALL_SCOPES } from "@/api/lib/auth/scim-provisioning";
import type { SafeId } from "@/api/lib/branded-types";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
} from "@/api/lib/db/audit-recording";
import type { AuditRecorder } from "@/api/lib/db/audit-recording";

const DEFAULT_TOKEN_LIFETIME_DAYS = 365;

export class ScimManagementError extends TaggedError("ScimManagementError")<{
  reason:
    | "not_found"
    | "token_limit_reached"
    | "token_not_active"
    | "changed_concurrently"
    | "operation_failed";
  message: string;
  cause?: unknown;
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

const toSummary = (
  credential: SCIMManagedCredential,
): OrganizationScimTokenSummary => ({
  id: credential.credentialId,
  status: credential.status,
  expiresAt: credential.expiresAt.toISOString(),
  createdAt: credential.createdAt.toISOString(),
  lastUsedAt: credential.lastUsedAt
    ? credential.lastUsedAt.toISOString()
    : null,
  revokedAt: credential.revokedAt ? credential.revokedAt.toISOString() : null,
});

/** The conflicts a person can act on; the plugin gives them no code, only text. */
const PLUGIN_CONFLICT = {
  tokenLimit:
    "Managed SCIM connection has the maximum number of active credentials",
  tokenNotActive: "Managed SCIM credential is not active",
} as const;

const mapPluginConflict = (message: string): ScimManagementError => {
  switch (message) {
    case PLUGIN_CONFLICT.tokenLimit:
      return new ScimManagementError({
        reason: "token_limit_reached",
        message:
          "Maximum number of active SCIM tokens reached. Revoke an unused token first.",
      });
    case PLUGIN_CONFLICT.tokenNotActive:
      return new ScimManagementError({
        reason: "token_not_active",
        message: "This SCIM token is no longer active.",
      });
    default:
      return new ScimManagementError({
        reason: "changed_concurrently",
        message:
          "The SCIM connection changed while this request ran. Try again.",
      });
  }
};

const tokenNotFound = () =>
  new ScimManagementError({
    reason: "not_found",
    message: "SCIM token not found.",
  });

const mapPluginError = (error: unknown): ScimManagementError => {
  if (isAPIError(error)) {
    if (error.statusCode === 404) {
      return tokenNotFound();
    }
    if (error.statusCode === 409) {
      return mapPluginConflict(error.message);
    }
  }
  return new ScimManagementError({
    reason: "operation_failed",
    message: "Failed to manage SCIM credential.",
    cause: error,
  });
};

export const listOrganizationScimTokens = async (
  organizationId: SafeId<"organization">,
): Promise<Result<OrganizationScimTokenSummary[], ScimManagementError>> =>
  await Result.tryPromise({
    try: async () => {
      const auth = getAuth();
      const { connections } = await auth.api.listSCIMManagedConnections({
        body: { provisioningDomainId: organizationId },
      });
      const activeConnection = connections.find((c) => c.status === "active");
      if (!activeConnection) {
        return [];
      }
      const { credentials } = await auth.api.getSCIMManagedConnection({
        body: {
          connectionId: activeConnection.connectionId,
          provisioningDomainId: organizationId,
        },
      });
      return credentials.map(toSummary).toSorted((a, b) => {
        if (a.createdAt < b.createdAt) {
          return 1;
        }
        if (a.createdAt > b.createdAt) {
          return -1;
        }
        return 0;
      });
    },
    catch: mapPluginError,
  });

type ChangeScimCredentialOptions<T> = {
  organizationId: SafeId<"organization">;
  /** The change and its audit entry; both commit, or neither does. */
  change: (context: {
    auth: ReturnType<typeof getAuth>;
    /** The organization's active connection, if a token was ever created. */
    connectionId: string | undefined;
    tx: ReturnType<typeof requireAuthAdapterTransaction>;
  }) => Promise<T>;
};

/**
 * Runs a credential change in one Better Auth transaction, which the plugin's
 * endpoints join. The organization's lock serialises its changes, so two first
 * tokens never create two connections.
 */
const changeScimCredential = async <T>({
  organizationId,
  change,
}: ChangeScimCredentialOptions<T>): Promise<Result<T, ScimManagementError>> =>
  await Result.tryPromise({
    try: async () => {
      const auth = getAuth();
      const { adapter } = await auth.$context;
      return await runWithTransaction(adapter, async () => {
        const tx = requireAuthAdapterTransaction();
        await withAggregateLock({
          tx,
          aggregate: "organization",
          id: organizationId,
          mode: "update",
        });
        const { connections } = await auth.api.listSCIMManagedConnections({
          body: { provisioningDomainId: organizationId },
        });
        const active = connections.find(
          (connection) => connection.status === "active",
        );
        return await change({ auth, connectionId: active?.connectionId, tx });
      });
    },
    catch: mapPluginError,
  });

export type CreateOrganizationScimTokenArgs = {
  organizationId: SafeId<"organization">;
  actorId: SafeId<"user">;
  expiresInDays?: number | undefined;
  recordAuditEvent: AuditRecorder;
};

export const createOrganizationScimToken = async ({
  organizationId,
  actorId,
  expiresInDays,
  recordAuditEvent,
}: CreateOrganizationScimTokenArgs): Promise<
  Result<CreateOrganizationScimTokenResponse, ScimManagementError>
> => {
  const lifetimeDays = expiresInDays ?? DEFAULT_TOKEN_LIFETIME_DAYS;
  const expiresAt = new Date(
    Temporal.Now.instant().epochMilliseconds + lifetimeDays * DAY_IN_MS,
  );
  const credentialRequest = {
    provisioningDomainId: organizationId,
    actorId,
    scopes: [...SCIM_ALL_SCOPES],
    expiresAt,
  };

  return await changeScimCredential({
    organizationId,
    change: async ({ auth, connectionId, tx }) => {
      const issued =
        connectionId === undefined
          ? await auth.api.createSCIMManagedConnection({
              body: {
                ...credentialRequest,
                creationRequestId: `scim_req_${randomBytes(16).toString("hex")}`,
              },
            })
          : await auth.api.rotateSCIMManagedCredential({
              body: { ...credentialRequest, connectionId },
            });
      const token = toSummary(issued.credential);
      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.CREATE,
        resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
        resourceId: token.id,
        metadata: {
          setting: "scim_token",
          credentialId: token.id,
          expiresAt: token.expiresAt,
        },
      });
      return { token, bearerToken: issued.token };
    },
  });
};

export type RevokeOrganizationScimTokenArgs = {
  organizationId: SafeId<"organization">;
  credentialId: string;
  actorId: SafeId<"user">;
  recordAuditEvent: AuditRecorder;
};

export const revokeOrganizationScimToken = async ({
  organizationId,
  credentialId,
  actorId,
  recordAuditEvent,
}: RevokeOrganizationScimTokenArgs): Promise<
  Result<{ revoked: true }, ScimManagementError>
> => {
  const changed = await changeScimCredential({
    organizationId,
    change: async ({ auth, connectionId, tx }) => {
      if (connectionId === undefined) {
        return Result.err(tokenNotFound());
      }
      await auth.api.revokeSCIMManagedCredential({
        body: {
          connectionId,
          provisioningDomainId: organizationId,
          credentialId,
          actorId,
        },
      });
      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.DELETE,
        resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
        resourceId: credentialId,
        metadata: { setting: "scim_token", credentialId },
      });
      return Result.ok({ revoked: true as const });
    },
  });
  return Result.flatten(changed);
};

import { API_KEY_TABLE_NAME, defaultKeyHasher } from "@better-auth/api-key";
import type { ApiKey } from "@better-auth/api-key/types";
import { safeJSONParse } from "@better-auth/core/utils/json";
import type { AuthContext } from "better-auth";
import { panic } from "better-result";
import * as v from "valibot";

import { DAY_IN_MS, Temporal } from "@stll/time";

import { rootDb } from "@/api/db/root";
import { runOutsideRouteEffect } from "@/api/http/route-effect-probe";
import { getAuth, resolveCredentialMemberAdmission } from "@/api/lib/auth";
import type { VerifyApiKey } from "@/api/lib/auth/api-key-endpoints";
import {
  API_KEY_REFUSAL_REASON,
  type ApiKeyRefusalReason,
  logApiKeyRefusal,
} from "@/api/lib/auth/api-key-refusal-log";
import { verifyApiKeyOutcome } from "@/api/lib/auth/api-key-verification";
import type { ResolveCredentialMemberAuthorization } from "@/api/lib/auth/member-authorization";
import {
  API_KEY_KIND,
  API_KEY_POLICY,
  isMachineApiKeyAudienceAllowed,
  MACHINE_API_KEY_CONFIG_ID,
  machineApiKeyMetadataSchema,
  machineApiKeyPermissionsSchema,
  parseMachineApiKeyPermissions,
} from "@/api/lib/machine-api-key-config";
import { personalApiKeyPermissionsAllowed } from "@/api/lib/machine-api-keys/personal-policy";
import { readPersonalApiKeyPolicy } from "@/api/lib/machine-api-keys/personal-policy-reader";
import { isMemberRole } from "@/api/lib/member-roles";
import {
  hasMemberPermission,
  sessionMemberRole,
} from "@/api/lib/permission-authorization";
import { brandActorSessionIdentity } from "@/api/lib/safe-id-boundaries";
import type { McpSession } from "@/api/mcp/auth";
import { getMcpResourceModeConfig, type McpMode } from "@/api/mcp/constants";
import {
  McpAuthenticationError,
  McpCredentialLimitedError,
  McpTokenVerificationError,
} from "@/api/mcp/errors";

/**
 * Resolve a machine API key into the same authorization identity the JWT
 * bearer path produces, while retaining credential-specific audit provenance.
 * Both credential types still land on one authorization path.
 *
 * This adds a credential type; it does not relax anything. The returned session
 * is handed to `resolveMcpSessionContext` unchanged, which independently
 * re-runs the member lookup and derives the RLS database identity from
 * `userId` + `organizationId`. Two properties make that safe:
 *
 *  1. `referenceId` is a **user** id (the plugin runs with `references: "user"`),
 *     so the principal a key resolves to is a real user who must hold a `member`
 *     row in the owning org — the same requirement a JWT subject has. There is
 *     no synthetic machine principal and no path that skips the member check.
 *  2. The organization id comes from the key's server-written metadata, never
 *     from the caller. A key cannot ask to be resolved against a different org.
 *
 * On top of that this re-checks the key's stored permissions against the
 * owner's *current* role, so demoting or removing a member immediately shrinks
 * or kills every key they minted, without anyone having to remember to revoke.
 *
 * `mode` is the audience path the credential was presented on. The bearer path
 * gets this for free from the token's `aud` claim; a key carries no claim to
 * check, so a key minted for one audience is refused on another here. A key
 * with no audience in its metadata predates the binding and stays usable
 * anywhere, which is what it could already do.
 */
type MachineApiKeyCredential = { session: McpSession; expiresAt: Date | null };

/**
 * Where a key is presented to read its own expiry rather than to reach a
 * resource. An audience binding limits what a key can reach; it never hides
 * the key's own lifetime from its holder, so every audience is accepted here.
 * Only `resolveOwnMachineApiKeyCredential` presents a key this way; no MCP
 * transport mode can.
 */
const KEY_SELF_INSPECTION = "self_inspection";

type MachineApiKeyDependencies = {
  verifyApiKey?: VerifyApiKey;
  db?: Parameters<typeof verifyApiKeyOutcome>[0]["db"];
  resolveAuthorization?: ResolveCredentialMemberAuthorization;
  resolvePersonalPolicy?: typeof readPersonalApiKeyPolicy;
};

type ReadMachineApiKeyDependencies = {
  clock?: Pick<typeof Temporal.Now, "instant"> | undefined;
  getAuthContext?:
    | (() => Promise<{ adapter: Pick<AuthContext["adapter"], "findOne"> }>)
    | undefined;
};

/** Read the plugin's stored digest without consuming or refilling any budget. */
const readMachineApiKey = async (
  credential: string,
  {
    getAuthContext = async () => getAuth().$context,
    clock = Temporal.Now,
  }: ReadMachineApiKeyDependencies,
) => {
  const { adapter } = await getAuthContext();
  const key = await adapter.findOne<
    Omit<ApiKey, "permissions"> & { permissions: string | null }
  >({
    model: API_KEY_TABLE_NAME,
    where: [
      { field: "key", value: await defaultKeyHasher(credential) },
      { field: "configId", value: MACHINE_API_KEY_CONFIG_ID },
    ],
  });
  if (
    key === null ||
    (key.expiresAt !== null &&
      key.expiresAt.getTime() < clock.instant().epochMilliseconds)
  ) {
    return null;
  }
  return {
    ...key,
    permissions:
      key.permissions === null ? null : safeJSONParse(key.permissions),
    metadata:
      typeof key.metadata === "string"
        ? safeJSONParse(key.metadata)
        : key.metadata,
  };
};

const invalidMachineApiKey = () =>
  new McpAuthenticationError({ message: "Invalid or expired API key" });

/** The presented key once the plugin counted this use of it. */
const meterMachineApiKey = async (
  credential: string,
  {
    mode,
    verifyApiKey,
    db = rootDb,
  }: {
    mode: PresentedMachineApiKeyOptions["mode"];
    verifyApiKey: MachineApiKeyDependencies["verifyApiKey"];
    db: MachineApiKeyDependencies["db"];
  },
) => {
  // The key's own use bookkeeping, not the route's effect.
  const outcome = await runOutsideRouteEffect(
    async () =>
      await verifyApiKeyOutcome({
        // Scoping to this configuration means a key minted under any other
        // configuration fails here rather than being accepted as a machine key.
        configId: MACHINE_API_KEY_CONFIG_ID,
        key: credential,
        verifyApiKey: () => verifyApiKey ?? getAuth().api.verifyApiKey,
        db,
        now: () => Temporal.Now.instant().epochMilliseconds,
      }),
  );
  switch (outcome.status) {
    case "valid":
      return outcome.key;
    case "refused":
      logApiKeyRefusal({ reason: outcome.reason, mode });
      throw invalidMachineApiKey();
    case "limited":
      throw new McpCredentialLimitedError({
        message: "Too many requests with this API key. Try again shortly.",
        ...(outcome.retryAfterMs === undefined
          ? {}
          : { retryAfterMs: outcome.retryAfterMs }),
      });
    case "undecided":
      throw new McpTokenVerificationError({
        message: "API key verification is temporarily unavailable",
        cause: outcome.cause,
      });
    default:
      outcome satisfies never;
      return panic("Unhandled API key verification outcome");
  }
};

type PresentedMachineApiKeyOptions = MachineApiKeyDependencies &
  ReadMachineApiKeyDependencies & {
    mode: McpMode | typeof KEY_SELF_INSPECTION;
    metering: "metered" | "read_only";
  };

const resolvePresentedMachineApiKey = async (
  credential: string,
  {
    mode,
    metering,
    verifyApiKey,
    db,
    getAuthContext,
    clock,
    // The key's owner is admitted or refused by the MCP member lookup that
    // follows (`admitMcpMember`), which answers a two-factor refusal with
    // what to do next instead of an unknown-key error.
    resolveAuthorization = resolveCredentialMemberAdmission,
    resolvePersonalPolicy = readPersonalApiKeyPolicy,
  }: PresentedMachineApiKeyOptions,
): Promise<MachineApiKeyCredential> => {
  const key =
    metering === "metered"
      ? await meterMachineApiKey(credential, { mode, verifyApiKey, db })
      : await readMachineApiKey(credential, { getAuthContext, clock });

  const metadata = v.safeParse(machineApiKeyMetadataSchema, key?.metadata);
  const rejectCredential = (
    reason: ApiKeyRefusalReason,
    error = invalidMachineApiKey(),
  ): McpAuthenticationError => {
    logApiKeyRefusal({
      reason,
      mode,
      ...(key
        ? {
            key: {
              start: key.start,
              ...(metadata.success ? { kind: metadata.output.kind } : {}),
            },
          }
        : {}),
    });
    return error;
  };

  if (key === null) {
    throw rejectCredential(API_KEY_REFUSAL_REASON.invalid);
  }

  // `enabled` is surfaced separately from validity by the plugin; a revoked key
  // is disabled rather than deleted so its audit trail survives.
  if (!key.enabled) {
    throw rejectCredential(API_KEY_REFUSAL_REASON.disabled);
  }

  // Both metadata validity and audience binding are decided before the owner
  // lookup. A mismatch names only the binding already carried by the presented
  // credential and cannot probe whether its owner is still a member.
  if (!metadata.success) {
    throw rejectCredential(API_KEY_REFUSAL_REASON.invalidMetadata);
  }
  if (
    mode !== KEY_SELF_INSPECTION &&
    !isMachineApiKeyAudienceAllowed({
      audience: metadata.output.audience,
      mode,
    })
  ) {
    const audience = metadata.output.audience ?? mode;
    throw rejectCredential(
      API_KEY_REFUSAL_REASON.audienceMismatch,
      new McpAuthenticationError({
        message: `This API key is bound to the ${audience} audience. Use ${getMcpResourceModeConfig(audience).httpPath}.`,
      }),
    );
  }

  const storedPermissions = v.safeParse(
    machineApiKeyPermissionsSchema,
    key.permissions,
  );
  if (!storedPermissions.success) {
    throw rejectCredential(API_KEY_REFUSAL_REASON.invalidPermissions);
  }

  const parsedPermissions = parseMachineApiKeyPermissions(
    storedPermissions.output,
  );
  if (parsedPermissions.type !== "valid") {
    throw rejectCredential(API_KEY_REFUSAL_REASON.invalidPermissions);
  }

  const { organizationId, scopes } = metadata.output;
  const userId = key.referenceId;
  const identity = brandActorSessionIdentity({ organizationId, userId });
  const personalPolicy =
    metadata.output.kind === API_KEY_KIND.personal &&
    (!personalApiKeyPermissionsAllowed(
      storedPermissions.output,
      metadata.output.scopes,
    ) ||
      key.expiresAt === null ||
      key.expiresAt.getTime() - key.createdAt.getTime() >
        API_KEY_POLICY.personal.maxDays * DAY_IN_MS ||
      (await resolvePersonalPolicy(identity.organizationId)) !== "enabled")
      ? "denied"
      : "allowed";

  // The live membership check. `resolveMcpSessionContext` runs this again for
  // the session it builds; doing it here as well is what lets the permission
  // re-check below happen before any session exists, and re-running an
  // authorization check is the safe direction to duplicate in.
  //
  // Branding happens here, at the same boundary `resolveMcpSessionContext` uses:
  // these two ids arrive as plain strings (one parsed out of a metadata column,
  // one read off the key row) and only become ownership ids once they cross it.
  // A key used against the MCP server is decided as an AI assistant; the
  // session admission answers the refusal (`admitMcpMember`).
  const authorization = await resolveAuthorization({
    ...identity,
    aiClient: "ai_client",
  });

  if (
    personalPolicy === "denied" ||
    !authorization ||
    !isMemberRole(authorization.role)
  ) {
    throw rejectCredential(
      personalPolicy === "denied"
        ? API_KEY_REFUSAL_REASON.personalPolicy
        : API_KEY_REFUSAL_REASON.inactiveMember,
    );
  }

  // The escalation guard, evaluated against the role the owner holds *now*
  // rather than the one they held at creation. A key can only ever be a subset
  // of its owner's current authority, so the check reads the owner's role
  // as a session would.
  if (
    !hasMemberPermission(
      sessionMemberRole(authorization.role, authorization.billingAccess),
      parsedPermissions.permissions,
    )
  ) {
    throw rejectCredential(API_KEY_REFUSAL_REASON.rolePermissions);
  }

  return {
    expiresAt: key.expiresAt,
    session: {
      credential: {
        type:
          metadata.output.kind === API_KEY_KIND.personal
            ? "personal_api_key"
            : "machine_api_key",
        id: key.id,
        name: key.name ?? "Machine API key",
        // The set the check above proved the owner's role can grant. It travels
        // with the session so authorization can hold the key to it, rather than
        // to the whole role the owner happens to have.
        permissions: parsedPermissions.permissions,
      },
      organizationId,
      scopes: [...scopes],
      userId,
    },
  };
};

export const resolveMachineApiKeyCredential = async (
  credential: string,
  {
    mode = "default",
    ...dependencies
  }: MachineApiKeyDependencies & { mode?: McpMode | undefined } = {},
): Promise<MachineApiKeyCredential> =>
  await resolvePresentedMachineApiKey(credential, {
    ...dependencies,
    mode,
    metering: "metered",
  });

/** The key's own record, for its holder; any audience binding is accepted. */
export const resolveOwnMachineApiKeyCredential = async (
  credential: string,
  dependencies: MachineApiKeyDependencies = {},
): Promise<MachineApiKeyCredential> =>
  await resolvePresentedMachineApiKey(credential, {
    ...dependencies,
    mode: KEY_SELF_INSPECTION,
    metering: "metered",
  });

/** MCP consumers need only the session; lifecycle observers also need expiry. */
export const resolveMachineApiKeySession = async (
  ...args: Parameters<typeof resolveMachineApiKeyCredential>
) => (await resolveMachineApiKeyCredential(...args)).session;

/** Recheck live credential authority without recording another API request. */
export const revalidateMachineApiKeySession = async (
  credential: string,
  {
    mode = "default",
    ...dependencies
  }: Omit<MachineApiKeyDependencies, "verifyApiKey"> &
    ReadMachineApiKeyDependencies & { mode?: McpMode | undefined } = {},
): Promise<McpSession> =>
  (
    await resolvePresentedMachineApiKey(credential, {
      ...dependencies,
      mode,
      metering: "read_only",
    })
  ).session;

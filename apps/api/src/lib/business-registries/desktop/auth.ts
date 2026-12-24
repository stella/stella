import { defaultKeyHasher } from "@better-auth/api-key";
import { panic, Result } from "better-result";

import type { PermissionInput } from "@stll/permissions";
import { Temporal } from "@stll/time";

import { rlsDb } from "@/api/db/root";
import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  createMembershipScopedDb,
  TRANSACTION_DEADLINE,
} from "@/api/db/scoped";
import { env } from "@/api/env";
import { runOutsideRouteEffect } from "@/api/http/route-effect-probe";
import { createAuditRecorder } from "@/api/lib/audit-log";
import {
  featureAccessSnapshotFromAuthorization,
  getAuth,
  resolveCredentialMemberAuthorization,
  verifyStoredApiKey,
} from "@/api/lib/auth";
import type { VerifyApiKey } from "@/api/lib/auth/api-key-endpoints";
import {
  API_KEY_REFUSAL_REASON,
  type ApiKeyRefusalReason,
  logApiKeyRefusal,
} from "@/api/lib/auth/api-key-refusal-log";
import { verifyApiKeyOutcome } from "@/api/lib/auth/api-key-verification";
import type { SafeId } from "@/api/lib/branded-types";
import {
  DESKTOP_ACCOUNT_PERMISSION,
  DESKTOP_REGISTRY_KEY_CONFIG,
  DESKTOP_REGISTRY_PERMISSION,
  parseDesktopRegistryMetadata,
} from "@/api/lib/business-registries/desktop/config";
import {
  desktopProofRequestUrl,
  VerifiedDesktopDeviceProof,
} from "@/api/lib/business-registries/desktop/proof";
import { ConsumedDesktopDeviceProof } from "@/api/lib/business-registries/desktop/proof-store";
import { probeDesktopCredential } from "@/api/lib/business-registries/desktop/renewal";
import {
  DESKTOP_REGISTRY_REQUEST_AUTHORIZATION_MAX_LENGTH,
  DESKTOP_REGISTRY_REQUEST_AUTHORIZATION_PREFIX,
  DESKTOP_REGISTRY_UNKNOWN_TOKEN_RESPONSE,
} from "@/api/lib/business-registries/desktop/request-contract";
import { revokeDesktopRegistryCredential } from "@/api/lib/business-registries/desktop/revocation";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { isMemberRole } from "@/api/lib/member-roles";
import {
  hasMemberPermission,
  sessionMemberRole,
} from "@/api/lib/permission-authorization";
import { brandActorSessionIdentity } from "@/api/lib/safe-id-boundaries";

const rejected = () =>
  new HandlerError({
    status: DESKTOP_REGISTRY_UNKNOWN_TOKEN_RESPONSE.status,
    message: DESKTOP_REGISTRY_UNKNOWN_TOKEN_RESPONSE.body.message,
  });

const forbidden = () =>
  new HandlerError({
    status: 403,
    message: "Your role does not allow this desktop operation",
  });

const rateLimited = (retryAfterMs?: number) =>
  new HandlerError({
    status: 429,
    code: "rate_limited",
    message: "Too many desktop requests. Try again shortly.",
    retryable: true,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  });

const unavailable = (cause?: unknown) =>
  new HandlerError({
    status: 503,
    code: "internal_error",
    message: "Registry authorization is unavailable",
    ...(cause === undefined ? {} : { cause }),
  });

/**
 * A missing membership ends the account link (401); a live member whose role
 * lacks the operation's permission keeps it (403). The desktop account acts
 * with the person's own live role.
 */
export const authorizeDesktopMember = (
  member: { role: string } | null,
  permission: PermissionInput,
): Result<ReturnType<typeof sessionMemberRole>, HandlerError<401 | 403>> => {
  if (!member || !isMemberRole(member.role)) {
    return Result.err(rejected());
  }
  const memberRole = sessionMemberRole(member.role);
  if (!hasMemberPermission(memberRole, permission)) {
    return Result.err(forbidden());
  }
  return Result.ok(memberRole);
};

// Authentication owns the RLS bootstrap; registry handlers receive only the
// resulting scoped database. This never creates a browser or MCP session.
type DesktopRegistryAuthorization = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  keyId: string;
  consumedProof: ConsumedDesktopDeviceProof;
  scopedDb: ScopedDb;
  memberRole: ReturnType<typeof sessionMemberRole>;
  featureAccessSnapshot: ReturnType<
    typeof featureAccessSnapshotFromAuthorization
  >;
};

// The credential stores take the owner connection as an optional `db` and
// default to it, so production passes none and only the matrix substitutes.
type DesktopCredentialOwnerDb = NonNullable<
  Parameters<typeof probeDesktopCredential>[0]["db"]
> &
  NonNullable<Parameters<typeof verifyApiKeyOutcome>[0]["db"]>;

type DesktopCredentialInfrastructure = {
  ownerDb?: DesktopCredentialOwnerDb;
  membershipDb: typeof rlsDb;
  // A getter, so authentication starts only for a request that carries a
  // desktop credential, inside the step that maps its failure to 503.
  verifyApiKey: () => VerifyApiKey;
  resolveMember: typeof resolveCredentialMemberAuthorization;
};

/**
 * Builds the desktop credential authorizers over explicit infrastructure so
 * the cross-tenant matrix can drive the real authorization path against its
 * own databases. Production uses `authorizeDesktopAccount` and
 * `authorizeDesktopRegistry` below.
 */
export const createDesktopCredentialAuthorizers = ({
  ownerDb,
  membershipDb,
  verifyApiKey,
  resolveMember,
}: DesktopCredentialInfrastructure) => {
  // Omitted for production, so each store keeps its own owner default.
  const ownerDbOption = ownerDb === undefined ? {} : { db: ownerDb };

  const authorizeDesktopCredential = async (
    request: Request,
    permission: PermissionInput,
  ): Promise<
    Result<DesktopRegistryAuthorization, HandlerError<401 | 403 | 429 | 503>>
  > => {
    const authorization = request.headers.get("authorization");
    if (
      !authorization?.startsWith(
        DESKTOP_REGISTRY_REQUEST_AUTHORIZATION_PREFIX,
      ) ||
      authorization.length > DESKTOP_REGISTRY_REQUEST_AUTHORIZATION_MAX_LENGTH
    ) {
      return Result.err(rejected());
    }
    const verificationOptions = {
      configId: DESKTOP_REGISTRY_KEY_CONFIG,
      key: authorization.slice(7),
      verifyApiKey,
      now: () => Temporal.Now.instant().epochMilliseconds,
    };
    const outcome =
      ownerDb === undefined
        ? await verifyStoredApiKey(verificationOptions)
        : await verifyApiKeyOutcome({ ...verificationOptions, db: ownerDb });
    const rejectKey = (
      reason: ApiKeyRefusalReason,
      start: string | null | undefined,
      error: HandlerError<401 | 403> = rejected(),
    ) => {
      logApiKeyRefusal({
        reason,
        mode: "desktop",
        ...(start === undefined ? {} : { key: { start } }),
      });
      return error;
    };
    switch (outcome.status) {
      case "valid":
        break;
      case "refused":
        return Result.err(rejectKey(outcome.reason, undefined));
      case "limited":
        return Result.err(rateLimited(outcome.retryAfterMs));
      case "undecided":
        return Result.err(unavailable(outcome.cause));
      default: {
        outcome satisfies never;
        return panic("Unhandled API key verification outcome");
      }
    }
    const { key } = outcome;
    if (!key.enabled) {
      return Result.err(rejectKey(API_KEY_REFUSAL_REASON.disabled, key.start));
    }
    if (key.expiresAt !== null) {
      return Result.err(
        rejectKey(API_KEY_REFUSAL_REASON.invalidMetadata, key.start),
      );
    }
    const metadata = parseDesktopRegistryMetadata(key.metadata);
    if (!metadata.success) {
      return Result.err(
        rejectKey(API_KEY_REFUSAL_REASON.invalidMetadata, key.start),
      );
    }
    const proof = await VerifiedDesktopDeviceProof.verify({
      request,
      expectedUrl: desktopProofRequestUrl(
        request,
        env.PUBLIC_URL ?? env.BETTER_AUTH_URL,
      ),
      expectedThumbprint: metadata.output.deviceJkt,
      binding: {
        type: "account",
        keyId: key.id,
        credential: authorization.slice(7),
      },
    });
    if (proof.isErr()) {
      return Result.err(proof.error);
    }
    const consumed = await ConsumedDesktopDeviceProof.claim({
      proof: proof.value,
      ...ownerDbOption,
    });
    if (consumed.isErr()) {
      return Result.err(consumed.error);
    }
    const identity = brandActorSessionIdentity({
      organizationId: metadata.output.organizationId,
      userId: key.referenceId,
    });
    const currentKey = authorization.slice(7);
    const deadline = await probeDesktopCredential({
      keyId: key.id,
      ...ownerDbOption,
      ...identity,
      currentKey,
    });
    if (deadline.isErr()) {
      if (deadline.error.status !== 401) {
        return Result.err(deadline.error);
      }
      const revoked = await Result.tryPromise({
        try: async () =>
          await revokeDesktopRegistryCredential({
            keyId: key.id,
            ...ownerDbOption,
            ...identity,
            expectedKeyHash: await defaultKeyHasher(currentKey),
            recordAuditEvent: createAuditRecorder({
              ...identity,
              workspaceId: null,
              request,
              server: null,
            }),
          }),
        catch: () =>
          new HandlerError({
            status: 503,
            code: "internal_error",
            message: "Desktop connection cleanup failed",
          }),
      });
      if (revoked.isErr()) {
        return Result.err(revoked.error);
      }
      return Result.err(rejectKey(API_KEY_REFUSAL_REASON.expired, key.start));
    }
    const member = await Result.tryPromise({
      // The stella desktop app's own credential, never an AI assistant.
      try: async () =>
        await resolveMember({ ...identity, aiClient: "not_ai_client" }),
      catch: () => unavailable(),
    });
    if (member.isErr()) {
      return Result.err(member.error);
    }
    if (member.value === null) {
      return Result.err(
        rejectKey(API_KEY_REFUSAL_REASON.inactiveMember, key.start),
      );
    }
    const memberRole = authorizeDesktopMember(member.value, permission);
    if (memberRole.isErr()) {
      return Result.err(
        rejectKey(
          memberRole.error.status === 401
            ? API_KEY_REFUSAL_REASON.inactiveMember
            : API_KEY_REFUSAL_REASON.rolePermissions,
          key.start,
          memberRole.error,
        ),
      );
    }
    return Result.ok({
      ...identity,
      keyId: key.id,
      memberRole: memberRole.value,
      featureAccessSnapshot: featureAccessSnapshotFromAuthorization({
        ...identity,
        authorization: member.value,
      }),
      consumedProof: consumed.value,
      scopedDb: createMembershipScopedDb(membershipDb, {
        ...identity,
        serverValidatedWorkspaceIds: [],
        deadline: TRANSACTION_DEADLINE.request,
      }),
    });
  };

  // The credential's own bookkeeping (key use, the proof receipt that stops
  // a replay, an expired connection's cleanup) is not the route's effect.
  return {
    authorizeDesktopAccount: async (request: Request) =>
      await runOutsideRouteEffect(
        async () =>
          await authorizeDesktopCredential(request, DESKTOP_ACCOUNT_PERMISSION),
      ),
    authorizeDesktopRegistry: async (request: Request) =>
      await runOutsideRouteEffect(
        async () =>
          await authorizeDesktopCredential(
            request,
            DESKTOP_REGISTRY_PERMISSION,
          ),
      ),
  };
};

const productionAuthorizers = () =>
  createDesktopCredentialAuthorizers({
    membershipDb: rlsDb,
    verifyApiKey: () => getAuth().api.verifyApiKey,
    resolveMember: resolveCredentialMemberAuthorization,
  });

export const authorizeDesktopAccount = async (request: Request) =>
  await productionAuthorizers().authorizeDesktopAccount(request);

export const authorizeDesktopRegistry = async (request: Request) =>
  await productionAuthorizers().authorizeDesktopRegistry(request);

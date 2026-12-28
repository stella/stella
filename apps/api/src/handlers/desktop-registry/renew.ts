import { Result } from "better-result";
import * as v from "valibot";

import { API_STORABLE_INSTANT_CHECK } from "@stll/api-contract/api-date";
import type { DesktopAccountIdentity } from "@stll/api-contract/desktop-rpc";

import type { SafeHandlerGenerator } from "@/api/lib/api-handlers";
import {
  ACCOUNT_ACCESS,
  createSafeBoundedPublicHandler,
  safePublicHandlerResponseSchemasWithStatusText,
} from "@/api/lib/api-handlers";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { authorizeDesktopAccount } from "@/api/lib/business-registries/desktop/auth";
import {
  probeDesktopCredential,
  renewDesktopCredential,
} from "@/api/lib/business-registries/desktop/renewal";
import { DESKTOP_REGISTRY_UNKNOWN_TOKEN_RESPONSE } from "@/api/lib/business-registries/desktop/request-contract";
import { userIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

type DesktopRenewalResponse = {
  expiresAt: string;
  identity: DesktopAccountIdentity;
};

const renewDesktopAccount = createSafeBoundedPublicHandler(
  {
    effect: "write",
    contract: "patch",
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "internal", reason: "auth_plumbing" },
    cache: { kind: "none" },
    body: v.union([
      v.strictObject({
        type: v.literal("rotate"),
        successorKey: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
      }),
      v.strictObject({ type: v.literal("probe") }),
    ]),
    response: safePublicHandlerResponseSchemasWithStatusText(
      v.object({
        expiresAt: v.pipe(
          v.string(),
          v.isoTimestamp(),
          API_STORABLE_INSTANT_CHECK,
          v.maxLength(64),
        ),
        identity: v.object({
          userId: userIdSchema,
          organizationId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
        }),
      }),
    ),
    aggregateMutation: {
      type: "aggregate",
      aggregates: ["desktopMembership", "desktopCredential"],
    },
  },
  async function* ({
    request,
    body,
  }): SafeHandlerGenerator<DesktopRenewalResponse> {
    const context = yield* Result.await(authorizeDesktopAccount(request));
    const authorization = request.headers.get("authorization");
    if (!authorization?.startsWith("Bearer ")) {
      return Result.err(
        new HandlerError({
          status: DESKTOP_REGISTRY_UNKNOWN_TOKEN_RESPONSE.status,
          message: DESKTOP_REGISTRY_UNKNOWN_TOKEN_RESPONSE.body.message,
        }),
      );
    }
    if (body.type === "probe") {
      const recovered = yield* Result.await(
        probeDesktopCredential({
          keyId: context.keyId,
          userId: context.userId,
          organizationId: context.organizationId,
          currentKey: authorization.slice(7),
        }),
      );
      return Result.ok({
        ...recovered,
        identity: {
          userId: context.userId,
          organizationId: context.organizationId,
        },
      });
    }
    const recordAuditEvent = createAuditRecorder({
      userId: context.userId,
      organizationId: context.organizationId,
      workspaceId: null,
      request,
      server: null,
    });
    const rotated = yield* Result.await(
      renewDesktopCredential({
        keyId: context.keyId,
        userId: context.userId,
        organizationId: context.organizationId,
        currentKey: authorization.slice(7),
        successorKey: body.successorKey,
        consumedProof: context.consumedProof,
        recordAuditEvent,
      }),
    );
    return Result.ok({
      ...rotated,
      identity: {
        userId: context.userId,
        organizationId: context.organizationId,
      },
    });
  },
);

// The renewal owner locks desktopMembership then desktopCredential through
// the aggregate lock owner inside its own transaction.

export default renewDesktopAccount;

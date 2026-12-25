import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import type { Microsoft365Capability } from "@stll/api-contract/microsoft365";
import { SHAREPOINT_REFUSAL_CODE } from "@stll/api-contract/sharepoint";
import { classifyFailure, readFailureBrand } from "@stll/errors";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { sharepointConnections } from "@/api/db/schema";
import { assertSharepointConnectionEnabled } from "@/api/handlers/sharepoint/enablement";
import {
  type GraphAccess,
  GraphAccessRefused,
} from "@/api/handlers/sharepoint/graph-client";
import type { AuditRecorder } from "@/api/lib/audit-log";
import {
  acquireSharepointAccessToken,
  expiresSoon,
} from "@/api/lib/auth/microsoft365/graph-token";
import type { UsableSharepointToken } from "@/api/lib/auth/microsoft365/graph-token";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";

type SharepointFileCapability = Extract<
  Microsoft365Capability,
  "files.read" | "files.readwrite"
>;

/** What a call fails with beside its lost access. */
type OwnFailure<E> = Exclude<E, GraphAccessRefused>;

type WithSharepointGraphOptions<T, E> = {
  /** What the call does in Graph; the token must carry it. */
  capability: SharepointFileCapability;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  safeDb: SafeDb;
  recordAuditEvent: AuditRecorder;
  signal?: AbortSignal | undefined;
  call: (
    graphAccess: GraphAccess,
  ) => Promise<Result<T, GraphAccessRefused | OwnFailure<E>>>;
};

/** The person has no SharePoint connection in the active organization. */
export const sharepointNotConnectedError = (): HandlerError<404> =>
  new HandlerError({
    status: 404,
    code: SHAREPOINT_REFUSAL_CODE.notConnected,
    message: "No SharePoint connection for this user",
    hint: "Connect a Microsoft account in stella's SharePoint settings first.",
  });

type TokenRefusal = GraphAccessRefused["refusal"];

type Acquire = (
  refused?: UsableSharepointToken,
) => Promise<Result<UsableSharepointToken, TokenRefusal | SafeDbError>>;

/**
 * The database failed while a call was under way; Graph was not asked. A cause
 * that names its own failure keeps that reason.
 */
const connectionUnreadableError = (cause: SafeDbError): HandlerError<500> =>
  classifyFailure(
    new HandlerError({
      status: 500,
      code: "internal_error",
      message: "The SharePoint connection could not be read",
      cause,
    }),
    readFailureBrand(cause)?.reason ?? "organization_state_unreadable",
  );

/**
 * Gives each request of one call its token. The token in hand serves until it
 * is about to expire or Graph refuses it, and what allows the call is checked
 * again only then; the requests that need the next one at the same time share
 * one renewal.
 */
const tokenPerRequest = (
  first: UsableSharepointToken,
  acquire: Acquire,
): GraphAccess["acquireToken"] => {
  let held = first;
  let renewal: ReturnType<Acquire> | undefined;
  const renew = async (refused: UsableSharepointToken | undefined) => {
    const renewed = await acquire(refused);
    if (Result.isOk(renewed)) {
      held = renewed.value;
    }
    renewal = undefined;
    return renewed;
  };
  return async (refused) => {
    if (
      refused !== held &&
      (held.expiresAt === null || !expiresSoon(held.expiresAt))
    ) {
      return Result.ok(held);
    }
    renewal ??= renew(refused);
    return (await renewal).mapError(
      (error) =>
        new GraphAccessRefused(
          HandlerError.is(error) ? error : connectionUnreadableError(error),
        ),
    );
  };
};

type MemberGrant = Omit<WithSharepointGraphOptions<never, never>, "call">;

/**
 * A token that carries `capability` from the member's own connection in the
 * active organization, behind both enablement gates. `refused` is a token of
 * this connection that Graph refused.
 */
const acquireMemberToken = async (
  {
    capability,
    organizationId,
    userId,
    safeDb,
    recordAuditEvent,
    signal,
  }: MemberGrant,
  refused?: UsableSharepointToken,
): ReturnType<Acquire> =>
  await Result.gen(async function* () {
    yield* Result.await(
      assertSharepointConnectionEnabled({ organizationId, safeDb }),
    );

    const rows = yield* Result.await(
      safeDb((tx) =>
        tx
          .select({
            id: sharepointConnections.id,
            organizationId: sharepointConnections.organizationId,
            userId: sharepointConnections.userId,
            accessTokenEncrypted: sharepointConnections.accessTokenEncrypted,
            accessTokenIv: sharepointConnections.accessTokenIv,
            refreshTokenEncrypted: sharepointConnections.refreshTokenEncrypted,
            refreshTokenIv: sharepointConnections.refreshTokenIv,
            expiresAt: sharepointConnections.expiresAt,
            status: sharepointConnections.status,
            scope: sharepointConnections.scope,
          })
          .from(sharepointConnections)
          .where(
            and(
              eq(sharepointConnections.organizationId, organizationId),
              eq(sharepointConnections.userId, userId),
            ),
          )
          .limit(1),
      ),
    );

    const row = rows.at(0);
    if (!row) {
      return Result.err(sharepointNotConnectedError());
    }
    // `user_id` is stored as plain text; brand it at this boundary so the
    // token crypto's user-scoping guard receives a typed owner id.
    const connection = { ...row, userId: brandPersistedUserId(row.userId) };

    return await acquireSharepointAccessToken({
      connection,
      safeDb,
      capability,
      permit: grantThirdPartyOutboundPermit(),
      recordAuditEvent,
      refused,
      signal,
    });
  });

/**
 * Runs one delegated Graph file call as the signed-in person: checks both
 * enablement gates, loads that person's own connection in the active
 * organization, acquires a token that carries `capability`, and runs `call`.
 * Every request of the call asks for its token, so work that outlasts one
 * goes on with the next, for which the gates and the connection are checked
 * again. When they refuse it, the call ends with `GraphAccessRefused`; here
 * alone that becomes the refusal a handler answers with. The token's owner
 * marks the connection for reconnect, and only when Microsoft refuses to renew
 * it.
 */
export const withSharepointGraph = async <T, E = never>({
  call,
  ...grant
}: WithSharepointGraphOptions<T, E>): Promise<
  Result<T, OwnFailure<E> | TokenRefusal | SafeDbError>
> =>
  await Result.gen(async function* () {
    const acquire: Acquire = async (refused) =>
      await acquireMemberToken(grant, refused);
    const first = yield* Result.await(acquire());
    const answer = await call({
      permit: grantThirdPartyOutboundPermit(),
      acquireToken: tokenPerRequest(first, acquire),
    });
    return answer.mapError((error) =>
      GraphAccessRefused.is(error) ? error.refusal : error,
    );
  });

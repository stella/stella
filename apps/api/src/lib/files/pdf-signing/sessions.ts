import { and, eq, gt, isNull, sql } from "drizzle-orm";

import { DESKTOP_HANDOFF_LIFETIME_SECONDS } from "@stll/api-contract/desktop-handoff";
/**
 * Lifecycle of a PDF signing exchange: minting the handoff, redeeming it
 * exactly once, and authorizing every later call from the session token.
 *
 * Both tokens are opaque and stored only as SHA-256 hex, so a lookup by hash
 * is the constant-time comparison. The handoff is single-use: redemption
 * locks its row and consumes it in one transaction, so two desktops racing
 * the same deep link cannot both win.
 */
import type { DesktopHandoffFailureReason } from "@stll/api-contract/desktop-handoff";
import { Temporal } from "@stll/time";

import { member } from "@/api/db/auth-schema";
import { allOf } from "@/api/db/predicates";
import type { SafeDb } from "@/api/db/safe-db-types";
import {
  entities,
  entityVersions,
  pdfSigningSessions,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import type {
  PdfSigningKeyType,
  PdfSigningSessionCloseReason,
  PdfSigningStamp,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { env } from "@/api/env";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createBackgroundAuditRecorder,
} from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import { lockForWrite } from "@/api/lib/db/lock-for-write";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transition } from "@/api/lib/db/transitions";
import {
  createOpaqueToken,
  hashOpaqueToken,
  isOpaqueTokenShape,
} from "@/api/lib/entities/opaque-tokens";
import { canWriteWorkspaceEntities } from "@/api/lib/entities/workspace-entity-write-access";
import {
  pdfSigningSessionHasExpired,
  replaceablePdfSigningSessionPredicates,
} from "@/api/lib/files/pdf-signing/session-predicates";
import { createRootSafeDb } from "@/api/lib/root-scoped-db";
import type { TokenScopedDatabase } from "@/api/lib/root-scoped-db";
import {
  brandPersistedOrganizationId,
  brandPersistedUserId,
  brandPersistedWorkspaceId,
} from "@/api/lib/safe-id-boundaries";
import type { CredentialPrincipal } from "@/api/lib/synthetic-principal/credential-policy";
import { requireSessionCredentialIssuer } from "@/api/lib/synthetic-principal/credential-policy";
import { isRecord } from "@/api/lib/type-guards";
import { memberReachesMatterSql } from "@/api/lib/workspaces/authorized-workspace-ids";

/** The browser hands the deep link straight to the OS; two minutes is the
 *  whole window in which the desktop app has to come up and redeem it. */
const pdfSigningHandoffTtlMs = () =>
  (env.E2E_PDF_SIGNING_HANDOFF_SECONDS ?? DESKTOP_HANDOFF_LIFETIME_SECONDS) *
  1000;

/** The desktop dialog is modal: pick an identity, sign, done. */
const PDF_SIGNING_SESSION_TTL_MS = 10 * 60 * 1000;

const expiryFromNow = (ttlMs: number) =>
  new Date(Temporal.Now.instant().epochMilliseconds + ttlMs);

export const computePdfSigningHandoffExpiresAt = () =>
  expiryFromNow(pdfSigningHandoffTtlMs());

const computePdfSigningSessionExpiresAt = () =>
  expiryFromNow(PDF_SIGNING_SESSION_TTL_MS);

export const createPdfSigningToken = (principal: CredentialPrincipal) => {
  requireSessionCredentialIssuer("pdfSigning", principal);
  return createOpaqueToken();
};

export const hashPdfSigningToken = hashOpaqueToken;

const isPdfSigningTokenShape = isOpaqueTokenShape;

/**
 * The owner-level handle these two functions run on. Redemption and
 * authorization both act before any workspace scope exists (the caller is a
 * desktop app holding only a token), so they cannot use `scopedDb`; the
 * `WHERE` clauses carry the whole access decision. Injectable so an
 * integration test can drive the real statements against a test database.
 */

type OpenedPdfSigningSession =
  | { status: "created" }
  | { status: "in-progress" }
  | { status: "version-changed" };

/**
 * Open a new exchange for one person's file field.
 *
 * Only one may be open at a time (`pdf_signing_sessions_open_uidx`), and an
 * exchange past its TTL is dead but still stored as open: nothing sweeps it.
 * So the dead ones are closed first, in the same transaction (the UPDATE
 * locks them), and with them the person's own one that stella desktop has not
 * redeemed: its deep link stops working, and the newest request wins. A
 * redemption holds the same row lock, so an exchange it took first stays, and
 * the insert yields to it instead of failing on the index. Two racing
 * requests never leave more than one open exchange.
 */
export const openPdfSigningSession = async ({
  now,
  recordAuditEvent,
  tx,
  values,
}: {
  now: Date;
  recordAuditEvent: AuditRecorder;
  tx: Transaction;
  values: typeof pdfSigningSessions.$inferInsert;
}): Promise<OpenedPdfSigningSession> => {
  requireSessionCredentialIssuer("pdfSigning", { userId: values.createdBy });
  // The matter before the document, as a deletion takes them: the exchange
  // refers to both.
  await lockForWrite(tx, {
    organizationIds: [],
    workspaceIds: [values.workspaceId],
  });
  // The exchange is opened on the version the stamp and certification were
  // checked against, and only while it is still current. The share lock
  // holds a concurrent version write off until this transaction ends.
  const current = await tx
    .select({ currentVersionId: entities.currentVersionId })
    .from(entities)
    .where(
      and(
        eq(entities.id, values.entityId),
        eq(entities.workspaceId, values.workspaceId),
      ),
    )
    .limit(1)
    .for("share");
  if (current.at(0)?.currentVersionId !== values.baseVersionId) {
    return { status: "version-changed" };
  }

  const expired: PdfSigningSessionCloseReason = "expired";
  const replaced: PdfSigningSessionCloseReason = "user_cancelled";
  const closed = await tx
    .update(pdfSigningSessions)
    .set({
      closeReason: sql`case when ${pdfSigningSessionHasExpired(now)} then ${expired} else ${replaced} end`,
      closedAt: now,
      status: "cancelled",
    })
    .where(
      allOf([
        eq(pdfSigningSessions.createdBy, values.createdBy),
        eq(pdfSigningSessions.entityId, values.entityId),
        eq(pdfSigningSessions.propertyId, values.propertyId),
        ...replaceablePdfSigningSessionPredicates(now),
      ]),
    )
    .returning({
      closeReason: pdfSigningSessions.closeReason,
      id: pdfSigningSessions.id,
    });
  await recordAuditEvent(
    tx,
    closed.map(({ closeReason, id }) => ({
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.PDF_SIGNING_SESSION,
      resourceId: id,
      changes: { status: { old: "open", new: "cancelled" } },
      metadata: { closeReason },
    })),
  );

  const inserted = await tx
    .insert(pdfSigningSessions)
    .values(values)
    .onConflictDoNothing()
    .returning({ id: pdfSigningSessions.id });

  return inserted.at(0) ? { status: "created" } : { status: "in-progress" };
};

type RedeemedPdfSigningSession = {
  documentName: string;
  /** 1-based page of the visible stamp, `null` for an invisible signature. */
  stampPageNumber: number | null;
  expiresAt: Date;
  sessionId: SafeId<"pdfSigningSession">;
  sessionToken: string;
  versionNumber: number;
  workspaceName: string;
};

/**
 * The creator's live access, read with `FOR SHARE` so a revocation of the
 * `member` or `workspace_members` row waits for the redemption holding the
 * lock to commit, and a revocation that committed first is seen.
 */
export const lockedCreatorAccess = (
  tx: Pick<Transaction, "select">,
  {
    createdBy,
    organizationId,
    workspaceId,
  }: {
    createdBy: string;
    organizationId: SafeId<"organization">;
    workspaceId: SafeId<"workspace">;
  },
) => ({
  membership: tx
    .select({ id: workspaceMembers.id })
    .from(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.userId, createdBy),
        eq(workspaceMembers.workspaceId, workspaceId),
      ),
    )
    .limit(1)
    .for("share"),
  role: tx
    .select({ role: member.role })
    .from(member)
    .where(
      and(
        eq(member.userId, createdBy),
        eq(member.organizationId, organizationId),
      ),
    )
    .limit(1)
    .for("share"),
});

/** A lookup's one row: the tenant a token's session lives in. */
const tokenScopeRow = (row: unknown) =>
  isRecord(row) &&
  typeof row["organization_id"] === "string" &&
  typeof row["user_id"] === "string" &&
  typeof row["workspace_id"] === "string"
    ? {
        organizationId: brandPersistedOrganizationId(row["organization_id"]),
        userId: brandPersistedUserId(row["user_id"]),
        workspaceId: brandPersistedWorkspaceId(row["workspace_id"]),
      }
    : null;

/**
 * The tenant a token belongs to, from a SECURITY DEFINER lookup that answers
 * only for the exact token hash (see the sessions migration). Everything the
 * call then reads or writes runs scoped to that tenant, under row policies.
 */
const tokenScope = async (
  db: TokenScopedDatabase,
  lookup: ReturnType<typeof sql>,
) => {
  const result = await db.tenantless(async (tx) => await tx.execute(lookup));
  const scope = tokenScopeRow(executedRows(result).at(0));
  return scope === null
    ? null
    : db.scoped({
        organizationId: scope.organizationId,
        userId: scope.userId,
        workspaceIds: [scope.workspaceId],
      });
};

/**
 * Redeem a handoff: check the creator's access, consume the handoff, mint
 * the session token and read the descriptor, all in one transaction.
 *
 * The session row is locked first, then the creator's access rows (see
 * {@link lockedCreatorAccess}), so a redemption and a revocation are
 * ordered: either the revocation lands first and the handoff is refused, or
 * the redemption commits first and the revocation closes the session at its
 * next use. `afterConsume` runs just before commit; a throw there undoes
 * the whole redemption (tests use it to prove that).
 */
type RedeemPdfSigningHandoffOptions = {
  identity: { userId: SafeId<"user">; organizationId: SafeId<"organization"> };
  afterConsume?: () => Promise<void>;
};

export const redeemPdfSigningHandoff = async (
  handoffToken: string,
  db: TokenScopedDatabase,
  { identity, afterConsume }: RedeemPdfSigningHandoffOptions,
): Promise<RedeemedPdfSigningSession | null> => {
  if (!isPdfSigningTokenShape(handoffToken)) {
    return null;
  }

  const scoped = await tokenScope(
    db,
    sql`SELECT * FROM pdf_signing_handoff_scope(${hashPdfSigningToken(handoffToken)})`,
  );
  if (scoped === null) {
    return null;
  }

  const now = new Date();
  const sessionToken = createPdfSigningToken(identity);
  const expiresAt = computePdfSigningSessionExpiresAt();

  return await scoped(async (tx) => {
    const sessions = await tx
      .select({
        baseVersionId: pdfSigningSessions.baseVersionId,
        createdBy: pdfSigningSessions.createdBy,
        entityId: pdfSigningSessions.entityId,
        handoffConsumedAt: pdfSigningSessions.handoffConsumedAt,
        handoffExpiresAt: pdfSigningSessions.handoffExpiresAt,
        id: pdfSigningSessions.id,
        organizationId: workspaces.organizationId,
        stamp: pdfSigningSessions.stamp,
        status: pdfSigningSessions.status,
        workspaceId: pdfSigningSessions.workspaceId,
      })
      .from(pdfSigningSessions)
      .innerJoin(workspaces, eq(pdfSigningSessions.workspaceId, workspaces.id))
      .where(
        eq(
          pdfSigningSessions.handoffTokenHash,
          hashPdfSigningToken(handoffToken),
        ),
      )
      .limit(1)
      .for("update", { of: pdfSigningSessions });
    const session = sessions.at(0);
    if (
      !session ||
      session.createdBy !== identity.userId ||
      session.organizationId !== identity.organizationId ||
      session.status !== "open" ||
      session.handoffConsumedAt !== null ||
      session.handoffExpiresAt <= now
    ) {
      return null;
    }

    // The locks come first, so the access rule below reads rows that a
    // concurrent revocation can no longer change before this commits.
    const access = lockedCreatorAccess(tx, session);
    const [roles] = await Promise.all([access.role, access.membership]);
    const matters = await tx
      .select({
        reachesMatter: memberReachesMatterSql(
          {
            organizationId: workspaces.organizationId,
            userId: session.createdBy,
          },
          workspaces.id,
        ),
      })
      .from(workspaces)
      .where(eq(workspaces.id, session.workspaceId))
      .limit(1);
    if (
      !canWriteWorkspaceEntities({
        organizationRole: roles.at(0)?.role ?? null,
        reachesMatter: matters.at(0)?.reachesMatter ?? false,
      })
    ) {
      return null;
    }

    const descriptors = await tx
      .select({
        documentName: entities.name,
        versionNumber: entityVersions.versionNumber,
        workspaceName: workspaces.name,
      })
      .from(entities)
      .innerJoin(workspaces, eq(workspaces.id, entities.workspaceId))
      .innerJoin(entityVersions, eq(entityVersions.id, session.baseVersionId))
      .where(
        and(
          eq(entities.id, session.entityId),
          eq(entities.workspaceId, session.workspaceId),
        ),
      )
      .limit(1);
    const descriptor = descriptors.at(0);
    if (!descriptor) {
      // Nothing to show the desktop: read before anything is written, so
      // the handoff stays unspent.
      return null;
    }

    await tx
      .update(pdfSigningSessions)
      .set({
        handoffConsumedAt: now,
        sessionTokenHash: hashPdfSigningToken(sessionToken),
        tokenExpiresAt: expiresAt,
      })
      .where(eq(pdfSigningSessions.id, session.id));

    await afterConsume?.();

    return {
      documentName: descriptor.documentName,
      expiresAt,
      sessionId: session.id,
      sessionToken,
      stampPageNumber:
        session.stamp === null ? null : session.stamp.pageIndex + 1,
      versionNumber: descriptor.versionNumber,
      workspaceName: descriptor.workspaceName,
    };
  });
};

export type AuthorizedPdfSigningSession = {
  baseVersionId: SafeId<"entityVersion">;
  digestHex: string | null;
  entityId: SafeId<"entity">;
  keyType: PdfSigningKeyType | null;
  location: string | null;
  organizationId: SafeId<"organization">;
  placeholderSize: number | null;
  propertyId: SafeId<"property">;
  reason: string | null;
  safeDb: SafeDb;
  sessionId: SafeId<"pdfSigningSession">;
  signature: Uint8Array | null;
  signedAttributes: Uint8Array | null;
  signerCertificateChain: string[] | null;
  signerCertificateDer: Uint8Array | null;
  signingTime: Date | null;
  stamp: PdfSigningStamp | null;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
};

export type PdfSigningSessionAuthorization =
  | { status: "authorized"; value: AuthorizedPdfSigningSession }
  | {
      status: "finalized";
      versionId: SafeId<"entityVersion">;
      versionNumber: number;
    }
  | { status: "missing" }
  | { status: "token-expired" }
  | { status: "permission-revoked" };

/**
 * Authorize one token-bearing call.
 *
 * A malformed token, an unknown session, a closed session and a token
 * mismatch all answer `missing`: the caller turns every one of them into the
 * same 404, so probing cannot tell an existing session from an invented one.
 * The creator's `entity:update` permission is re-read from the live rows on
 * every call, not trusted from mint time.
 */
export const authorizePdfSigningSession = async (
  {
    sessionId,
    sessionToken,
  }: {
    sessionId: SafeId<"pdfSigningSession">;
    sessionToken: string;
  },
  db: TokenScopedDatabase,
): Promise<PdfSigningSessionAuthorization> => {
  if (!isPdfSigningTokenShape(sessionToken)) {
    return { status: "missing" };
  }

  const scoped = await tokenScope(
    db,
    sql`SELECT * FROM pdf_signing_session_scope(${sessionId}, ${hashPdfSigningToken(sessionToken)})`,
  );
  if (scoped === null) {
    return { status: "missing" };
  }

  const rows = await scoped(
    async (tx) =>
      await tx
        .select({
          baseVersionId: pdfSigningSessions.baseVersionId,
          createdBy: pdfSigningSessions.createdBy,
          digestHex: pdfSigningSessions.digestHex,
          entityId: pdfSigningSessions.entityId,
          finalizedVersionId: pdfSigningSessions.finalizedVersionId,
          finalizedVersionNumber: entityVersions.versionNumber,
          keyType: pdfSigningSessions.keyType,
          location: pdfSigningSessions.location,
          organizationId: workspaces.organizationId,
          organizationRole: member.role,
          placeholderSize: pdfSigningSessions.placeholderSize,
          propertyId: pdfSigningSessions.propertyId,
          reason: pdfSigningSessions.reason,
          sessionStatus: pdfSigningSessions.status,
          sessionTokenHash: pdfSigningSessions.sessionTokenHash,
          signature: pdfSigningSessions.signature,
          signedAttributes: pdfSigningSessions.signedAttributes,
          signerCertificateChain: pdfSigningSessions.signerCertificateChain,
          signerCertificateDer: pdfSigningSessions.signerCertificateDer,
          signingTime: pdfSigningSessions.signingTime,
          stamp: pdfSigningSessions.stamp,
          tokenExpiresAt: pdfSigningSessions.tokenExpiresAt,
          reachesMatter: memberReachesMatterSql(
            {
              organizationId: workspaces.organizationId,
              userId: pdfSigningSessions.createdBy,
            },
            pdfSigningSessions.workspaceId,
          ),
          workspaceId: pdfSigningSessions.workspaceId,
        })
        .from(pdfSigningSessions)
        .innerJoin(
          workspaces,
          eq(pdfSigningSessions.workspaceId, workspaces.id),
        )
        .leftJoin(
          member,
          and(
            eq(member.userId, pdfSigningSessions.createdBy),
            eq(member.organizationId, workspaces.organizationId),
          ),
        )
        .leftJoin(
          entityVersions,
          eq(entityVersions.id, pdfSigningSessions.finalizedVersionId),
        )
        .where(eq(pdfSigningSessions.id, sessionId))
        .limit(1),
  );

  const session = rows.at(0);
  if (
    !session ||
    session.sessionTokenHash === null ||
    session.sessionTokenHash !== hashPdfSigningToken(sessionToken)
  ) {
    return { status: "missing" };
  }

  // The holder of the token may learn how its own exchange ended: a desktop
  // whose finalize response was lost retries and gets the version it made.
  if (
    session.sessionStatus === "finalized" &&
    session.finalizedVersionId !== null &&
    session.finalizedVersionNumber !== null
  ) {
    return {
      status: "finalized",
      versionId: session.finalizedVersionId,
      versionNumber: session.finalizedVersionNumber,
    };
  }
  if (session.sessionStatus !== "open") {
    return { status: "missing" };
  }

  if (session.tokenExpiresAt < new Date()) {
    return { status: "token-expired" };
  }

  if (
    !canWriteWorkspaceEntities({
      organizationRole: session.organizationRole,
      reachesMatter: session.reachesMatter,
    })
  ) {
    return { status: "permission-revoked" };
  }

  const userId = brandPersistedUserId(session.createdBy);

  return {
    status: "authorized",
    value: {
      baseVersionId: session.baseVersionId,
      digestHex: session.digestHex,
      entityId: session.entityId,
      keyType: session.keyType,
      location: session.location,
      organizationId: session.organizationId,
      placeholderSize: session.placeholderSize,
      propertyId: session.propertyId,
      reason: session.reason,
      safeDb: createRootSafeDb({
        organizationId: session.organizationId,
        userId,
        workspaceIds: [session.workspaceId],
      }),
      sessionId,
      signature: session.signature,
      signedAttributes: session.signedAttributes,
      signerCertificateChain: session.signerCertificateChain,
      signerCertificateDer: session.signerCertificateDer,
      signingTime: session.signingTime,
      stamp: session.stamp,
      userId,
      workspaceId: session.workspaceId,
    },
  };
};

export type PdfSigningSessionView = {
  closeReason: PdfSigningSessionCloseReason | null;
  expiresAt: string;
  finalizedVersionId: SafeId<"entityVersion"> | null;
  finalizedVersionNumber: number | null;
  status: "open" | "finalized" | "cancelled" | "expired";
};

type ResolvePdfSigningSessionStatusOptions = {
  closeReason: PdfSigningSessionCloseReason | null;
  finalizedVersionId: SafeId<"entityVersion"> | null;
  finalizedVersionNumber: number | null;
  now: Date;
  status: "open" | "finalized" | "cancelled";
  tokenExpiresAt: Date;
};

/**
 * The status the browser sees. `expired` is derived, never stored: an open
 * row past its TTL is dead, and no sweep rewrites it.
 */
export const resolvePdfSigningSessionStatus = ({
  closeReason,
  finalizedVersionId,
  finalizedVersionNumber,
  now,
  status,
  tokenExpiresAt,
}: ResolvePdfSigningSessionStatusOptions): PdfSigningSessionView => ({
  closeReason,
  expiresAt: tokenExpiresAt.toISOString(),
  finalizedVersionId,
  finalizedVersionNumber,
  status: status === "open" && tokenExpiresAt <= now ? "expired" : status,
});

type RecordPdfSigningHandoffFailureOptions = {
  handoffToken: string;
  reason: DesktopHandoffFailureReason;
  db: TokenScopedDatabase;
  now: Date;
};

/** Resolve scope from the opaque token; failure writes cannot mint desktop credentials. */
export const recordPdfSigningHandoffFailure = async ({
  handoffToken,
  reason,
  db,
  now,
}: RecordPdfSigningHandoffFailureOptions): Promise<boolean> => {
  if (!isPdfSigningTokenShape(handoffToken)) {
    return false;
  }
  const tokenHash = hashPdfSigningToken(handoffToken);
  const scoped = await tokenScope(
    db,
    sql`SELECT * FROM pdf_signing_handoff_scope(${tokenHash})`,
  );
  if (scoped === null) {
    return false;
  }
  return scoped(async (tx) => {
    const sessions = await tx
      .select({
        id: pdfSigningSessions.id,
        workspaceId: pdfSigningSessions.workspaceId,
        createdBy: pdfSigningSessions.createdBy,
        organizationId: workspaces.organizationId,
      })
      .from(pdfSigningSessions)
      .innerJoin(workspaces, eq(workspaces.id, pdfSigningSessions.workspaceId))
      .where(
        and(
          eq(pdfSigningSessions.handoffTokenHash, tokenHash),
          eq(pdfSigningSessions.status, "open"),
          isNull(pdfSigningSessions.handoffConsumedAt),
          gt(
            pdfSigningSessions.handoffExpiresAt,
            sql`${now.toISOString()}::timestamptz`,
          ),
        ),
      )
      .limit(1)
      .for("update", { of: pdfSigningSessions });
    const session = sessions.at(0);
    if (!session) {
      return false;
    }
    const recordAuditEvent = createBackgroundAuditRecorder({
      organizationId: session.organizationId,
      workspaceId: session.workspaceId,
      userId: brandPersistedUserId(session.createdBy),
      execution: {
        performer: {
          type: "service",
          id: "desktop-handoff",
          name: "Desktop handoff",
        },
        trigger: { type: "system", source: "desktop-handoff" },
      },
    });
    const result = await transition({
      tx,
      spec: TRANSITIONS.pdfSigningSessions,
      id: session.id,
      options: {
        from: ["open"],
        to: "cancelled",
        set: { closeReason: reason, closedAt: now },
      },
      recordTransitionAuditEvent: async (auditTx) =>
        await recordAuditEvent(auditTx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.PDF_SIGNING_SESSION,
          resourceId: session.id,
          changes: { status: { old: "open", new: "cancelled" } },
          metadata: { closeReason: reason },
        }),
    });
    return result.type === "transitioned";
  });
};

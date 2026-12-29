import { panic, Result } from "better-result";
import { and, desc, eq, inArray, or } from "drizzle-orm";
import * as v from "valibot";

import { ORGANIZATION_MANAGEMENT_ROLES } from "@stll/permissions";

import { member } from "@/api/db/auth-schema";
import type { Transaction } from "@/api/db/root";
import type { SafeDb } from "@/api/db/safe-db-types";
import {
  desktopEditSessions as drafts,
  entityVersions,
  workspaces,
} from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { paginationCursorSchema } from "@/api/lib/custom-schema";
import {
  createTimestampIdCursorCodec,
  type TimestampIdCursor,
} from "@/api/lib/db-pagination";
import { holdMemberAccessOnTx } from "@/api/lib/db/member-access-hold";
import {
  recoveryDraftExpiresAt,
  retainedRecoveryDraft,
} from "@/api/lib/entities/retained-drafts";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { createCursorPage } from "@/api/lib/pagination";
import {
  type AuthorizedMemberRole,
  hasManagementPermission,
} from "@/api/lib/permission-authorization";
import { brandPersistedDesktopEditSessionId } from "@/api/lib/safe-id-boundaries";

/** Whether the role recovers the drafts of others, not only its own. */
export const canRecoverDrafts = (role: AuthorizedMemberRole) =>
  hasManagementPermission(role, {
    workspace: ["read"],
    organizationSettings: ["update"],
  });

const DRAFTS_PAGE_SIZE = 50;

const draftCursors = createTimestampIdCursorCodec({
  column: drafts.closedAt,
  brandId: brandPersistedDesktopEditSessionId,
});

type DraftCursor = TimestampIdCursor<SafeId<"desktopEditSession">>;

/** Who asks, with what the request itself may do, and about which drafts. */
export type DraftScope = {
  workspaceId: SafeId<"workspace">;
  /** One document's drafts; without it the matter's, deleted documents too. */
  entityId?: SafeId<"entity">;
  userId: SafeId<"user">;
  memberRole: AuthorizedMemberRole;
  organizationId: SafeId<"organization">;
};

type EligibleDraftsOptions = DraftScope &
  (
    | { sessionId: SafeId<"desktopEditSession">; after?: never }
    | {
        sessionId?: never;
        /** The draft the page before ended with. */
        after?: DraftCursor | undefined;
      }
  );

/**
 * The kept drafts this person may recover now: their own, and as an
 * administrator everybody's. Both need access to the matter at this moment,
 * held until the transaction ends, so the grant and the list agree. A list
 * reads one draft beyond its page, which tells whether another page follows.
 */
export const eligibleDrafts = async (
  tx: Transaction,
  {
    workspaceId,
    entityId,
    sessionId,
    userId,
    memberRole,
    organizationId,
    after,
  }: EligibleDraftsOptions,
) => {
  const access = await holdMemberAccessOnTx(tx, {
    organizationId,
    userId,
    workspaceIds: [workspaceId],
  });
  if (access.type !== "held" || !access.workspaceIds.includes(workspaceId)) {
    return [];
  }
  const rows = await tx
    .select({
      id: drafts.id,
      fileName: drafts.fileName,
      fileType: drafts.fileType,
      fileId: drafts.checkpointFileId,
      hash: drafts.checkpointSha256Hex,
      sizeBytes: drafts.checkpointSizeBytes,
      checkpointedAt: drafts.checkpointUpdatedAt,
      closedAt: drafts.closedAt,
      closedAtCursor: draftCursors.cursorValue.as("closed_at_cursor"),
      /** Null once the document is deleted. */
      startedFromVersion: entityVersions.versionNumber,
    })
    .from(drafts)
    .innerJoin(
      workspaces,
      and(
        eq(workspaces.id, drafts.workspaceId),
        eq(workspaces.organizationId, organizationId),
      ),
    )
    .innerJoin(
      member,
      and(eq(member.organizationId, organizationId), eq(member.userId, userId)),
    )
    .leftJoin(
      entityVersions,
      and(
        eq(entityVersions.id, drafts.baseVersionId),
        eq(entityVersions.workspaceId, workspaceId),
      ),
    )
    .where(
      and(
        eq(drafts.workspaceId, workspaceId),
        entityId === undefined ? undefined : eq(drafts.entityId, entityId),
        sessionId === undefined ? undefined : eq(drafts.id, sessionId),
        // Everybody's needs both: the request may, and the person is still an
        // administrator now.
        canRecoverDrafts(memberRole)
          ? or(
              eq(drafts.createdBy, userId),
              inArray(member.role, [...ORGANIZATION_MANAGEMENT_ROLES]),
            )
          : eq(drafts.createdBy, userId),
        retainedRecoveryDraft(),
        after === undefined
          ? undefined
          : draftCursors.keysetAfter({
              cursor: after,
              idColumn: drafts.id,
              direction: "descending",
            }),
      ),
    )
    .orderBy(desc(drafts.closedAt), desc(drafts.id))
    .limit(sessionId === undefined ? DRAFTS_PAGE_SIZE + 1 : 1);
  return rows.map(({ checkpointedAt, closedAt, hash, sizeBytes, ...row }) => {
    if (!checkpointedAt || !closedAt || !hash || sizeBytes === null) {
      return panic("Incomplete recovery draft");
    }
    return {
      ...row,
      hash,
      sizeBytes,
      checkpointedAt: checkpointedAt.toISOString(),
      expiresAt: recoveryDraftExpiresAt(closedAt).toISOString(),
    };
  });
};

type EligibleDraft = Awaited<ReturnType<typeof eligibleDrafts>>[number];

/** What a list tells of a draft; where its file is stored stays inside. */
const recoveryDraftView = ({
  id,
  fileName,
  checkpointedAt,
  sizeBytes,
  expiresAt,
  startedFromVersion,
}: EligibleDraft) => ({
  id,
  fileName,
  checkpointedAt,
  sizeBytes,
  expiresAt,
  startedFromVersion,
});

export const draftsPageQuery = v.object({
  cursor: v.optional(paginationCursorSchema()),
});

type DraftsPageOptions = {
  safeDb: SafeDb;
  scope: DraftScope;
  cursor: string | undefined;
};

/** One page of a list, the draft closed last first. */
export const readDraftsPage = async function* ({
  safeDb,
  scope,
  cursor,
}: DraftsPageOptions) {
  const after = cursor === undefined ? undefined : draftCursors.decode(cursor);
  if (after === null) {
    return Result.err(
      new HandlerError({
        status: 400,
        code: "invalid_cursor",
        message: "Invalid cursor",
        hint: "List the drafts again without a cursor.",
      }),
    );
  }
  const rows = yield* Result.await(
    safeDb(async (tx) => await eligibleDrafts(tx, { ...scope, after })),
  );
  const { items, nextCursor } = createCursorPage({
    rows,
    limit: DRAFTS_PAGE_SIZE,
    cursorForItem: ({ closedAtCursor, id }) =>
      draftCursors.encode(closedAtCursor, id),
  });
  return Result.ok({ drafts: items.map(recoveryDraftView), nextCursor });
};

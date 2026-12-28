import { and, asc, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";

import { member, user } from "@/api/db/auth-schema";
import { lifecycleIs } from "@/api/db/literal-comparison";
import { desktopEditSessions, entities } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  type FolioCollabRoomHold,
  readFolioCollabRoomHold,
  type SavedFolioCollabRoom,
} from "@/api/lib/folio-collab-rooms";

type DocumentsScope = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  entityIds: SafeId<"entity">[];
};

/** Text of a document that is stored but that no version holds. */
export type UnsavedText =
  | {
      /** A desktop edit continues on the author's computer, not in stella. */
      type: "own-draft" | "own-desktop-edit";
      entityId: SafeId<"entity">;
      documentName: string;
    }
  | {
      type: "colleague-draft";
      entityId: SafeId<"entity">;
      documentName: string;
      /** Null when the author is no longer a member. */
      editorName: string | null;
    }
  | { type: "shared-edit"; hold: FolioCollabRoomHold };

type ReadUnsavedTextOptions = DocumentsScope & {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  /** The rooms read as saved before this transaction. */
  savedRooms: readonly SavedFolioCollabRoom[];
};

/**
 * Whether one of these documents holds text that is in no version. An edit
 * without a checkpoint stored nothing and does not count. A Word edit counts
 * until its expiry releases the checkpoint: the copy on its author's computer
 * may be gone. A draft of someone who lost access is not listed; it is kept
 * for recovery and has its own owner. Naming the author is best effort: a
 * draft counts even when its author is no longer a member.
 */
export const readUnsavedText = async ({
  tx,
  workspaceId,
  entityIds,
  organizationId,
  userId,
  savedRooms,
}: ReadUnsavedTextOptions): Promise<UnsavedText | null> => {
  const own = sql<boolean>`${desktopEditSessions.createdBy} = ${userId}`;
  const drafts = await tx
    .select({
      entityId: desktopEditSessions.entityId,
      documentName: entities.name,
      own,
      onExpiry: desktopEditSessions.onExpiry,
      editorName: sql<
        string | null
      >`coalesce(nullif(trim(${user.name}), ''), ${user.email})`,
    })
    .from(desktopEditSessions)
    .leftJoin(
      member,
      and(
        eq(member.userId, desktopEditSessions.createdBy),
        eq(member.organizationId, organizationId),
      ),
    )
    .leftJoin(user, eq(user.id, member.userId))
    .innerJoin(entities, eq(entities.id, desktopEditSessions.entityId))
    .where(
      and(
        eq(desktopEditSessions.workspaceId, workspaceId),
        inArray(desktopEditSessions.entityId, entityIds),
        lifecycleIs(desktopEditSessions.status, "open"),
        isNotNull(desktopEditSessions.checkpointUpdatedAt),
      ),
    )
    .orderBy(desc(own), asc(desktopEditSessions.id))
    .limit(1);
  const draft = drafts.at(0);
  if (draft) {
    const { documentName, editorName, entityId, onExpiry } = draft;
    if (!draft.own) {
      return { type: "colleague-draft", entityId, documentName, editorName };
    }
    const type = onExpiry === "expire" ? "own-desktop-edit" : "own-draft";
    return { type, entityId, documentName };
  }
  const hold = await readFolioCollabRoomHold(tx, {
    workspaceId,
    entityIds,
    saved: savedRooms,
  });
  return hold === null ? null : { type: "shared-edit", hold };
};

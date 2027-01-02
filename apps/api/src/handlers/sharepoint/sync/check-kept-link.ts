/**
 * A check the member who keeps a link up to date asks for. It runs as the
 * background check does: what SharePoint holds is recorded on the link
 * first, so the link says so even when nothing can be pulled, and a newer
 * file is pulled after that.
 */
import { Result } from "better-result";

import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_FILE_LINK_STATUS,
} from "@stll/api-contract/sharepoint";

import type { SafeDbError } from "@/api/db/safe-db-types";
import {
  type DocumentLink,
  readDocumentLink,
} from "@/api/handlers/sharepoint/file-links";
import {
  type GraphAccess,
  REQUEST_RETRY_AFTER_MAX_MS,
  type SharepointGraphError,
} from "@/api/handlers/sharepoint/graph-client";
import {
  knownEtagOf,
  LINK_CHANGE,
  linkAfterRead,
} from "@/api/handlers/sharepoint/sync/link-observation";
import {
  PULL_OUTCOME,
  pullLink,
  type PullOutcome,
  type PullWriter,
} from "@/api/handlers/sharepoint/sync/pull-link";
import { isPushInFlight } from "@/api/handlers/sharepoint/sync/push-link";
import {
  recordLastCheck,
  recordLinkChange,
} from "@/api/handlers/sharepoint/sync/record-link-change";
import {
  ITEM_READ_END,
  readRemoteItem,
} from "@/api/handlers/sharepoint/sync/remote-item-reader";
import type { SafeId } from "@/api/lib/branded-types";
import { authorizeBufferWrite } from "@/api/lib/entities/buffer-write-authority";

/** Whether `userId` is the member whose checks a link's status reports. */
export const keepsLink = (
  { mode, syncUserId }: Pick<DocumentLink, "mode" | "syncUserId">,
  userId: SafeId<"user">,
): boolean =>
  mode === SHAREPOINT_FILE_LINK_MODE.synced && syncUserId === userId;

const SUPERSEDED = { type: PULL_OUTCOME.superseded } as const;

/** A check that pulled, or found the document already holding the file. */
type KeptLinkCheck = PullOutcome | { type: typeof PULL_OUTCOME.inSync };

type CheckKeptLinkOptions = {
  graphAccess: GraphAccess;
  link: DocumentLink;
  writer: PullWriter;
  now: Date;
  signal: AbortSignal;
  /**
   * Called once the link says what this check read. An error after that is
   * the pull's: the check itself did not miss.
   */
  onRecorded: () => void;
};

export const checkKeptLink = async ({
  graphAccess,
  link,
  writer,
  now,
  signal,
  onRecorded,
}: CheckKeptLinkOptions): Promise<
  Result<KeptLinkCheck, SharepointGraphError | SafeDbError>
> => {
  const { workspaceId, userId, recordAuditEvent } = writer;
  // A push still uploading owns the link and is about to change the file.
  const pushing = await writer.safeDb(
    async (tx) =>
      await isPushInFlight(tx, { workspaceId, linkId: link.id, now }),
  );
  if (Result.isError(pushing)) {
    return Result.err(pushing.error);
  }
  if (pushing.value) {
    return Result.ok(SUPERSEDED);
  }

  const read = await readRemoteItem({
    graphAccess,
    item: {
      driveId: link.driveId,
      itemId: link.itemId,
      knownEtag: knownEtagOf(link),
    },
    retryAfterMaxMs: REQUEST_RETRY_AFTER_MAX_MS,
    signal,
  });
  if (read.type !== ITEM_READ_END.observed) {
    return Result.err(read.error);
  }

  const { change, lastCheck } = linkAfterRead(link, read);
  const recorded = await writer.safeDb(async (tx) => {
    await authorizeBufferWrite(writer.authority, tx, "share");
    // First: it holds the link to the member and generation this check read.
    if (
      !(await recordLastCheck({
        tx,
        link,
        workspaceId,
        userId,
        lastCheck,
        recordAuditEvent,
      }))
    ) {
      return null;
    }
    if (
      change.type !== LINK_CHANGE.unchanged &&
      !(await recordLinkChange({
        tx,
        link,
        change,
        now,
        workspaceId,
        recordAuditEvent,
      }))
    ) {
      return null;
    }
    return await readDocumentLink(tx, {
      workspaceId,
      entityId: link.entityId,
    });
  });
  if (Result.isError(recorded)) {
    return Result.err(recorded.error);
  }
  const current = recorded.value;
  if (current === null || current.id !== link.id) {
    return Result.ok(SUPERSEDED);
  }
  onRecorded();
  if (read.refusal !== null) {
    return Result.ok({ type: PULL_OUTCOME.retry, error: read.refusal });
  }
  // The document holds the file's content. One whose version with that
  // content is gone takes it again.
  if (
    current.status === SHAREPOINT_FILE_LINK_STATUS.inSync &&
    current.syncedVersionId !== null
  ) {
    return Result.ok({ type: PULL_OUTCOME.inSync });
  }
  return await pullLink({
    graphAccess,
    link: current,
    writer,
    trigger: { type: "refresh" },
    now,
    signal,
  });
};

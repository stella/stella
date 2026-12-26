/**
 * Writes a version of a linked document to its SharePoint file, as the member
 * whose Microsoft account writes it. Only the document's current version is
 * written: a newer one supersedes it, so no older text lands last. When the file changed there first,
 * its content is brought over the refused version instead.
 */
import { Result } from "better-result";

import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_REFUSAL_CODE,
  SHAREPOINT_WRITE_REFUSAL,
} from "@stll/api-contract/sharepoint";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import {
  type DocumentVersionRef,
  readDocumentLink,
  readVersionFileField,
} from "@/api/handlers/sharepoint/file-links";
import type { GraphAccess } from "@/api/handlers/sharepoint/graph-client";
import { notLinkedError } from "@/api/handlers/sharepoint/links/link-view";
import { withSharepointGraph } from "@/api/handlers/sharepoint/session";
import {
  type SharepointWriteRefusal,
  writeRefusalError,
} from "@/api/handlers/sharepoint/sync/graph-write-client";
import {
  PULL_OUTCOME,
  pullLink,
  type PullWriter,
} from "@/api/handlers/sharepoint/sync/pull-link";
import {
  PUSH_OUTCOME,
  pushLinkedDocument,
  type PushOutcome,
  readPushableLink,
  recognisePushConservatively,
  type SyncedPushableLink,
  syncedPushableLink,
} from "@/api/handlers/sharepoint/sync/push-link";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import {
  readEntityVersionFile,
  resolveEntityVersionFile,
} from "@/api/lib/entity-versions/load-entity-version-file-buffer";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { ContentReadDb } from "@/api/lib/root-scoped-db";

/**
 * The refusal for a version SharePoint did not take because its file
 * changed. `pulled` says whether the file is the current version already.
 */
const remoteChangedError = (pulled: boolean) =>
  new HandlerError({
    status: 409,
    code: SHAREPOINT_REFUSAL_CODE.remoteChanged,
    message:
      "The SharePoint file changed since the last sync; nothing was written to it",
    hint: pulled
      ? "SharePoint's file is now the document's current version and this version stays in its history. Decide what to keep with sharepoint.conflicts.list and sharepoint.conflicts.resolve, unless a member already decided this version's conflict."
      : "A later check makes SharePoint's file the document's current version once nobody edits the document; this version stays in its history. Decide what to keep with sharepoint.conflicts.list and sharepoint.conflicts.resolve, unless a member already decided this version's conflict.",
  });

const refusalError = (refusal: SharepointWriteRefusal) =>
  refusal.kind === SHAREPOINT_WRITE_REFUSAL.remoteChanged
    ? remoteChangedError(false)
    : writeRefusalError(refusal);

/** A refused push fails the Graph call. */
const failOnRefusal = (pushed: PushOutcome) =>
  pushed.type === PUSH_OUTCOME.refused
    ? Result.err(refusalError(pushed.refusal))
    : Result.ok(pushed);

/**
 * A version without a file, or with an empty one, holds nothing an upload
 * can carry: the file cell of a linked document can be cleared after its
 * import.
 */
const nothingToPushError = () =>
  new HandlerError({
    status: 409,
    code: SHAREPOINT_REFUSAL_CODE.noFileContent,
    message:
      "The document version holds no file content to write to SharePoint, or was deleted",
    hint: "Save a file to the document, then push it.",
  });

/** A link removed, replaced, or switched to snapshot after a refusal. */
const LINK_MOVED_ON = { type: "link-moved-on" } as const;

const notSyncedError = () =>
  new HandlerError({
    status: 409,
    code: SHAREPOINT_REFUSAL_CODE.notSynced,
    message:
      "Only a document kept up to date with its SharePoint file is written back to it",
    hint: "Keep the document up to date with sharepoint.links.update (mode synced), then push it.",
  });

type ReadPushTargetOptions = {
  /** Reads as the member can read now. */
  safeDb: ContentReadDb;
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  version: DocumentVersionRef;
};

/** The synced link and the version to write, or why nothing is written. */
export const readPushTarget = async ({
  safeDb,
  workspaceId,
  entityId,
  version,
}: ReadPushTargetOptions) =>
  await Result.gen(async function* () {
    const found = yield* Result.await(
      safeDb(
        async (tx) => await readPushableLink(tx, { workspaceId, entityId }),
      ),
    );
    if (found === null) {
      return Result.err(notLinkedError());
    }
    const link = syncedPushableLink(found);
    if (link === null) {
      return Result.err(notSyncedError());
    }
    const file = yield* Result.await(
      safeDb(
        async (tx) =>
          await readVersionFileField(tx, { workspaceId, entityId, version }),
      ),
    );
    return file === null
      ? Result.err(nothingToPushError())
      : Result.ok({ link, ...file });
  });

type PushVersionOptions = {
  /** Its authority is checked again as a pulled version is stored. */
  writer: PullWriter;
  /** Reads as the member can read now. */
  inputSafeDb: SafeDb & ContentReadDb;
  /** Records what the Microsoft connection does, outside any matter. */
  recordConnectionEvent: AuditRecorder;
  /** Whether the member may write a version of the document now. */
  mayWriteVersion: () => Promise<boolean>;
  entityId: SafeId<"entity">;
  /** The version that was current when the member asked. */
  entityVersionId: SafeId<"entityVersion">;
  signal: AbortSignal;
};

export const pushVersion = async ({
  writer,
  inputSafeDb,
  recordConnectionEvent,
  mayWriteVersion,
  entityId,
  entityVersionId,
  signal,
}: PushVersionOptions): Promise<
  Result<
    Exclude<PushOutcome["type"], typeof PUSH_OUTCOME.refused>,
    HandlerError | SafeDbError
  >
> =>
  await Result.gen(async function* () {
    const { organizationId, safeDb, userId, workspaceId } = writer;
    const { link, versionId, fieldId } = yield* Result.await(
      readPushTarget({
        safeDb: inputSafeDb,
        workspaceId,
        entityId,
        version: { type: "chosen", id: entityVersionId },
      }),
    );
    const file = yield* Result.await(
      resolveEntityVersionFile({
        safeDb: inputSafeDb,
        workspaceId,
        entityId,
        fileFieldId: fieldId,
        entityVersionId: versionId,
        allowReadOnly: true,
      }),
    );
    const scanned = yield* Result.await(
      readEntityVersionFile(file, organizationId, signal),
    );
    if (scanned.bytes.byteLength === 0) {
      return Result.err(nothingToPushError());
    }
    const version = { id: versionId, bytes: new Uint8Array(scanned.bytes) };
    const push = async (graphAccess: GraphAccess, target: SyncedPushableLink) =>
      await pushLinkedDocument({
        graphAccess,
        link: target,
        version,
        writer,
        recognise: recognisePushConservatively,
        now: new Date(),
        signal,
      });
    /**
     * Brings SharePoint's file over the refused version. Null when the
     * member may not write a version: the next check pulls it. A link
     * removed, replaced, or switched to snapshot meanwhile has moved on, and
     * nothing is pulled into it.
     */
    const pullOverRefused = async (graphAccess: GraphAccess) =>
      await Result.gen(async function* () {
        if (!(await mayWriteVersion())) {
          return Result.ok(null);
        }
        const relinked = yield* Result.await(
          safeDb(
            async (tx) => await readDocumentLink(tx, { workspaceId, entityId }),
          ),
        );
        if (
          relinked === null ||
          relinked.id !== link.id ||
          relinked.mode !== SHAREPOINT_FILE_LINK_MODE.synced
        ) {
          return Result.ok(LINK_MOVED_ON);
        }
        const pulled = yield* Result.await(
          pullLink({
            graphAccess,
            link: relinked,
            writer,
            trigger: { type: "refused-push", versionId },
            now: new Date(),
            signal,
          }),
        );
        return Result.ok(pulled);
      });
    /**
     * Writes the version; when SharePoint's file changed, brings that file
     * over it instead. A standalone `Result.gen` gives the Graph call one
     * Result type of its own, so `withSharepointGraph` infers its error
     * lane from this body rather than from the handler around it.
     */
    const pushOrPull = async (graphAccess: GraphAccess) =>
      await Result.gen(async function* () {
        const first = yield* Result.await(push(graphAccess, link));
        if (
          first.type !== PUSH_OUTCOME.refused ||
          first.refusal.kind !== SHAREPOINT_WRITE_REFUSAL.remoteChanged
        ) {
          return failOnRefusal(first);
        }
        const pulled = yield* Result.await(pullOverRefused(graphAccess));
        // The link moved on before the pull read it or while it wrote: no
        // check pulls into a link removed, replaced or switched to snapshot.
        if (
          pulled?.type === LINK_MOVED_ON.type ||
          pulled?.type === PULL_OUTCOME.superseded
        ) {
          return Result.ok({ type: PUSH_OUTCOME.superseded } as const);
        }
        if (pulled?.type === PULL_OUTCOME.pulled) {
          return Result.err(remoteChangedError(true));
        }
        if (pulled?.type !== PULL_OUTCOME.inSync) {
          return Result.err(remoteChangedError(false));
        }
        // Only the file's metadata changed (a rename, a move): the link
        // now holds the file's new tag, so the version is written again.
        const again = yield* Result.await(
          safeDb(
            async (tx) => await readPushableLink(tx, { workspaceId, entityId }),
          ),
        );
        // A link removed, replaced, or switched to snapshot meanwhile has
        // moved on.
        const relinked = again === null ? null : syncedPushableLink(again);
        if (relinked === null || relinked.id !== link.id) {
          return Result.ok({ type: PUSH_OUTCOME.superseded } as const);
        }
        return failOnRefusal(yield* Result.await(push(graphAccess, relinked)));
      });
    const outcome = yield* Result.await(
      withSharepointGraph({
        capability: "files.readwrite",
        organizationId,
        userId,
        safeDb: inputSafeDb,
        recordAuditEvent: recordConnectionEvent,
        signal,
        call: pushOrPull,
      }),
    );
    return Result.ok(outcome.type);
  });

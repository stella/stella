/**
 * Saves a document that has no SharePoint file as a new one, as the member
 * whose Microsoft account writes it. The request that starts the save and the
 * worker that carries it out ask the same questions through
 * `readUnsavedDocument`: the matter may change between the two.
 */
import { panic, Result } from "better-result";

import {
  SHAREPOINT_ITEM_KIND,
  SHAREPOINT_REFUSAL_CODE,
  SHAREPOINT_WRITE_RUN_OUTCOME,
} from "@stll/api-contract/sharepoint";
import { splitSharepointFileName } from "@stll/api-contract/sharepoint-file-name";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { sharepointAccessWarning } from "@/api/handlers/sharepoint/access-warning";
import {
  type DocumentVersionRef,
  readDocumentLink,
  readVersionFileField,
} from "@/api/handlers/sharepoint/file-links";
import {
  getSharepointDriveItem,
  type GraphAccess,
} from "@/api/handlers/sharepoint/graph-client";
import { withSharepointGraph } from "@/api/handlers/sharepoint/session";
import {
  CREATE_OUTCOME,
  createLinkedFile,
} from "@/api/handlers/sharepoint/sync/create-link";
import { createRefusalError } from "@/api/handlers/sharepoint/sync/graph-write-client";
import type { PushWriter } from "@/api/handlers/sharepoint/sync/push-link";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import {
  readEntityVersionFile,
  resolveEntityVersionFile,
} from "@/api/lib/entity-versions/load-entity-version-file-buffer";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { ContentReadDb } from "@/api/lib/root-scoped-db";

const alreadyLinkedError = () =>
  new HandlerError({
    status: 409,
    code: SHAREPOINT_REFUSAL_CODE.alreadyLinked,
    message: "The document is linked to a SharePoint file already",
    hint: "Read the link with sharepoint.links.get; write new versions to its file with sharepoint.links.push.",
  });

/** An earlier save of another version became the link; this one sent nothing. */
const earlierSaveLinkedError = () =>
  new HandlerError({
    status: 409,
    code: SHAREPOINT_REFUSAL_CODE.alreadyLinked,
    message:
      "An earlier save of the document landed first and is now its link; its file holds the version that save sent, not the current one",
    hint: "Read the link with sharepoint.links.get; write the current version to its file with sharepoint.links.push.",
  });

const saveRunningError = () =>
  new HandlerError({
    status: 409,
    code: SHAREPOINT_REFUSAL_CODE.linkChanged,
    message:
      "Another save of the document to SharePoint is running or settled first",
    hint: "Read the link with sharepoint.links.get after a few minutes; save again if the document has none.",
  });

/** A version without a file, or with an empty one, holds nothing to save. */
const nothingToSaveError = () =>
  new HandlerError({
    status: 409,
    code: SHAREPOINT_REFUSAL_CODE.noFileContent,
    message:
      "The document version holds no file content to save to SharePoint, or was deleted",
    hint: "Save a file to the document, then save it to SharePoint.",
  });

const extensionChangedError = () =>
  new HandlerError({
    status: 400,
    code: SHAREPOINT_REFUSAL_CODE.invalidFileName,
    message: "The new name must keep the document's file extension",
    hint: "Keep the original file extension when naming the new file and retry sharepoint.links.create.",
  });

type ReadUnsavedDocumentOptions = {
  /** Reads as the member can read now. */
  safeDb: ContentReadDb;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  userId: SafeId<"user">;
  entityId: SafeId<"entity">;
  version: DocumentVersionRef;
  /** The new file's name; it keeps the version's extension. */
  fileName: string;
  accessWarningConfirmed: boolean;
};

/** The version's file and the access confirmation, or why neither is saved. */
export const readUnsavedDocument = async ({
  safeDb,
  organizationId,
  workspaceId,
  userId,
  entityId,
  version,
  fileName,
  accessWarningConfirmed,
}: ReadUnsavedDocumentOptions) =>
  await Result.gen(async function* () {
    const existing = yield* Result.await(
      safeDb(
        async (tx) => await readDocumentLink(tx, { workspaceId, entityId }),
      ),
    );
    if (existing !== null) {
      return Result.err(alreadyLinkedError());
    }
    // The saved file's later SharePoint versions come into the matter, as
    // when a linked document starts being kept up to date, so the same
    // confirmation applies before anything is recorded or sent.
    const accessWarning = yield* Result.await(
      safeDb(
        async (tx) =>
          await sharepointAccessWarning(tx, {
            organizationId,
            workspaceId,
            callerId: userId,
            confirmed: accessWarningConfirmed,
            subject: { type: "keep_up_to_date", entityId },
          }),
      ),
    );
    if (accessWarning.type === "unconfirmed") {
      return Result.err(accessWarning.refusal);
    }
    const found = yield* Result.await(
      safeDb(
        async (tx) =>
          await readVersionFileField(tx, { workspaceId, entityId, version }),
      ),
    );
    if (found === null) {
      return Result.err(nothingToSaveError());
    }
    const file = yield* Result.await(
      resolveEntityVersionFile({
        safeDb,
        workspaceId,
        entityId,
        fileFieldId: found.fieldId,
        entityVersionId: found.versionId,
        allowReadOnly: true,
      }),
    );
    const { extension } = splitSharepointFileName(file.fileName);
    if (
      splitSharepointFileName(fileName).extension.toLowerCase() !==
      extension.toLowerCase()
    ) {
      return Result.err(extensionChangedError());
    }
    return Result.ok({ accessWarning, file });
  });

/** The folder of a new file: named, or the one holding another file then. */
export type NewFileFolder = { driveId: string } & (
  | { type: "folder"; parentItemId: string }
  | { type: "beside"; siblingItemId: string }
);

type FindFolderOptions = {
  graphAccess: GraphAccess;
  folder: NewFileFolder;
  signal: AbortSignal;
};

const findFolder = async ({
  graphAccess,
  folder,
  signal,
}: FindFolderOptions) => {
  if (folder.type === "folder") {
    return Result.ok({
      driveId: folder.driveId,
      parentItemId: folder.parentItemId,
    });
  }
  const sibling = await getSharepointDriveItem({
    graphAccess,
    driveId: folder.driveId,
    itemId: folder.siblingItemId,
    signal,
  });
  if (Result.isError(sibling)) {
    return Result.err(sibling.error);
  }
  const { kind, parentItemId } = sibling.value;
  return kind !== SHAREPOINT_ITEM_KIND.file || parentItemId === null
    ? Result.err(
        new HandlerError({
          status: 404,
          code: SHAREPOINT_REFUSAL_CODE.notFound,
          message:
            "The other document's SharePoint file is not in a folder any more",
          hint: "Choose the folder with destination type folder.",
        }),
      )
    : Result.ok({ driveId: folder.driveId, parentItemId });
};

type SaveAsNewFileOptions = {
  writer: PushWriter;
  /** Reads as the member can read now. */
  inputSafeDb: SafeDb & ContentReadDb;
  /** Records what the Microsoft connection does, outside any matter. */
  recordConnectionEvent: AuditRecorder;
  entityId: SafeId<"entity">;
  /** The version the member saved; a newer one is left alone. */
  entityVersionId: SafeId<"entityVersion">;
  fileName: string;
  folder: NewFileFolder;
  accessWarningConfirmed: boolean;
  signal: AbortSignal;
};

export const saveAsNewFile = async ({
  writer,
  inputSafeDb,
  recordConnectionEvent,
  entityId,
  entityVersionId,
  fileName,
  folder,
  accessWarningConfirmed,
  signal,
}: SaveAsNewFileOptions): Promise<
  Result<
    typeof SHAREPOINT_WRITE_RUN_OUTCOME.created,
    HandlerError | SafeDbError
  >
> =>
  await Result.gen(async function* () {
    const { organizationId, userId, workspaceId } = writer;
    const { accessWarning, file } = yield* Result.await(
      readUnsavedDocument({
        safeDb: inputSafeDb,
        organizationId,
        workspaceId,
        userId,
        entityId,
        version: { type: "chosen", id: entityVersionId },
        fileName,
        accessWarningConfirmed,
      }),
    );
    const scanned = yield* Result.await(
      readEntityVersionFile(file, organizationId, signal),
    );
    const bytes = new Uint8Array(scanned.bytes);
    if (bytes.byteLength === 0) {
      return Result.err(nothingToSaveError());
    }
    /**
     * Declared apart so `withSharepointGraph` infers its error lane from this
     * body rather than from the generator around it.
     */
    const saveFile = async (graphAccess: GraphAccess) => {
      const parent = await findFolder({ graphAccess, folder, signal });
      if (Result.isError(parent)) {
        return Result.err(parent.error);
      }
      const saved = await createLinkedFile({
        graphAccess,
        writer,
        accessWarning,
        entityId,
        version: { id: file.entityVersionId, bytes },
        destination: { ...parent.value, fileName },
        now: new Date(),
        signal,
      });
      if (Result.isError(saved)) {
        return Result.err(saved.error);
      }
      return saved.value.type === CREATE_OUTCOME.refused
        ? Result.err(createRefusalError(saved.value.refusal))
        : Result.ok(saved.value);
    };
    const outcome = yield* Result.await(
      withSharepointGraph({
        capability: "files.readwrite",
        organizationId,
        userId,
        safeDb: inputSafeDb,
        recordAuditEvent: recordConnectionEvent,
        signal,
        call: saveFile,
      }),
    );
    switch (outcome.type) {
      case CREATE_OUTCOME.created:
        return Result.ok(SHAREPOINT_WRITE_RUN_OUTCOME.created);
      case CREATE_OUTCOME.linked:
        return Result.err(alreadyLinkedError());
      case CREATE_OUTCOME.recovered:
        return Result.err(earlierSaveLinkedError());
      case CREATE_OUTCOME.busy:
      case CREATE_OUTCOME.superseded:
        return Result.err(saveRunningError());
      default:
        outcome satisfies never;
        return panic("Unhandled SharePoint create outcome");
    }
  });

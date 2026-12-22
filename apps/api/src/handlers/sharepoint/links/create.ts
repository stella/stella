import { panic, Result } from "better-result";
import * as v from "valibot";

import { RESOURCE_TYPE } from "@stll/api-contract";
import {
  SHAREPOINT_ITEM_KIND,
  SHAREPOINT_LINK_DESTINATION,
  SHAREPOINT_REFUSAL_CODE,
  SHAREPOINT_ROOT_ITEM_ID,
} from "@stll/api-contract/sharepoint";
import { SHAREPOINT_ACCESS_WARNING_UNCONFIRMED_CODE } from "@stll/api-contract/sharepoint-access";
import {
  checkSharepointFileName,
  SHAREPOINT_FILE_NAME_MAX_LENGTH,
  splitSharepointFileName,
} from "@stll/api-contract/sharepoint-file-name";
import { workspaceAcceptsWrites } from "@stll/api-contract/workspace-status";

import { entityRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import {
  confirmAccessWarningSchema,
  sharepointAccessWarning,
} from "@/api/handlers/sharepoint/access-warning";
import {
  sharepointDriveIdSchema,
  sharepointFolderIdSchema,
} from "@/api/handlers/sharepoint/browse-input";
import { requireSharepointSync } from "@/api/handlers/sharepoint/enablement";
import {
  readCurrentFile,
  readDocumentLink,
} from "@/api/handlers/sharepoint/file-links";
import { getSharepointDriveItem } from "@/api/handlers/sharepoint/graph-client";
import {
  documentLinkView,
  notLinkedError,
} from "@/api/handlers/sharepoint/links/link-view";
import { withSharepointGraph } from "@/api/handlers/sharepoint/session";
import {
  CREATE_OUTCOME,
  createLinkedFile,
} from "@/api/handlers/sharepoint/sync/create-link";
import { createRefusalError } from "@/api/handlers/sharepoint/sync/graph-write-client";
import {
  ACCOUNT_ACCESS,
  createSafeHandler,
  type WorkspaceHandlerConfig,
} from "@/api/lib/api-handlers";
import { displayNameSchema, resourceIdSchema } from "@/api/lib/custom-schema";
import {
  documentWriteRefusal,
  documentWriteRefusalHandlerError,
} from "@/api/lib/entities/authorize-document-write";
import {
  readEntityVersionFile,
  resolveEntityVersionFile,
} from "@/api/lib/entity-versions/load-entity-version-file-buffer";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { broadcastWorkspaceResourceSetUpdated } from "@/api/lib/resource-realtime";
import type { AccessToken } from "@/api/lib/secret-brands";

const destinationSchema = v.variant("type", [
  v.strictObject({
    type: v.pipe(
      v.literal(SHAREPOINT_LINK_DESTINATION.folder),
      v.description("A folder chosen by its drive and item ids"),
    ),
    driveId: sharepointDriveIdSchema,
    parentItemId: v.pipe(
      sharepointFolderIdSchema,
      v.description(
        `The folder's item id from sharepoint.drives.items.list, or "${SHAREPOINT_ROOT_ITEM_ID}" for the top level of the drive`,
      ),
    ),
  }),
  v.strictObject({
    type: v.pipe(
      v.literal(SHAREPOINT_LINK_DESTINATION.besideLinkedDocument),
      v.description(
        "The folder holding another document's linked SharePoint file",
      ),
    ),
    entityId: resourceIdSchema("entity"),
  }),
]);

// Longer than any name SharePoint takes, so the handler reports a long name
// (and an empty one) as sharepoint_invalid_file_name; the bound only caps the
// request.
const FILE_NAME_REQUEST_MAX_LENGTH = 4 * SHAREPOINT_FILE_NAME_MAX_LENGTH;

const requestBody = v.strictObject({
  destination: destinationSchema,
  fileName: v.pipe(
    displayNameSchema({
      maxLength: FILE_NAME_REQUEST_MAX_LENGTH,
      allowEmpty: true,
    }),
    v.description(
      "The new file's name in the folder, with the current file extension; SharePoint's " +
        "naming rules apply and an existing name is refused",
    ),
  ),
  confirmAccessWarning: confirmAccessWarningSchema,
});

const config = {
  effect: "write",
  contract: "patch",
  contentDelivery: {
    type: "none",
    reason:
      "Writes the document version's file to a new SharePoint file; the answer returns no stored-file bytes.",
  },
  description:
    "Save a document that has no SharePoint file as a new file in a " +
    "SharePoint or OneDrive folder, with the caller's own Microsoft account, " +
    "which must have granted file write access, and keep the document up to " +
    "date with it. The file holds the document's current version. A folder " +
    "that already holds the name is refused and nothing is replaced. Returns " +
    "the link as sharepoint.links.get does. Refused while the matter is " +
    "archived. When the organization asks members to confirm who can read " +
    "files from SharePoint and anyone else can open the matter, nothing is " +
    `saved and it returns ${SHAREPOINT_ACCESS_WARNING_UNCONFIRMED_CODE} ` +
    "unless confirmAccessWarning is set.",
  permissions: { workspace: ["read"], entity: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: entityRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "document_processing",
    consumesServices: true,
  },
  params: v.strictObject({
    workspaceId: resourceIdSchema("workspace"),
    entityId: resourceIdSchema("entity"),
  }),
  body: requestBody,
  aggregateMutation: {
    type: "independent",
    reason:
      "An attempt row, unique per document while it is started, commits before the upload; the link is inserted with the attempt's commit in one transaction, and the link's one-per-document index turns a concurrent import or save into sharepoint_already_linked.",
  },
} satisfies WorkspaceHandlerConfig;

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
      "The document's current version holds no file content to save to SharePoint",
    hint: "Save a file to the document, then save it to SharePoint.",
  });

const extensionChangedError = () =>
  new HandlerError({
    status: 400,
    code: SHAREPOINT_REFUSAL_CODE.invalidFileName,
    message: "The new name must keep the document's file extension",
    hint: "Keep the original file extension when naming the new file and retry sharepoint.links.create.",
  });

const createSharepointLink = createSafeHandler(
  config,
  async function* ({
    body: { destination, fileName, confirmAccessWarning },
    getWorkspaceAccess,
    params: { entityId },
    recordAuditEvent,
    request,
    safeDb,
    session,
    user,
    workspaceId,
  }) {
    yield* requireSharepointSync();
    if (
      !workspaceAcceptsWrites((await getWorkspaceAccess(workspaceId))?.status)
    ) {
      return Result.err(
        documentWriteRefusalHandlerError(
          documentWriteRefusal("workspace-not-active"),
        ),
      );
    }
    const name = checkSharepointFileName(fileName);
    if (name.type === "invalid") {
      return Result.err(
        new HandlerError({
          status: 400,
          code: SHAREPOINT_REFUSAL_CODE.invalidFileName,
          message: `SharePoint does not accept the file name (${name.problem})`,
          hint: 'Choose a name of at most 255 characters, without " * : < > ? / \\ |, leading or trailing spaces or a trailing dot, that is not a reserved name such as CON or desktop.ini.',
        }),
      );
    }
    const organizationId = session.activeOrganizationId;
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
            callerId: user.id,
            confirmed: confirmAccessWarning === true,
            subject: { type: "keep_up_to_date", entityId },
          }),
      ),
    );
    if (accessWarning.type === "unconfirmed") {
      return Result.err(accessWarning.refusal);
    }
    const beside =
      destination.type === SHAREPOINT_LINK_DESTINATION.besideLinkedDocument
        ? yield* Result.await(
            safeDb(
              async (tx) =>
                await readDocumentLink(tx, {
                  workspaceId,
                  entityId: destination.entityId,
                }),
            ),
          )
        : null;
    if (
      destination.type === SHAREPOINT_LINK_DESTINATION.besideLinkedDocument &&
      beside === null
    ) {
      return Result.err(notLinkedError());
    }
    const current = yield* Result.await(
      safeDb(
        async (tx) => await readCurrentFile(tx, { workspaceId, entityId }),
      ),
    );
    if (current === null) {
      return Result.err(nothingToSaveError());
    }
    const file = yield* Result.await(
      resolveEntityVersionFile({
        safeDb,
        workspaceId,
        entityId,
        fileFieldId: current.fieldId,
        allowReadOnly: true,
      }),
    );
    const { extension } = splitSharepointFileName(file.fileName);
    if (
      splitSharepointFileName(name.name).extension.toLowerCase() !==
      extension.toLowerCase()
    ) {
      return Result.err(extensionChangedError());
    }
    const scanned = yield* Result.await(
      readEntityVersionFile(file, organizationId, request.signal),
    );
    const bytes = new Uint8Array(scanned.bytes);
    if (bytes.byteLength === 0) {
      return Result.err(nothingToSaveError());
    }
    const writer = {
      safeDb,
      organizationId,
      workspaceId,
      userId: user.id,
      recordAuditEvent,
    };
    /**
     * Saves into the chosen folder, or the one holding the other document's
     * file. Declared apart so `withSharepointGraph` infers its error lane from
     * this body rather than from the handler around it.
     */
    const saveFile = async (accessToken: AccessToken) => {
      let folder: { driveId: string; parentItemId: string };
      if (beside === null) {
        if (
          destination.type === SHAREPOINT_LINK_DESTINATION.besideLinkedDocument
        ) {
          return panic("A destination beside a document reads its link");
        }
        folder = destination;
      } else {
        const original = await getSharepointDriveItem({
          accessToken,
          driveId: beside.driveId,
          itemId: beside.itemId,
        });
        if (Result.isError(original)) {
          return Result.err(original.error);
        }
        const { kind, parentItemId } = original.value;
        if (kind !== SHAREPOINT_ITEM_KIND.file || parentItemId === null) {
          return Result.err(
            new HandlerError({
              status: 404,
              code: SHAREPOINT_REFUSAL_CODE.notFound,
              message:
                "The other document's SharePoint file is not in a folder any more",
              hint: "Choose the folder with destination type folder.",
            }),
          );
        }
        folder = { driveId: beside.driveId, parentItemId };
      }
      const saved = await createLinkedFile({
        accessToken,
        writer,
        accessWarning,
        entityId,
        version: { id: file.entityVersionId, bytes },
        destination: {
          driveId: folder.driveId,
          parentItemId: folder.parentItemId,
          fileName: name.name,
        },
        now: new Date(),
      });
      if (Result.isError(saved)) {
        return Result.err(saved.error);
      }
      // A refusal fails the Graph call, so a revoked grant marks the
      // connection for reconnect.
      return saved.value.type === CREATE_OUTCOME.refused
        ? Result.err(createRefusalError(saved.value.refusal))
        : Result.ok(saved.value);
    };
    const outcome = yield* Result.await(
      withSharepointGraph({
        capability: "files.readwrite",
        organizationId,
        userId: user.id,
        safeDb,
        recordAuditEvent,
        signal: request.signal,
        call: saveFile,
      }),
    );
    switch (outcome.type) {
      case CREATE_OUTCOME.created:
        break;
      case CREATE_OUTCOME.linked:
        return Result.err(alreadyLinkedError());
      case CREATE_OUTCOME.recovered:
        // Only a successful answer is announced for the route, yet the
        // document is linked now: open views read the link again.
        broadcastWorkspaceResourceSetUpdated(workspaceId, RESOURCE_TYPE.ENTITY);
        return Result.err(earlierSaveLinkedError());
      case CREATE_OUTCOME.busy:
      case CREATE_OUTCOME.superseded:
        return Result.err(saveRunningError());
      default:
        outcome satisfies never;
        return panic("Unhandled SharePoint create outcome");
    }
    const link = yield* Result.await(
      safeDb(
        async (tx) => await readDocumentLink(tx, { workspaceId, entityId }),
      ),
    );
    if (link === null) {
      return Result.err(notLinkedError());
    }
    return Result.ok({ link: documentLinkView(link) });
  },
);

export default createSharepointLink;

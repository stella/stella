import { Result } from "better-result";
import * as v from "valibot";

import {
  SHAREPOINT_LINK_DESTINATION,
  SHAREPOINT_REFUSAL_CODE,
  SHAREPOINT_ROOT_ITEM_ID,
  SHAREPOINT_WRITE_RUN_KIND,
} from "@stll/api-contract/sharepoint";
import { SHAREPOINT_ACCESS_WARNING_UNCONFIRMED_CODE } from "@stll/api-contract/sharepoint-access";
import {
  checkSharepointFileName,
  SHAREPOINT_FILE_NAME_MAX_LENGTH,
} from "@stll/api-contract/sharepoint-file-name";
import { workspaceAcceptsWrites } from "@stll/api-contract/workspace-status";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { confirmAccessWarningSchema } from "@/api/handlers/sharepoint/access-warning";
import {
  sharepointDriveIdSchema,
  sharepointFolderIdSchema,
} from "@/api/handlers/sharepoint/browse-input";
import { requireSharepointSync } from "@/api/handlers/sharepoint/enablement";
import { readDocumentLink } from "@/api/handlers/sharepoint/file-links";
import { notLinkedError } from "@/api/handlers/sharepoint/links/link-view";
import {
  type NewFileFolder,
  readUnsavedDocument,
} from "@/api/handlers/sharepoint/sync/save-as-new-file";
import {
  startSharepointWriteRun,
  WRITE_RUN_START_REALTIME,
} from "@/api/handlers/sharepoint/write-runs/start-run";
import {
  ACCOUNT_ACCESS,
  createSafeHandler,
  type WorkspaceHandlerConfig,
} from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import { displayNameSchema, resourceIdSchema } from "@/api/lib/custom-schema";
import {
  documentWriteRefusal,
  documentWriteRefusalHandlerError,
} from "@/api/lib/entities/authorize-document-write";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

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
      "Starts a background write of the document version's file; the answer returns no stored-file bytes.",
  },
  description:
    "Start saving a document that has no SharePoint file as a new file in a " +
    "SharePoint or OneDrive folder, with the caller's own Microsoft account, " +
    "which must have granted file write access, and keep the document up to " +
    "date with it. The file holds the version that is current at this call. A folder " +
    "that already holds the name is refused and nothing is replaced. The save " +
    "runs in the background: poll sharepoint.write-runs.get with the returned " +
    "run id until it ends. Refused while the matter is archived. When the " +
    "organization asks members to confirm who can read files from SharePoint and anyone else can open the matter, nothing is " +
    `saved and it returns ${SHAREPOINT_ACCESS_WARNING_UNCONFIRMED_CODE} ` +
    "unless confirmAccessWarning is set.",
  permissions: { workspace: ["read"], entity: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  idempotency: { type: "replay" },
  realtime: WRITE_RUN_START_REALTIME,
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
      "Inserts one queued run. Its worker records an attempt, unique per document while it is started, before the upload and inserts the link with the attempt's commit in one transaction, where the link's one-per-document index turns a concurrent import or save into sharepoint_already_linked.",
  },
} satisfies WorkspaceHandlerConfig;

type ReadFolderOptions = {
  destination: v.InferOutput<typeof destinationSchema>;
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace">;
};

/** The chosen folder, or the file whose folder takes the new one. */
const readFolder = async ({
  destination,
  safeDb,
  workspaceId,
}: ReadFolderOptions): Promise<
  Result<NewFileFolder, HandlerError | SafeDbError>
> => {
  if (destination.type === SHAREPOINT_LINK_DESTINATION.folder) {
    return Result.ok({
      type: "folder",
      driveId: destination.driveId,
      parentItemId: destination.parentItemId,
    });
  }
  const { entityId } = destination;
  const beside = await safeDb(
    async (tx) => await readDocumentLink(tx, { workspaceId, entityId }),
  );
  if (Result.isError(beside)) {
    return Result.err(beside.error);
  }
  return beside.value === null
    ? Result.err(notLinkedError())
    : Result.ok({
        type: "beside",
        driveId: beside.value.driveId,
        siblingItemId: beside.value.itemId,
      });
};

const createSharepointLink = createSafeHandler(
  config,
  async function* ({
    body: { destination, fileName, confirmAccessWarning },
    getWorkspaceAccess,
    params: { entityId },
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
    const { file } = yield* Result.await(
      readUnsavedDocument({
        safeDb,
        organizationId,
        workspaceId,
        userId: user.id,
        entityId,
        version: { type: "current" },
        fileName: name.name,
        accessWarningConfirmed: confirmAccessWarning === true,
      }),
    );
    const folder = yield* Result.await(
      readFolder({ destination, safeDb, workspaceId }),
    );
    return await startSharepointWriteRun({
      safeDb,
      organizationId,
      workspaceId,
      userId: user.id,
      entityId,
      entityVersionId: file.entityVersionId,
      write: {
        kind: SHAREPOINT_WRITE_RUN_KIND.create,
        fileName: name.name,
        folder,
        accessWarningConfirmed: confirmAccessWarning === true,
      },
    });
  },
);

export default createSharepointLink;

import { Result } from "better-result";
import * as v from "valibot";

import { RESOURCE_TYPE } from "@stll/api-contract";
import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_IMPORT_MAX_ITEMS,
} from "@stll/api-contract/sharepoint";
import { SHAREPOINT_ACCESS_WARNING_UNCONFIRMED_CODE } from "@stll/api-contract/sharepoint-access";
import { pushEach } from "@stll/collections";
import { Temporal } from "@stll/time";

import { documentVersionRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import {
  confirmAccessWarningSchema,
  sharepointAccessWarning,
} from "@/api/handlers/sharepoint/access-warning";
import {
  sharepointDriveIdSchema,
  sharepointFileIdSchema,
} from "@/api/handlers/sharepoint/browse-input";
import { requireSharepointSync } from "@/api/handlers/sharepoint/enablement";
import {
  importSharepointFile,
  type SharepointImportResult,
} from "@/api/handlers/sharepoint/import-file";
import updateSharepointLink from "@/api/handlers/sharepoint/links/update";
import { withSharepointGraph } from "@/api/handlers/sharepoint/session";
import { detached } from "@/api/lib/analytics/capture";
import {
  ACCOUNT_ACCESS,
  createSafeHandler,
  type WorkspaceHandlerConfig,
} from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { maybeStartUploadTriggeredFlows } from "@/api/lib/flows/maybe-start-upload-triggered-flows";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { hasMemberPermission } from "@/api/lib/permission-authorization";
import { EDGE_RESPONSE_LIMIT_MS } from "@/api/lib/request-time-limits";
import { broadcastOrganizationResourceSetUpdated } from "@/api/lib/resource-realtime";

const requestBody = v.strictObject({
  items: v.pipe(
    v.array(
      v.strictObject({
        driveId: sharepointDriveIdSchema,
        itemId: sharepointFileIdSchema,
      }),
    ),
    v.minLength(1),
    v.maxLength(SHAREPOINT_IMPORT_MAX_ITEMS),
    v.description(
      `Files to copy into the matter, at most ${SHAREPOINT_IMPORT_MAX_ITEMS}; folders are not imported`,
    ),
  ),
  parentId: v.optional(
    v.nullable(
      v.pipe(
        resourceIdSchema("entity"),
        v.description("Folder in the matter to put new documents in"),
      ),
    ),
  ),
  mode: v.optional(
    v.pipe(
      v.picklist(Object.values(SHAREPOINT_FILE_LINK_MODE)),
      v.description(
        "synced keeps each document up to date with its SharePoint file; " +
          "the caller becomes keeper only when the link has no current keeper " +
          "with matter access (use sharepoint.links.update with keptBy caller " +
          "to take over); snapshot (the default) copies the file once and " +
          "leaves files already kept up to date as they are",
      ),
    ),
    SHAREPOINT_FILE_LINK_MODE.snapshot,
  ),
  confirmAccessWarning: confirmAccessWarningSchema,
});

const config = {
  effect: "write",
  contract: "patch",
  contentDelivery: {
    type: "none",
    reason:
      "Copies SharePoint files into documents without returning stored-file bytes.",
  },
  description:
    "Copy SharePoint or OneDrive files (driveId and itemId from " +
    "sharepoint.drives.items.list) into a matter as documents, read with the " +
    "caller's own Microsoft account. Each file is a one-way copy: " +
    "importing it again adds a version only when its content changed in " +
    "SharePoint, otherwise it is a no-op. With mode synced, new SharePoint " +
    "versions also arrive on their own. Returns one result per file; a " +
    "failed file does not stop the others, and files the request had no " +
    "time left for come back deferred: send those again. When the " +
    "organization asks members to confirm who can read imported files and " +
    "anyone else can open the matter, imports nothing and returns " +
    `${SHAREPOINT_ACCESS_WARNING_UNCONFIRMED_CODE} unless confirmAccessWarning is set.`,
  permissions: { workspace: ["read"], entity: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  requestTimeoutMs: EDGE_RESPONSE_LIMIT_MS,
  realtime: documentVersionRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "document_processing",
    consumesServices: true,
  },
  body: requestBody,
  aggregateMutation: {
    type: "independent",
    reason:
      "Each file is written through the document create and version owners, which lock the rows they change; the file's SharePoint link is written in the same transaction, and its unique item key keeps one document per file when imports race. A repeated import converges on the stored content digest.",
  },
} satisfies WorkspaceHandlerConfig;

const endedEarly = failureSink({
  event: "sharepoint_import.ended_early",
  expected: [],
});

const uploadFlowsFailure = failureSink({
  event: "sharepoint_import.upload_flows_failed",
  expected: [],
});

const startUploadFlows = (
  args: Parameters<typeof maybeStartUploadTriggeredFlows>[0],
): void => {
  detached(
    async () =>
      maybeStartUploadTriggeredFlows(args).catch((error: unknown) => {
        observeFailure(error, {
          sink: uploadFlowsFailure,
          ctx: { workspaceId: args.workspaceId },
        });
      }),
    "sharepoint-import.maybe-start-upload-triggered-flows",
  );
};

/**
 * How long one request keeps starting files. The load balancer drops a
 * response that stays silent for 60 s, so files not started by then come
 * back `deferred` for the caller to send again; the import is idempotent, so
 * a resend converges.
 */
const SHAREPOINT_IMPORT_TIME_BUDGET_MS = 40_000;

const refKey = ({ driveId, itemId }: { driveId: string; itemId: string }) =>
  `${driveId}\u0000${itemId}`;

const importSharepointFiles = createSafeHandler(
  config,
  async function* ({
    body: { items, parentId, mode, confirmAccessWarning },
    getWorkspaceAccess,
    memberRole,
    recordAuditEvent,
    request,
    safeDb,
    scopedDb,
    session,
    user,
    workspaceId,
  }) {
    const organizationId = session.activeOrganizationId;
    if (mode === SHAREPOINT_FILE_LINK_MODE.synced) {
      yield* requireSharepointSync();
      // Asking for synced can make a document the matter holds follow its
      // file without a new version, which is what the link route does: the
      // caller needs its grant too, not only the grant to create documents.
      if (
        !hasMemberPermission(
          memberRole,
          updateSharepointLink.config.permissions,
        )
      ) {
        return Result.err(
          new HandlerError({
            status: 403,
            code: "forbidden",
            message:
              "Keeping documents up to date needs permission to change documents in this matter",
            hint: "Import with mode snapshot to copy the files once.",
          }),
        );
      }
    }
    const refs = [...new Map(items.map((ref) => [refKey(ref), ref])).values()];
    const warning = yield* Result.await(
      safeDb(async (tx) => {
        const outcome = await sharepointAccessWarning(tx, {
          organizationId,
          workspaceId,
          callerId: user.id,
          confirmed: confirmAccessWarning === true,
          subject: { type: "import", files: refs },
        });
        if (outcome.type === "confirmed") {
          await recordAuditEvent(tx, outcome.audit);
        }
        return outcome;
      }),
    );
    if (warning.type === "unconfirmed") {
      return Result.err(warning.refusal);
    }
    const workspace = await getWorkspaceAccess(workspaceId);
    const startedAtMs = Temporal.Now.instant().epochMilliseconds;

    const results = yield* Result.await(
      withSharepointGraph({
        capability: "files.read",
        organizationId,
        userId: user.id,
        safeDb,
        recordAuditEvent,
        signal: request.signal,
        call: async (graphAccess) =>
          await Result.gen(async function* () {
            const imported: SharepointImportResult[] = [];
            for (const ref of refs) {
              if (
                Temporal.Now.instant().epochMilliseconds - startedAtMs >
                SHAREPOINT_IMPORT_TIME_BUDGET_MS
              ) {
                imported.push({ ...ref, status: "deferred" });
                continue;
              }
              // db-await-in-loop: one file at a time bounds memory to a single document; the request caps files at SHAREPOINT_IMPORT_MAX_ITEMS
              const answer = await importSharepointFile({
                graphAccess,
                ref,
                target: {
                  safeDb,
                  scopedDb,
                  organizationId,
                  workspaceId,
                  workspace,
                  userId: user.id,
                  memberRole,
                  recordAuditEvent,
                  parentId: parentId ?? null,
                  mode,
                },
              });
              if (Result.isError(answer)) {
                if (imported.length === 0) {
                  return yield* answer;
                }
                // Files have already settled, and an error would not name
                // them. The rest are deferred: sent again, the first of them
                // gets this error as the answer.
                observeFailure(answer.error, {
                  sink: endedEarly,
                  ctx: { workspaceId },
                });
                pushEach(
                  imported,
                  refs
                    .slice(imported.length)
                    .map((rest) => ({ ...rest, status: "deferred" as const })),
                );
                return Result.ok(imported);
              }
              const result = answer.value;
              // Flows and the matter-list update start per document as it
              // commits: a later file that ends the import (throttling, a
              // revoked grant) must not skip them for documents already
              // created.
              if (result.status === "created") {
                startUploadFlows({
                  entityId: result.entityId,
                  fileName: result.name,
                  organizationId,
                  workspaceId,
                });
                broadcastOrganizationResourceSetUpdated(
                  organizationId,
                  RESOURCE_TYPE.WORKSPACE,
                );
              }
              imported.push(result);
            }
            return Result.ok(imported);
          }),
      }),
    );

    return Result.ok({ results });
  },
);

export default importSharepointFiles;

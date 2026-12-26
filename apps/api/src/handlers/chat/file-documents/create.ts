import { Result } from "better-result";
import * as v from "valibot";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { saveChatFileToMatter } from "@/api/handlers/chat/file-documents/save-to-matter";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  oweUploadFlows,
  uploadFlowsWork,
} from "@/api/lib/flows/upload-flows-work";
import { startOwedWork } from "@/api/lib/idempotency/owed-work";
import { consumeFilePartSaveRateLimit } from "@/api/lib/rate-limit/file-save-rate-limit";
import { broadcastOrganizationResourceSetUpdated } from "@/api/lib/resource-realtime";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

const config = {
  effect: "write",
  contract: "patch",
  contentDelivery: {
    type: "none",
    reason:
      "Copies a chat's file into a matter; it answers with ids and the matter's name.",
  },
  permissions: { chat: ["create"], entity: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  // An agent saves through `save_document`, which shares this operation.
  mcp: { type: "internal", reason: "chat_thread_ui" },
  realtime: noResourceSetUpdates(
    "The document write owner announces a new document to its matter.",
  ),
  params: v.object({
    threadId: resourceIdSchema("chatThread"),
    fileId: resourceIdSchema("userFile"),
  }),
  body: v.object({
    workspaceId: resourceIdSchema("workspace"),
    parentId: v.nullable(resourceIdSchema("entity")),
  }),
  aggregateMutation: {
    type: "independent",
    reason:
      "Copies one chat file into a matter as a new document through createEntityFromBufferOnce, which takes the matter's own locks before it writes; it changes no chat aggregate.",
  },
} satisfies HandlerConfig;

/**
 * Saves one file of a chat to a matter as a new document. A file already
 * saved there answers with that document, so a repeated request is safe.
 */
const saveChatFileDocument = createSafeRootHandler(
  config,
  async function* ({
    body: { parentId, workspaceId },
    createAuditRecorder,
    getWorkspaceAccess,
    memberRole,
    params: { fileId, threadId },
    request,
    safeDb,
    scopedDb,
    server,
    session: { activeOrganizationId: organizationId },
    user,
  }) {
    const withinRateLimit = yield* Result.await(
      Result.tryPromise(
        async () =>
          await consumeFilePartSaveRateLimit({
            request,
            server: server ?? null,
          }),
      ),
    );
    if (!withinRateLimit) {
      return Result.err(
        new HandlerError({
          status: 429,
          code: "rate_limited",
          message: "Too many saves. Try again shortly.",
        }),
      );
    }
    const workspace = yield* Result.await(
      Result.tryPromise(async () => await getWorkspaceAccess(workspaceId)),
    );
    const saved = yield* Result.await(
      saveChatFileToMatter({
        member: { organizationId, userId: user.id, role: memberRole },
        file: { id: fileId, threadId, safeDb },
        destination: {
          workspaceId,
          workspace,
          parentId,
          scopedDb,
          safeDb,
          recordAuditEvent: createAuditRecorder({ workspaceId }),
        },
        afterCreate: async (tx, { entityId, fileName }) => {
          await oweUploadFlows(tx, {
            organizationId,
            entityId,
            workspaceId,
            fileName,
          });
        },
        signal: request.signal,
      }),
    );
    if (saved.outcome === "created") {
      startOwedWork(uploadFlowsWork, { sourceId: saved.entityId });
      broadcastOrganizationResourceSetUpdated(
        organizationId,
        RESOURCE_TYPE.WORKSPACE,
      );
    }
    return Result.ok({
      fileId,
      entityId: saved.entityId,
      workspaceId,
      workspaceName: saved.workspaceName,
    });
  },
);

export default saveChatFileDocument;

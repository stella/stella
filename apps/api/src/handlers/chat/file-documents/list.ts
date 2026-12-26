import { Result } from "better-result";
import { and, desc, eq } from "drizzle-orm";
import * as v from "valibot";

import {
  chatFileDocuments,
  chatThreads,
  entities,
  userFiles,
  workspaces,
} from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import { readableChatThreadPredicate } from "@/api/lib/chat/thread-access";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { readCapped } from "@/api/lib/db/read-bounded";
import type { AssertNoExtraFields } from "@/api/lib/projection-totality";

const FILE_DOCUMENTS_MAX = 200;

/** Where one file of the chat was saved. */
type ChatFileDocument = {
  fileId: SafeId<"userFile">;
  entityId: SafeId<"entity">;
  workspaceId: SafeId<"workspace">;
  workspaceName: string;
};

const config = {
  effect: "unverified",
  contract: "patch",
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: { type: "internal", reason: "chat_thread_ui" },
  params: v.object({ threadId: resourceIdSchema("chatThread") }),
} satisfies HandlerConfig;

/**
 * Where a chat's files were saved, the last save first: only documents in matters
 * the reader can open. `partial` says older ones were left out; saving such a
 * file again answers with the document it already has, and puts it first.
 */
const listChatFileDocuments = createSafeRootHandler(
  config,
  async function* ({ params: { threadId }, safeDb, session, user }) {
    const read = yield* Result.await(
      safeDb(
        async (tx) =>
          await readCapped(
            tx
              .select({
                fileId: chatFileDocuments.userFileId,
                entityId: entities.id,
                workspaceId: workspaces.id,
                workspaceName: workspaces.name,
              })
              .from(userFiles)
              .innerJoin(chatThreads, eq(chatThreads.id, userFiles.threadId))
              .innerJoin(
                chatFileDocuments,
                eq(chatFileDocuments.userFileId, userFiles.id),
              )
              .innerJoin(
                entities,
                and(
                  eq(entities.id, chatFileDocuments.entityId),
                  eq(entities.workspaceId, chatFileDocuments.workspaceId),
                ),
              )
              .innerJoin(
                workspaces,
                eq(workspaces.id, chatFileDocuments.workspaceId),
              )
              .where(
                and(
                  eq(userFiles.threadId, threadId),
                  readableChatThreadPredicate({
                    organizationId: session.activeOrganizationId,
                    userId: user.id,
                  }),
                ),
              )
              .orderBy(
                desc(chatFileDocuments.savedAt),
                desc(chatFileDocuments.userFileId),
                desc(chatFileDocuments.workspaceId),
              ),
            FILE_DOCUMENTS_MAX,
          ),
      ),
    );
    const documents = read.type === "complete" ? read.rows : read.shown;
    return Result.ok({
      type: read.type,
      documents: documents satisfies AssertNoExtraFields<
        typeof documents,
        readonly ChatFileDocument[]
      >,
    });
  },
);

export default listChatFileDocuments;

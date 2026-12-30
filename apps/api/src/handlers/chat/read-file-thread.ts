import { Result } from "better-result";
import * as v from "valibot";

import {
  type FileThreadLookupInput,
  readFileChatThreadMapping,
  readFilePropertyId,
} from "@/api/handlers/chat/file-thread-mapping";
import {
  emptyMessagePage,
  findFieldKeyedChatThread,
  loadResolvedThreadMessagePage,
} from "@/api/handlers/chat/file-thread-shared";
import type { FileThreadMessagePage } from "@/api/handlers/chat/file-thread-shared";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { loadWebResearchMode } from "@/api/lib/web-search/load-org-keys";

/**
 * Read-only file-thread lookup, issued on every document open.
 *
 * Opening a document used to run the materializing POST sibling
 * (`resolve-file-thread.ts`): a write path (thread insert + mapping insert +
 * audit rows, 12 DB queries in the network baseline) executed just to render
 * a chat panel most opens never type into. This endpoint is the read half of
 * that split: resolve an existing thread's identity and initial message page,
 * or report that none exists (`threadId: null`) so the client mounts a local
 * draft. The POST now runs exactly once, when the first message is actually
 * sent (see `fileChatThreadOptions` / `materializeFileChatThread` on the web
 * side).
 *
 * Deliberately writes nothing: a mapping whose historical thread is hidden by
 * chat-thread RLS is reported as "no thread" here and left intact; the POST's
 * detach-and-replace branch handles it at materialization time.
 */
const readFileThreadQuerySchema = v.object({
  entityId: resourceIdSchema("entity"),
  fieldId: resourceIdSchema("field"),
});

const config = {
  effect: "unverified",
  contract: "patch",
  contentDelivery: {
    type: "none",
    reason:
      "Returns thread metadata for a file without delivering its stored bytes.",
  },
  // `chat` has no separate read permission; ["create"] is the established
  // chat-access permission every chat read endpoint declares (get-threads,
  // get-messages).
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "assistant_chat" },
  query: readFileThreadQuerySchema,
} satisfies WorkspaceHandlerConfig;

type ReadFileThreadResult = FileThreadMessagePage &
  (
    | { threadId: SafeId<"chatThread"> }
    /** No chat yet. The column lets the client keep one local draft for the
     *  file while its versions change. */
    | { threadId: null; filePropertyId: SafeId<"property"> | null }
  );

const readFileThread = createSafeHandler(
  config,
  async function* ({
    getOrgAISettings,
    query,
    safeDb,
    session,
    user,
    workspaceId,
  }) {
    const { orgAIConfig } = await getOrgAISettings();
    const input: FileThreadLookupInput = {
      entityId: query.entityId,
      fieldId: query.fieldId,
      organizationId: session.activeOrganizationId,
      userId: user.id,
      workspaceId,
    };

    const result = yield* Result.await(
      safeDb(async (tx): Promise<ReadFileThreadResult> => {
        const webResearch = await loadWebResearchMode(tx, input.organizationId);

        const mapping = await readFileChatThreadMapping(tx, input);
        const thread =
          mapping?.thread ?? (await findFieldKeyedChatThread(tx, input));

        if (!thread) {
          return {
            threadId: null,
            filePropertyId: await readFilePropertyId(tx, input),
            ...emptyMessagePage(webResearch !== "none"),
          };
        }

        const messagePage = await loadResolvedThreadMessagePage({
          tx,
          thread,
          userId: input.userId,
          organizationId: input.organizationId,
          orgAIConfig,
          webResearch,
        });

        return { threadId: thread.id, ...messagePage };
      }),
    );

    return Result.ok(result);
  },
);

export default readFileThread;

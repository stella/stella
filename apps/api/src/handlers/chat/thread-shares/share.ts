import { Result } from "better-result";
import * as v from "valibot";

import { chatThreadsChangedRealtimeEvent } from "@stll/api-contract";
import { CHAT_THREAD_SHARE_REFUSAL_CODE } from "@stll/api-contract/chat-thread-shares";

import { abortableTx, abortTransaction } from "@/api/db/safe-db";
import { shareThreadWithMemberOnTx } from "@/api/handlers/chat/thread-shares/share-on-tx";
import {
  lockOwnedThreadOnTx,
  participantRoleSchema,
  refuseCoworkOnComputerOnTx,
  refuseFirstShareWhileTurnRunsOnTx,
  threadParams,
} from "@/api/handlers/chat/thread-shares/shared";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { chatSharedWork } from "@/api/lib/chat/comment-notifications";
import { userIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { oweWork, startOwedWork } from "@/api/lib/idempotency/owed-work";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { broadcastToUser } from "@/api/lib/sse";

const config = {
  effect: "write",
  contract: "patch",
  permissions: { chat: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "chat_thread_ui" },
  params: threadParams,
  body: v.object({ userId: userIdSchema, role: participantRoleSchema }),
  aggregateMutation: { type: "aggregate", aggregates: ["chatThread"] },
  realtime: noResourceSetUpdates(
    "Per-person chat lists: the colleague's devices learn of the share from the chat-threads.changed user event this handler sends.",
  ),
} satisfies HandlerConfig;

/**
 * Share one of the caller's own chat threads with a named colleague. The
 * colleague must be a member of the thread's organization and able to open
 * the thread's matter and every matter whose content the thread holds, so
 * the share never shows anyone material they could not open themselves.
 */
const shareChatThread = createSafeRootHandler(
  config,
  async function* ({
    body: { userId: requestedUserId, role },
    params: { threadId },
    recordAuditEvent,
    safeDb,
    session,
    user,
  }) {
    const organizationId = session.activeOrganizationId;
    const inviteeId = brandPersistedUserId(requestedUserId);
    const shared = yield* Result.await(
      abortableTx(safeDb, async (tx) => {
        const owned = await lockOwnedThreadOnTx({
          tx,
          threadId,
          organizationId,
          userId: user.id,
        });
        refuseCoworkOnComputerOnTx(owned, role);
        await refuseFirstShareWhileTurnRunsOnTx({ threadId, tx });
        const added = await shareThreadWithMemberOnTx({
          tx,
          owned,
          threadId,
          organizationId,
          ownerId: user.id,
          inviteeId,
          role,
          recordAuditEvent,
        });
        if (added.type === "already-shared") {
          abortTransaction(
            new HandlerError({
              status: 409,
              code: CHAT_THREAD_SHARE_REFUSAL_CODE.alreadyParticipant,
              message: "This chat is already shared with this person.",
            }),
          );
        }
        await oweWork(tx, {
          kind: "chat_shared",
          sourceId: added.share.id,
          organizationId,
          payload: { shareId: added.share.id },
        });
        return added.share;
      }),
    );

    startOwedWork(chatSharedWork, { sourceId: shared.id });
    // After the commit, so the colleague's devices re-read their list.
    broadcastToUser(
      inviteeId,
      organizationId,
      chatThreadsChangedRealtimeEvent(),
    );
    return Result.ok({
      userId: inviteeId,
      role: shared.role,
      createdAt: shared.createdAt.toISOString(),
    });
  },
);

export default shareChatThread;

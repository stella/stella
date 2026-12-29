import { Result } from "better-result";
import * as v from "valibot";

import {
  CHAT_RUN_TARGET_KIND,
  chatRunPlaceOf,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import {
  type ChatSendRequest,
  type QueuedChatSend,
  queuedChatSendSchema,
} from "@/api/handlers/chat/chat-schema";
import {
  routeLocalRun,
  routeWaitsForComputer,
} from "@/api/handlers/chat/local-run-route";
import type { QueuedSendAnswer } from "@/api/handlers/chat/queue/chat-queue-store";
import { storeQueuedSend } from "@/api/handlers/chat/queue/store-queued-send";
import type { ChatSendLifecycle } from "@/api/handlers/chat/send-message";
import type { SendThreadSettings } from "@/api/handlers/chat/send-thread-settings";
import type { PersistableChatMessage } from "@/api/handlers/chat/types";
import type { UploadedChatFile } from "@/api/handlers/chat/upload-files";
import { status } from "@/api/http/status";
import type { HttpStatusResponse } from "@/api/http/status";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import type { DesktopRunnerControl } from "@/api/lib/desktop-runner/control";
import type { HandlerError } from "@/api/lib/errors/tagged-errors";

type HoldSendWhileComputerAwayOptions = {
  /** The send as the member made it, which is what waits: the place it was
   *  shown, and a target only if it named one. */
  body: ChatSendRequest;
  control: DesktopRunnerControl;
  lifecycle: Pick<
    ChatSendLifecycle,
    "releaseSideEffects" | "trackUploadedFiles"
  >;
  /** The turn's run on the computer, or undefined when it does not run there. */
  localRun: object | undefined;
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  /** Where the turn would run now: it decides whether to wait. Only its place
   *  is kept with the message, not its model or level. */
  runTarget: ChatRunTarget;
  safeDb: SafeDb;
  /** What the server sends by itself; it waits in the queue already. */
  serverStartedTurn: object | undefined;
  threadSettings: SendThreadSettings;
  uploadedFiles: readonly UploadedChatFile[];
  uploadedMessage: PersistableChatMessage;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
};

/**
 * The send as it is queued, or null for one the queue does not take: an edit,
 * a regeneration, an answer. The queue's schema names what those carry.
 */
const queuedSendOf = (
  {
    threadId: _threadId,
    expectedThread: _expectedThread,
    runId: _runId,
    ...body
  }: ChatSendRequest,
  { parts }: PersistableChatMessage,
): QueuedChatSend | null => {
  const parsed = v.safeParse(queuedChatSendSchema, {
    ...body,
    message: { ...body.message, parts },
  });
  return parsed.success ? parsed.output : null;
};

/**
 * Keep a member's new message in the thread's queue while none of their
 * computers can take it: it is sent by itself once one connects. Answers the
 * `202` that says so, or null when the turn goes on as asked.
 */
export const holdSendWhileComputerAway = async ({
  body,
  control,
  lifecycle,
  localRun,
  organizationId,
  recordAuditEvent,
  runTarget,
  safeDb,
  serverStartedTurn,
  threadSettings,
  uploadedFiles,
  uploadedMessage,
  userId,
  workspaceId,
}: HoldSendWhileComputerAwayOptions): Promise<
  Result<
    HttpStatusResponse<202, QueuedSendAnswer> | null,
    HandlerError<403 | 404 | 409> | SafeDbError
  >
> => {
  if (
    localRun === undefined ||
    serverStartedTurn !== undefined ||
    runTarget.kind !== CHAT_RUN_TARGET_KIND.local
  ) {
    return Result.ok(null);
  }
  const send = queuedSendOf(body, uploadedMessage);
  if (send === null) {
    return Result.ok(null);
  }
  const route = await routeLocalRun({
    control,
    owner: { organizationId, userId },
    target: runTarget,
  });
  // A failed look-up is the turn's to report.
  if (Result.isError(route) || !routeWaitsForComputer(route.value)) {
    return Result.ok(null);
  }
  // The queue owns the files from here, and deletes them if it keeps no
  // message; a thread created for a refused send is still the send's to undo.
  lifecycle.trackUploadedFiles([]);
  const stored = await storeQueuedSend({
    heldSend: { place: chatRunPlaceOf(runTarget), threadSettings },
    organizationId,
    recordAuditEvent,
    safeDb,
    send,
    threadId: body.threadId,
    uploadedFiles,
    userId,
    workspaceId,
  });
  if (Result.isError(stored)) {
    return Result.err(stored.error);
  }
  lifecycle.releaseSideEffects();
  return Result.ok(status(202, { queued: true, ...stored.value }));
};

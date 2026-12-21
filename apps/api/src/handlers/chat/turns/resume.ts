import { toServerSentEventsResponse } from "@tanstack/ai";
import { Result, UnhandledException } from "better-result";
import { and, eq } from "drizzle-orm";

import {
  chatTurnJoin,
  chatTurnProbe,
} from "@stll/api-contract/chat-turn-replay";
import type { ChatTurnResumeProbe } from "@stll/chat/resume-contract";

import type { SafeDb } from "@/api/db/safe-db-types";
import {
  chatMessages,
  chatRunLogs,
  chatThreads,
  chatTurns,
} from "@/api/db/schema";
import { chatMessageFromPersisted } from "@/api/handlers/chat/chat-message-parts";
import {
  assertChatThreadScopeMatches,
  resolveChatScope,
} from "@/api/handlers/chat/chat-scope";
import { CHAT_TURN_PERMISSIONS } from "@/api/handlers/chat/chat-turn-state";
import { loadSkillLawNotices } from "@/api/handlers/chat/skill-law-notices";
import { readableChatThreadPredicate } from "@/api/handlers/chat/thread-shares/access";
import { readerRunReplay } from "@/api/handlers/chat/thread-shares/reader-view";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type {
  HandlerConfig,
  SafeHandlerGenerator,
} from "@/api/lib/api-handlers";
import { createAuthDatabases } from "@/api/lib/auth";
import type { SafeId } from "@/api/lib/branded-types";
import {
  ChatRunLogOffsetBeyondTailError,
  createChatRunLogReplay,
} from "@/api/lib/chat/run-log";
import { CHAT_TURN_LOG_IS_LIVE } from "@/api/lib/chat/turn-status";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  memberSessionStreamBinding,
  type SseStreamGrant,
  withSseHeartbeat,
} from "@/api/lib/sse";

const config = {
  effect: "read",
  contract: "patch",
  contentDelivery: {
    type: "none",
    reason:
      "Replays chat events and native approval state, not stored-file grants.",
  },
  description:
    "Rejoin a running turn in a chat thread you own or that is shared with you, or load its stored transcript when the turn or its delivery log has ended. A reader the thread is shared with follows the answer as it forms, without the owner's approval prompts or session state, and their stream ends once they can no longer read the thread.",
  permissions: CHAT_TURN_PERMISSIONS,
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: { type: "internal", reason: "realtime_stream" },
  params: chatTurnProbe.params,
  query: chatTurnProbe.query,
} satisfies HandlerConfig;

type ResumeHandler<T extends Response | ChatTurnResumeProbe> = Parameters<
  typeof createSafeRootHandler<typeof config, T | ChatTurnResumeProbe>
>[1];

type ChatThreadReader = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

type ResumeDependencies = {
  /**
   * A database scoped to the reader's live access alone, for the checks that
   * keep a reader's stream open. The request's own handle keeps the matters
   * it validated authorized, so it would still pass once they are gone.
   */
  liveReaderDb: (reader: ChatThreadReader) => SafeDb;
};

const DEFAULT_RESUME_DEPENDENCIES: ResumeDependencies = {
  liveReaderDb: (reader) =>
    createAuthDatabases({ ...reader, serverValidatedWorkspaceIds: [] }).safeDb,
};

/**
 * Whether the reader may still read the thread, under their live access: a
 * share removed, a contributing matter lost or the thread deleted answers
 * false. A failed read is an error, so the stream waits for the next check.
 */
const readerStillReads =
  (
    db: SafeDb,
    reader: ChatThreadReader,
    threadId: SafeId<"chatThread">,
  ): SseStreamGrant["holds"] =>
  async () => {
    const read = await db(
      async (tx) =>
        await tx
          .select({ id: chatThreads.id })
          .from(chatThreads)
          .where(
            and(
              eq(chatThreads.id, threadId),
              readableChatThreadPredicate(reader),
            ),
          )
          .limit(1),
    );
    return Result.isError(read)
      ? Result.err(read.error)
      : Result.ok(read.value.length === 1);
  };

const createResumeHandler = <T extends Response | ChatTurnResumeProbe>(
  deliver: (
    running: Extract<ChatTurnResumeProbe, { type: "running" }>,
    open: () => SafeHandlerGenerator<Response | ChatTurnResumeProbe>,
  ) => Result<T, never> | SafeHandlerGenerator<T>,
  { liveReaderDb }: ResumeDependencies,
) => {
  const handler: ResumeHandler<T> = async function* ({
    getWorkspaceAccess,
    params: { threadId, turnId },
    query: { workspaceId, lastEventId, runId },
    request,
    safeDb,
    scopedDb,
    memberRole,
    session,
    user,
  }): SafeHandlerGenerator<T | ChatTurnResumeProbe> {
    const scope = yield* resolveChatScope({
      admitted: "active-or-archived",
      getWorkspaceAccess,
      workspaceId,
    });
    const reader = {
      organizationId: session.activeOrganizationId,
      userId: user.id,
    };
    const record = yield* Result.await(
      safeDb(async (tx) => {
        const [storedTurn] = await tx
          .select({
            senderUserId: chatTurns.userId,
            ownerUserId: chatThreads.userId,
            workspaceId: chatThreads.workspaceId,
            runId: chatTurns.runId,
            status: chatTurns.status,
            closedAt: chatRunLogs.closedAt,
            messageId: chatMessages.id,
            messageContent: chatMessages.content,
            messageRole: chatMessages.role,
          })
          .from(chatTurns)
          .innerJoin(
            chatThreads,
            and(
              eq(chatThreads.id, chatTurns.threadId),
              // The thread's owner, or a reader one of its shares covers.
              readableChatThreadPredicate(reader),
            ),
          )
          .leftJoin(
            chatMessages,
            and(
              eq(chatMessages.id, chatTurns.assistantMessageId),
              eq(chatMessages.threadId, threadId),
            ),
          )
          .leftJoin(
            chatRunLogs,
            and(
              eq(chatRunLogs.organizationId, session.activeOrganizationId),
              eq(chatRunLogs.runId, chatTurns.runId),
            ),
          )
          .where(
            and(
              eq(chatTurns.id, turnId),
              eq(chatTurns.threadId, threadId),
              eq(chatTurns.organizationId, session.activeOrganizationId),
            ),
          )
          .limit(1);
        return storedTurn;
      }),
    );
    if (record === undefined) {
      return Result.err(
        new HandlerError({ status: 404, message: "Chat turn not found" }),
      );
    }
    yield* assertChatThreadScopeMatches({
      persistedWorkspaceId: record.workspaceId,
      scope,
    });
    // A reader follows the answer; what the turn's sender resumes or answers
    // (pending approvals, sender-only events) stays theirs: the owner too
    // follows a co-worker's turn as a reader.
    const readerView = record.senderUserId !== user.id;
    if (
      record.status === "accepted" ||
      (record.status === "running" && record.runId === null)
    ) {
      return Result.ok({
        type: "preparing",
        turnId,
      } as const satisfies ChatTurnResumeProbe);
    }
    const resumeSnapshot =
      !readerView &&
      record.status === "awaiting-user" &&
      record.messageId !== null &&
      record.messageContent !== null &&
      record.messageRole !== null
        ? chatMessageFromPersisted({
            id: record.messageId,
            content: record.messageContent,
            role: record.messageRole,
          }).metadata?.resumeSnapshot
        : undefined;
    if (
      !CHAT_TURN_LOG_IS_LIVE[record.status] ||
      record.runId === null ||
      record.closedAt !== null ||
      (runId !== undefined && runId !== record.runId)
    ) {
      return Result.ok({
        type: "transcript",
        turnId,
        ...(resumeSnapshot === undefined ? {} : { resumeSnapshot }),
      } as const satisfies ChatTurnResumeProbe);
    }
    const runningRunId = record.runId;
    const delivery = deliver(
      { type: "running", turnId, runId: runningRunId },
      async function* () {
        const resumeOffset =
          request.headers.get("Last-Event-ID") ?? lastEventId ?? "-1";
        if (!/^(-1|now|[1-9][0-9]{0,18})$/u.test(resumeOffset)) {
          return Result.err(
            new HandlerError({
              status: 400,
              message: "Invalid chat run log offset",
            }),
          );
        }
        const replay = yield* Result.await(
          Result.tryPromise({
            try: async () =>
              await createChatRunLogReplay({
                db: scopedDb,
                organizationId: session.activeOrganizationId,
                runId: runningRunId,
                resumeOffset,
                waitForStart: true,
              }),
            // A cursor this run never issued is a request error, like a
            // malformed one; anything else stays an unhandled failure.
            catch: (cause) =>
              ChatRunLogOffsetBeyondTailError.is(cause)
                ? new HandlerError({ status: 400, message: cause.message })
                : new UnhandledException({ cause }),
          }),
        );
        if (replay === null) {
          return Result.ok({
            type: "transcript",
            turnId,
          } as const satisfies ChatTurnResumeProbe);
        }
        const source = (async function* () {
          // Rejoin reads the existing durable producer; this viewer emits nothing.
        })();
        return Result.ok(
          withSseHeartbeat(
            toServerSentEventsResponse(source, {
              durability: {
                adapter: readerView
                  ? readerRunReplay(
                      replay,
                      async (signalIds) =>
                        await loadSkillLawNotices({
                          scopedDb,
                          organizationId: session.activeOrganizationId,
                          memberRole,
                          signalIds,
                        }),
                    )
                  : replay,
              },
              abortController: new AbortController(),
            }),
            memberSessionStreamBinding({ session, user }),
            // Anyone who follows it through a share, a co-worker on their own
            // turn too, keeps the stream only while they still read the thread.
            record.ownerUserId === user.id
              ? null
              : {
                  holds: readerStillReads(
                    liveReaderDb(reader),
                    reader,
                    threadId,
                  ),
                },
          ),
        );
      },
    );
    return "next" in delivery ? yield* delivery : delivery;
  };
  return handler;
};

/** The rejoin probe and stream, with their dependencies (tests pass their own). */
const createChatTurnResume = (
  dependencies: ResumeDependencies = DEFAULT_RESUME_DEPENDENCIES,
) => ({
  probe: createSafeRootHandler(
    config,
    createResumeHandler((running) => Result.ok(running), dependencies),
  ),
  join: createSafeRootHandler(
    { ...config, responseMediaType: chatTurnJoin.responseMediaType },
    createResumeHandler((_running, open) => open(), dependencies),
  ),
});

const resume = createChatTurnResume();
export const probeChatTurn = resume.probe;
export const joinChatTurn = resume.join;

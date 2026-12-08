import { EventType } from "@tanstack/ai";
import type { RunAgentResumeItem } from "@tanstack/ai";
import { Result } from "better-result";

import {
  CHAT_INTERRUPTS_COMMITTED_HEADER,
  formatCommittedInterruptsHeader,
  INTERRUPTS_COMMITTED_EVENT,
} from "@stll/api-contract";
import type { ChatMemberWait } from "@stll/api-contract/chat-member-wait";
import { Temporal } from "@stll/time";

import type { SafeDb } from "@/api/db/safe-db-types";
import { persistTerminalAssistantTurn } from "@/api/handlers/chat/chat-message-persistence";
import type { PersistMessageProps } from "@/api/handlers/chat/chat-message-persistence";
import type { ChatTurnExecution } from "@/api/handlers/chat/chat-turn-persistence";
import type { PersistableChatMessage } from "@/api/handlers/chat/types";
import type { ResponseHeaders } from "@/api/http/context";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import type { PublicStreamChunk } from "@/api/lib/chat/tanstack-chat-runtime";

/**
 * Whether the server keeps the answers a continuation resumed with, and the
 * one place that tells the page. Accepting the turn stores them
 * (`persistClaimedReplayMessage`, then `ChatSendLifecycle.claimTurn`), and
 * only a return to the awaiting checkpoint (`restoreAwaitingCheckpoint`)
 * takes them back. While they are kept, every answer to the request names
 * them: the response headers carry them, which the route adds to a refusal
 * as to any other answer (`toResponse`), and a stream opens production with
 * `INTERRUPTS_COMMITTED_EVENT`. The page then keeps those answers when the
 * continuation fails, as a reload shows them, and puts back every other.
 */
export class ResumedAnswers {
  readonly #headers: ResponseHeaders;
  readonly #interruptIds: readonly string[];
  #kept = false;

  constructor({
    headers,
    resume,
  }: {
    /** The response headers of the request that sent the answers. */
    headers: ResponseHeaders;
    resume: readonly RunAgentResumeItem[] | undefined;
  }) {
    this.#headers = headers;
    this.#interruptIds = (resume ?? []).map(({ interruptId }) => interruptId);
  }

  /** Accepting the turn stored the answers. */
  kept(): void {
    if (this.#interruptIds.length === 0) {
      return;
    }
    this.#kept = true;
    this.#headers[CHAT_INTERRUPTS_COMMITTED_HEADER] =
      formatCommittedInterruptsHeader(this.#interruptIds);
  }

  /** The turn awaits its interaction again: no answer is kept. */
  private restored(): void {
    this.#kept = false;
    Reflect.deleteProperty(this.#headers, CHAT_INTERRUPTS_COMMITTED_HEADER);
  }

  /** The event a continuation's stream opens production with, if any. */
  committedChunk(): PublicStreamChunk | null {
    return this.#kept
      ? {
          type: EventType.CUSTOM,
          name: INTERRUPTS_COMMITTED_EVENT,
          value: { interruptIds: [...this.#interruptIds] },
          timestamp: Temporal.Now.instant().epochMilliseconds,
        }
      : null;
  }

  /**
   * Store `checkpoint`, the turn as it awaited `interaction` before this
   * continuation, as the turn's outcome. Once it is stored the answers are
   * no longer kept; a write that fails leaves them so.
   */
  static async restoreAwaitingCheckpoint(
    answers: ResumedAnswers,
    {
      checkpoint,
      interaction,
      owner,
    }: {
      checkpoint: PersistableChatMessage;
      interaction: ChatMemberWait;
      owner: {
        execution: ChatTurnExecution;
        indexThread: PersistMessageProps["indexThread"];
        recordAuditEvent: AuditRecorder;
        safeDb: SafeDb;
        threadId: SafeId<"chatThread">;
        userId: SafeId<"user">;
        workspaceId: SafeId<"workspace"> | null;
      };
    },
  ): ReturnType<typeof persistTerminalAssistantTurn> {
    const restored = await persistTerminalAssistantTurn({
      indexThread: owner.indexThread,
      execution: owner.execution,
      outcome: { type: "awaiting-user", interaction },
      owningAssistantMessage: checkpoint,
      recordAuditEvent: owner.recordAuditEvent,
      safeDb: owner.safeDb,
      threadId: owner.threadId,
      userId: owner.userId,
      workspaceId: owner.workspaceId,
    });
    if (Result.isOk(restored)) {
      answers.restored();
    }
    return restored;
  }
}

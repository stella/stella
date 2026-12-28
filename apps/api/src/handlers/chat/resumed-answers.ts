import { EventType } from "@tanstack/ai";
import { Result } from "better-result";

import type { ChatMemberWait } from "@stll/api-contract/chat-member-wait";
import {
  CHAT_RESPONSE_HEADER,
  formatCommittedInterruptsHeader,
  INTERRUPTS_COMMITTED_EVENT,
} from "@stll/api-contract/chat-response-headers";
import { Temporal } from "@stll/time";

import type { SafeDb } from "@/api/db/safe-db-types";
import { persistRestoredAwaitingTurn } from "@/api/handlers/chat/chat-message-persistence";
import type {
  PersistMessageProps,
  StoredContinuationAnswers,
} from "@/api/handlers/chat/chat-message-persistence";
import type { ChatTurnExecution } from "@/api/handlers/chat/chat-turn-persistence";
import type { UnstartedApprovals } from "@/api/handlers/chat/chat-turn-settlement";
import type { PersistableChatMessage } from "@/api/handlers/chat/types";
import type { ResponseHeaders } from "@/api/http/context";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import type { PublicStreamChunk } from "@/api/lib/chat/tanstack-chat-runtime";

/**
 * A continuation's return to the checkpoint it resumed: the turn awaits
 * `interaction` on `checkpoint` again. Only `ResumedAnswers` makes one, and
 * only a restore stores a turn as awaiting its member again
 * (`persistRestoredAwaitingTurn`), so no restore leaves the page believing
 * its answers are kept.
 */
class CheckpointRestore {
  readonly checkpoint: PersistableChatMessage;
  readonly interaction: ChatMemberWait;

  constructor(checkpoint: PersistableChatMessage, interaction: ChatMemberWait) {
    this.checkpoint = checkpoint;
    this.interaction = interaction;
  }
}

export type { CheckpointRestore };

/**
 * Whether the server keeps the answers a continuation resumed with, and the
 * one place that tells the page. Accepting the turn stores them
 * (`persistClaimedReplayMessage`, whose proof `ChatSendLifecycle.claimTurn`
 * hands to `kept`), and only a return to the awaiting checkpoint
 * (`restoreAwaitingCheckpoint`) takes them back. While they are kept, every answer to the request names
 * them: the response headers carry them, which the route adds to a refusal
 * as to any other answer (`toResponse`), and a stream opens production with
 * `INTERRUPTS_COMMITTED_EVENT`. The page then keeps those answers when the
 * continuation fails, as a reload shows them, and puts back every other.
 */
export class ResumedAnswers {
  readonly #headers: ResponseHeaders;
  #kept: readonly string[] = [];

  constructor({
    headers,
  }: {
    /** The response headers of the request that sent the answers. */
    headers: ResponseHeaders;
  }) {
    this.#headers = headers;
  }

  /** Accepting the continuation stored the answers `stored` names. */
  kept(stored: StoredContinuationAnswers): void {
    this.#kept = stored.interruptIds;
    if (this.#kept.length > 0) {
      this.#headers[CHAT_RESPONSE_HEADER.interruptsCommitted] =
        formatCommittedInterruptsHeader(this.#kept);
    }
  }

  /**
   * The approvals among the kept answers, whose calls none started while the
   * turn's production has not begun: what a settlement before production
   * stores as never run.
   */
  unstarted(): UnstartedApprovals {
    return new Set(this.#kept);
  }

  /** The turn awaits its interaction again: no answer is kept. */
  private restored(): void {
    this.#kept = [];
    Reflect.deleteProperty(
      this.#headers,
      CHAT_RESPONSE_HEADER.interruptsCommitted,
    );
  }

  /** The event a continuation's stream opens production with, if any. */
  committedChunk(): PublicStreamChunk | null {
    return this.#kept.length > 0
      ? {
          type: EventType.CUSTOM,
          name: INTERRUPTS_COMMITTED_EVENT,
          value: { interruptIds: [...this.#kept] },
          timestamp: Temporal.Now.instant().epochMilliseconds,
        }
      : null;
  }

  /**
   * Store `checkpoint`, the turn as it awaited `interaction` before this
   * continuation, as the turn's outcome. Once it is stored the answers are
   * no longer kept. A write that fails, or that another owner's settlement
   * fenced out (not owned), restored nothing: the stored message still holds
   * the answers, so they stay kept.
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
        flushSearchRepairs: PersistMessageProps["flushSearchRepairs"];
        recordAuditEvent: AuditRecorder;
        safeDb: SafeDb;
        threadId: SafeId<"chatThread">;
        userId: SafeId<"user">;
        workspaceId: SafeId<"workspace"> | null;
      };
    },
  ): ReturnType<typeof persistRestoredAwaitingTurn> {
    const restored = await persistRestoredAwaitingTurn(
      new CheckpointRestore(checkpoint, interaction),
      {
        flushSearchRepairs: owner.flushSearchRepairs,
        execution: owner.execution,
        recordAuditEvent: owner.recordAuditEvent,
        safeDb: owner.safeDb,
        threadId: owner.threadId,
        userId: owner.userId,
        workspaceId: owner.workspaceId,
      },
    );
    if (Result.isOk(restored)) {
      answers.restored();
    }
    return restored;
  }
}

import { panic, Result } from "better-result";

import {
  CHAT_LOCAL_RUN_DOCUMENT_CALL_ANSWER_MS,
  CHAT_LOCAL_RUN_DOCUMENT_CALL_CLAIM_MS,
  type ChatLocalRunDocument,
} from "@stll/api-contract/chat-local-run-document-call";
import { Temporal } from "@stll/time";

import type { SafeDbError } from "@/api/db/safe-db-types";
import type { DesktopRunnerControl } from "@/api/lib/desktop-runner/control";
import type {
  DocumentCallView,
  PlacedSuggestions,
} from "@/api/lib/desktop-runner/document-calls";
import type { DesktopRunnerRunBell } from "@/api/lib/desktop-runner/doorbell";
import type { RunOwner } from "@/api/lib/desktop-runner/store";
import type { DatabaseError } from "@/api/lib/errors/tagged-errors";

type AnsweredCall = Extract<DocumentCallView, { type: "answered" }>;

type DocumentCallOutcome =
  | AnsweredCall
  | Extract<DocumentCallView, { type: "closed" }>
  /** A page took it and has not said how it went. */
  | { type: "unconfirmed" }
  | { type: "run_unavailable" | "limit_reached" };

type RequestOptions = {
  toolName: string;
  args: Record<string, unknown>;
  /**
   * Whether the same change, made before, is done with: the member decided on
   * every suggestion it placed, or it placed none. Only then is it made anew.
   */
  allDecided: (
    earlier: AnsweredCall,
  ) => Promise<Result<boolean, DatabaseError | SafeDbError>>;
  /**
   * Whether the page that claimed the same change at `claimedAt`, and never
   * answered, may have stored any of it. Only when it stored nothing is the
   * change made anew.
   */
  mayBeStored: (
    claimedAt: Date,
  ) => Promise<Result<boolean, DatabaseError | SafeDbError>>;
  signal: AbortSignal;
};

/** A run's changes to its open document, as its MCP session makes them. */
export type RunDocumentCalls = {
  readDocument: () => Promise<
    Result<ChatLocalRunDocument | null, DatabaseError>
  >;
  /** The run's chat and what its answered calls placed there. */
  readPlaced: () => Promise<Result<PlacedSuggestions, DatabaseError>>;
  request: (
    options: RequestOptions,
  ) => Promise<Result<DocumentCallOutcome, DatabaseError | SafeDbError>>;
};

type RunDocumentCallsOptions = {
  control: Pick<
    DesktopRunnerControl,
    | "closeLeftBehindDocumentCall"
    | "closeUnclaimedDocumentCall"
    | "openDocumentCall"
    | "readDocumentCall"
    | "readPlacedSuggestions"
    | "readRunDocument"
  >;
  runBell: DesktopRunnerRunBell;
  owner: RunOwner;
  runId: string;
  nowMs?: () => number;
  /** How long a wait goes without a ring before the call is read again. */
  pollMs?: number;
  claimMs?: number;
  answerMs?: number;
};

const DEFAULT_POLL_MS = 1000;

export const createRunDocumentCalls = ({
  control,
  runBell,
  owner,
  runId,
  nowMs = () => Temporal.Now.instant().epochMilliseconds,
  pollMs = DEFAULT_POLL_MS,
  claimMs = CHAT_LOCAL_RUN_DOCUMENT_CALL_CLAIM_MS,
  answerMs = CHAT_LOCAL_RUN_DOCUMENT_CALL_ANSWER_MS,
}: RunDocumentCallsOptions): RunDocumentCalls => {
  const readDocument = async () =>
    await control.readRunDocument({ owner, runId });

  /**
   * Follow a call to its end or its deadline: `claimMs` for a page to take
   * it, then `answerMs` for that page's answer.
   */
  const settle = async (
    callId: string,
    signal: AbortSignal,
  ): Promise<Result<DocumentCallOutcome, DatabaseError>> => {
    const listener = runBell.listen(runId);
    try {
      let deadline = nowMs() + claimMs;
      let claimSeen = false;
      for (;;) {
        const read = await control.readDocumentCall({ owner, runId, callId });
        if (read.isErr()) {
          return Result.err(read.error);
        }
        const call = read.value ?? panic("A run's own call is not stored");
        if (call.type === "answered") {
          return Result.ok(call);
        }
        if (call.type === "closed") {
          // No page takes a call of a run that was told to stop, so where the
          // document is open is not what ended it.
          const document = await readDocument();
          return document.map((bound) =>
            bound === null ? { type: "run_unavailable" } : call,
          );
        }
        if (call.type === "claimed" && !claimSeen) {
          claimSeen = true;
          deadline = nowMs() + answerMs;
        }
        const leftMs = deadline - nowMs();
        if (leftMs <= 0 || signal.aborted) {
          if (call.type === "claimed") {
            return Result.ok({ type: "unconfirmed" });
          }
          // Closed before it is answered as unclaimed, so no page can take it
          // afterwards; one that took it just now is read again above.
          const closed = await control.closeUnclaimedDocumentCall(callId);
          if (closed.isErr()) {
            return Result.err(closed.error);
          }
          continue;
        }
        await listener.wait({ timeoutMs: Math.min(leftMs, pollMs), signal });
      }
    } finally {
      listener.close();
    }
  };

  return {
    readDocument,
    readPlaced: async () =>
      await control.readPlacedSuggestions({ owner, runId }),
    request: async ({ toolName, args, allDecided, mayBeStored, signal }) => {
      let decidedCallId: string | null = null;
      for (;;) {
        const opened = await control.openDocumentCall({
          owner,
          runId,
          toolName,
          args,
          decidedCallId,
        });
        if (opened.isErr()) {
          return Result.err(opened.error);
        }
        const call = opened.value;
        switch (call.type) {
          case "no_document":
            return Result.ok({ type: "run_unavailable" });
          case "limit_reached":
            return Result.ok({ type: "limit_reached" });
          case "opened":
          case "joined":
            runBell.ring(runId);
            return await settle(call.callId, signal);
          case "left_behind": {
            const stored = await mayBeStored(call.claimedAt);
            if (stored.isErr()) {
              return Result.err(stored.error);
            }
            if (stored.value) {
              return Result.ok({ type: "unconfirmed" });
            }
            const closed = await control.closeLeftBehindDocumentCall(
              call.callId,
            );
            if (closed.isErr()) {
              return Result.err(closed.error);
            }
            break;
          }
          case "answered": {
            const { callId } = call;
            const read = await control.readDocumentCall({
              owner,
              runId,
              callId,
            });
            if (read.isErr()) {
              return Result.err(read.error);
            }
            const earlier = read.value;
            if (earlier?.type !== "answered") {
              return panic("An answered call is stored without its answer");
            }
            const decided = await allDecided(earlier);
            if (decided.isErr()) {
              return Result.err(decided.error);
            }
            if (!decided.value) {
              return Result.ok(earlier);
            }
            decidedCallId = callId;
            break;
          }
          default:
            call satisfies never;
            return panic("Unhandled document call");
        }
      }
    },
  };
};

/** What the tool list of a run not started yet will be bound to. */
export const plannedRunDocument = (
  document: ChatLocalRunDocument | null,
): RunDocumentCalls => ({
  readDocument: async () => await Promise.resolve(Result.ok(document)),
  readPlaced: async () =>
    await Promise.resolve(Result.ok({ threadId: null, suggestionIds: [] })),
  request: async () =>
    await Promise.resolve(Result.ok({ type: "run_unavailable" })),
});

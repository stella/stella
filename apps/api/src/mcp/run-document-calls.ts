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
  OpenedDocumentCall,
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

  type FollowOptions = {
    callId: string;
    listener: ReturnType<DesktopRunnerRunBell["listen"]>;
    signal: AbortSignal;
    /** How long the call may stay in `state`. */
    forMs: number;
    state: "open" | "claimed";
  };

  /**
   * The call once it left `state`, its time ran out or the request is gone. A
   * call is deleted with its run (a deleted chat, a member who left), also
   * while it is waited on: then it is closed.
   */
  const follow = async ({
    callId,
    listener,
    signal,
    forMs,
    state,
  }: FollowOptions): Promise<Result<DocumentCallView, DatabaseError>> => {
    const deadline = nowMs() + forMs;
    for (;;) {
      // db-await-in-loop: one call is read again after a ring or pollMs, until forMs has passed
      const read = await control.readDocumentCall({ owner, runId, callId });
      if (read.isErr()) {
        return Result.err(read.error);
      }
      const call: DocumentCallView = read.value ?? {
        type: "closed",
        declineReason: null,
      };
      const leftMs = deadline - nowMs();
      if (call.type !== state || leftMs <= 0 || signal.aborted) {
        return Result.ok(call);
      }
      await listener.wait({ timeoutMs: Math.min(leftMs, pollMs), signal });
    }
  };

  /**
   * Follow a call to its end: `claimMs` for a page to take it, then `answerMs`
   * for that page's answer.
   */
  const settle = async (
    callId: string,
    signal: AbortSignal,
  ): Promise<Result<DocumentCallOutcome, DatabaseError>> => {
    const listener = runBell.listen(runId);
    const wait = { callId, listener, signal };
    try {
      let read = await follow({ ...wait, state: "open", forMs: claimMs });
      if (read.isOk() && read.value.type === "open") {
        // Closed before it is answered as unclaimed, so no page can take it
        // afterwards; one that took it just now is followed below.
        const closed = await control.closeUnclaimedDocumentCall(callId);
        if (closed.isErr()) {
          return Result.err(closed.error);
        }
        read = await follow({ ...wait, state: "open", forMs: 0 });
      }
      if (read.isOk() && read.value.type === "claimed") {
        read = await follow({ ...wait, state: "claimed", forMs: answerMs });
      }
      if (read.isErr()) {
        return Result.err(read.error);
      }
      const call = read.value;
      switch (call.type) {
        case "answered":
          return Result.ok(call);
        case "claimed":
          return Result.ok({ type: "unconfirmed" });
        case "closed": {
          // No page takes a call of a run that was told to stop, so where the
          // document is open is not what ended it.
          const document = await readDocument();
          return document.map((bound) =>
            bound === null ? { type: "run_unavailable" } : call,
          );
        }
        case "open":
          return panic("A call is open after it was closed");
        default:
          call satisfies never;
          return panic("Unhandled document call");
      }
    } finally {
      listener.close();
    }
  };

  /**
   * What lets the change be asked for anew although an earlier call of the
   * run asked for it; an outcome when that call settles it.
   */
  const passEarlier = async (
    earlier: Extract<OpenedDocumentCall, { type: "answered" | "left_behind" }>,
    { allDecided, mayBeStored }: RequestOptions,
  ): Promise<
    Result<
      | { type: "ask_anew"; decidedCallId: string | null }
      | { type: "settled"; outcome: DocumentCallOutcome },
      DatabaseError | SafeDbError
    >
  > => {
    const { callId } = earlier;
    if (earlier.type === "left_behind") {
      const stored = await mayBeStored(earlier.claimedAt);
      if (stored.isErr()) {
        return Result.err(stored.error);
      }
      if (stored.value) {
        return Result.ok({
          type: "settled",
          outcome: { type: "unconfirmed" },
        });
      }
      const closed = await control.closeLeftBehindDocumentCall(callId);
      return closed.map(() => ({ type: "ask_anew", decidedCallId: null }));
    }
    const read = await control.readDocumentCall({ owner, runId, callId });
    if (read.isErr()) {
      return Result.err(read.error);
    }
    const answer = read.value;
    if (answer === null) {
      // Deleted with its run since it was found.
      return Result.ok({
        type: "settled",
        outcome: { type: "run_unavailable" },
      });
    }
    if (answer.type !== "answered") {
      return panic("An answered call is stored without its answer");
    }
    const decided = await allDecided(answer);
    return decided.map((done) =>
      done
        ? { type: "ask_anew", decidedCallId: callId }
        : { type: "settled", outcome: answer },
    );
  };

  return {
    readDocument,
    readPlaced: async () =>
      await control.readPlacedSuggestions({ owner, runId }),
    request: async (options) => {
      const { toolName, args, signal } = options;
      const open = async (decidedCallId: string | null) =>
        await control.openDocumentCall({
          owner,
          runId,
          toolName,
          args,
          decidedCallId,
        });
      let opened = await open(null);
      if (
        opened.isOk() &&
        (opened.value.type === "answered" ||
          opened.value.type === "left_behind")
      ) {
        const passed = await passEarlier(opened.value, options);
        if (passed.isErr()) {
          return Result.err(passed.error);
        }
        if (passed.value.type === "settled") {
          return Result.ok(passed.value.outcome);
        }
        opened = await open(passed.value.decidedCallId);
      }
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
        case "answered":
          // Answered since the first look: that answer is this change's.
          return await settle(call.callId, signal);
        case "left_behind":
          return Result.ok({ type: "unconfirmed" });
        default:
          call satisfies never;
          return panic("Unhandled document call");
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

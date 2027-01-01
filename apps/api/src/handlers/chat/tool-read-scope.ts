// Records a thread's data scope while its turn runs.
//
// Every tool result is followed, before it is returned, by a write that folds
// the workspaces read through the ref registry since the turn started into
// `chat_threads.data_workspace_ids`. Anything derived from a tool result during
// the turn (a suggestion saved while the stream is still open, a subagent
// summary, the persisted assistant message) is therefore written after the
// thread's scope already covers the data behind it. The end-of-turn computation
// in `send-message.ts` re-derives everything read since the turn started, in
// the same transaction as the message, so a scope write that failed mid-turn is
// retried there. Content the prompt itself carries is recorded before the run.
//
// A failed scope write fails a read tool: retrying a read is harmless. A
// mutation has already committed by then, so it keeps its result and the
// failure is captured instead of reported as a retryable tool error.

import { Result } from "better-result";

import { raiseChatToolError } from "@/api/handlers/chat/tools/tool-failure";
import {
  CHAT_TOOL_POLICY_KIND,
  copyChatToolPolicy,
  getChatToolPolicy,
} from "@/api/handlers/chat/tools/tool-policy";
import { captureError } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import type { ChatTool, ChatToolMap } from "@/api/lib/chat/chat-tool-types";
import type { ChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { ChatToolError, HandlerError } from "@/api/lib/errors/tagged-errors";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";

type WorkspaceId = SafeId<"workspace">;

export type ToolReadScopeRecorder<PersistError> = {
  /**
   * The run's reads begin. What the registry saw before (pinned matters, prior
   * turns) named a matter; reading it from here on widens scope all the same.
   */
  startTurn: () => void;
  /** Persist workspaces read since `startTurn` and not yet recorded. */
  recordObservedReads: () => Promise<Result<void, PersistError>>;
  /** Persist workspaces whose content the prompt itself carries. */
  recordPromptReads: (
    workspaceIds: readonly WorkspaceId[],
  ) => Promise<Result<void, PersistError>>;
};

type CreateToolReadScopeRecorderOptions<PersistError> = {
  accessibleWorkspaceIds: ReadonlySet<string>;
  /** Widens the thread's scope. */
  persist: (
    workspaceIds: readonly WorkspaceId[],
  ) => Promise<Result<unknown, PersistError>>;
  refRegistry: Pick<
    ChatRefRegistry,
    "getReadWorkspaceIds" | "readMatters" | "startReads"
  >;
};

export const createToolReadScopeRecorder = <PersistError>({
  accessibleWorkspaceIds,
  persist,
  refRegistry,
}: CreateToolReadScopeRecorderOptions<PersistError>): ToolReadScopeRecorder<PersistError> => {
  let started = false;
  const promptReads = new Set<WorkspaceId>();
  const recorded = new Set<WorkspaceId>();

  const record = async (
    workspaceIds: readonly WorkspaceId[],
  ): Promise<Result<void, PersistError>> => {
    const additions = workspaceIds.filter(
      (id) => !recorded.has(id) && accessibleWorkspaceIds.has(id),
    );
    if (additions.length === 0) {
      return Result.ok(undefined);
    }
    const persisted = await persist(additions);
    if (Result.isError(persisted)) {
      return Result.err(persisted.error);
    }
    for (const added of additions) {
      recorded.add(added);
    }
    return Result.ok(undefined);
  };

  return {
    startTurn: () => {
      refRegistry.startReads();
      // The answer rests on them as on any other read of its turn.
      refRegistry.readMatters([...promptReads]);
      started = true;
    },
    recordObservedReads: async () =>
      started
        ? await record(refRegistry.getReadWorkspaceIds())
        : Result.ok(undefined),
    recordPromptReads: async (workspaceIds) => {
      for (const id of workspaceIds) {
        promptReads.add(id);
      }
      return await record(workspaceIds);
    },
  };
};

/** Wrap every executable tool so its reads are recorded before it returns. */
export const recordToolReadScope = <PersistError>({
  recorder,
  tools,
}: {
  recorder: Pick<ToolReadScopeRecorder<PersistError>, "recordObservedReads">;
  tools: ChatToolMap;
}): ChatToolMap => {
  const wrapped = new Map<string, ChatTool>();
  for (const [name, current] of Object.entries(tools)) {
    if (current === undefined) {
      continue;
    }
    const execute = current.execute;
    if (execute === undefined) {
      wrapped.set(name, current);
      continue;
    }
    const committedBeforeScope =
      getChatToolPolicy(current).kind === CHAT_TOOL_POLICY_KIND.mutation;
    const recordingTool = {
      ...current,
      execute: async (input: unknown, context: unknown) => {
        const output: unknown = await execute(input, context);
        const recorded = await recorder.recordObservedReads();
        if (Result.isError(recorded) && HandlerError.is(recorded.error)) {
          // The chat went while its turn ran: nothing is left to record, and
          // the turn's settlement ends it.
          if (committedBeforeScope) {
            return output;
          }
          return raiseChatToolError(
            new ChatToolError({
              kind: "unavailable",
              message: "This chat no longer exists, so its tools cannot run.",
              cause: recorded.error,
            }),
          );
        }
        if (Result.isError(recorded) && committedBeforeScope) {
          captureError(
            recorded.error,
            handlerErrorContext("chat.recordingTool.recorded_error", {
              source: "chat-tool-read-scope",
              tool: name,
            }),
          );
          return output;
        }
        recorded.unwrap("Failed to record the thread's data scope.");
        return output;
      },
    };
    copyChatToolPolicy(current, recordingTool);
    wrapped.set(name, recordingTool);
  }
  return Object.fromEntries(wrapped);
};

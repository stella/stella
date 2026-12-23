import { panic, Result, TaggedError } from "better-result";

import type { ChatThreadContextMode } from "@stll/api-contract/chat-thread-shares";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  type ChatThreadReader,
  readChatThreadScopeOnTx,
} from "@/api/lib/chat/thread-access";
import type { DesktopRunnerControl } from "@/api/lib/desktop-runner/control";
import type { DatabaseError } from "@/api/lib/errors/tagged-errors";
import { resolveEffectiveMatterIds } from "@/api/lib/memory/memory-read-scope";
import type { McpRequestResources } from "@/api/mcp/context";

/** The chat a tool call belongs to, as the server knows it. */
export type McpChatTurn = {
  type: "chat";
  contextMode: ChatThreadContextMode;
  /** The matters the chat is about, never every matter its caller can open. */
  matterIds: readonly SafeId<"workspace">[];
};

/**
 * Where a call comes from. A client connected from outside stella has no
 * chat, so a handler decides what it gets before it can name a matter.
 */
export type McpChatFacts = McpChatTurn | { type: "outside-client" };

type RunChatScope = NonNullable<
  Awaited<ReturnType<typeof readChatThreadScopeOnTx>>
>;

/** The scope of the run's chat; `null` where the run or the chat is gone. */
export type ReadRunChatScope = () => Promise<
  Result<RunChatScope | null, DatabaseError | SafeDbError>
>;

type CreateRunChatScopeReaderOptions = {
  reader: ChatThreadReader;
  readOpenRunChatThread: DesktopRunnerControl["readOpenRunChatThread"];
  runId: string;
  /**
   * The member's own database, not one narrowed to the token's matters: a
   * token names the matters pinned to a chat and not the chat's own, whose
   * row a narrowed handle would hide.
   */
  safeDb: SafeDb;
};

/** Reads the chat of the run a credential names, as the member reaches it. */
export const createRunChatScopeReader =
  ({
    reader,
    readOpenRunChatThread,
    runId,
    safeDb,
  }: CreateRunChatScopeReaderOptions): ReadRunChatScope =>
  async () => {
    const thread = await readOpenRunChatThread({ owner: reader, runId });
    if (Result.isError(thread)) {
      return Result.err(thread.error);
    }
    const threadId = thread.value;
    if (threadId === null) {
      return Result.ok(null);
    }
    return await safeDb(
      async (tx) => await readChatThreadScopeOnTx({ reader, threadId, tx }),
    );
  };

/** The run ended, or its chat is not one the member can read. */
export class McpRunChatUnavailable extends TaggedError(
  "McpRunChatUnavailable",
)<{ message: string }> {}

type McpChatFactsContext = Pick<
  McpRequestResources,
  "accessibleWorkspaceIdSet" | "chatTurn" | "credential" | "readRunChatScope"
>;

/**
 * The call's chat facts, from server state alone: a cloud turn passes its own,
 * a local run's are read through the run its credential names. Nothing in a
 * tool's input reaches here, and a matter the caller can no longer open is
 * left out.
 */
export const resolveMcpChatFacts = async (
  context: McpChatFactsContext,
): Promise<
  Result<McpChatFacts, DatabaseError | McpRunChatUnavailable | SafeDbError>
> => {
  const { chatTurn, credential } = context;
  const reachable = (matterIds: readonly SafeId<"workspace">[]) =>
    matterIds.filter((id) => context.accessibleWorkspaceIdSet.has(id));
  if (chatTurn === null) {
    return panic("A chat surface ran a tool without stating its chat");
  }
  if (chatTurn !== undefined) {
    return Result.ok({
      ...chatTurn,
      matterIds: reachable(chatTurn.matterIds),
    });
  }
  if (credential?.type !== "agent_run") {
    return Result.ok({ type: "outside-client" });
  }
  const readScope =
    context.readRunChatScope ??
    panic("An agent run's context has no reader for its chat");
  const scope = await readScope();
  if (Result.isError(scope)) {
    return Result.err(scope.error);
  }
  if (scope.value === null) {
    return Result.err(
      new McpRunChatUnavailable({
        message: "This run's chat is no longer available.",
      }),
    );
  }
  const { contextMatterIds, contextMode, workspaceId } = scope.value;
  return Result.ok({
    type: "chat",
    contextMode,
    matterIds: reachable(
      resolveEffectiveMatterIds({ contextMatterIds, workspaceId }),
    ),
  });
};

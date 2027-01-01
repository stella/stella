import { panic, Result, TaggedError } from "better-result";

import type { ChatThreadContextMode } from "@stll/api-contract/chat-thread-shares";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import type { AccessibleWorkspace } from "@/api/lib/auth/accessible-workspace";
import type { SafeId } from "@/api/lib/branded-types";
import {
  type ChatDurableRefText,
  createChatRefRegistry,
} from "@/api/lib/chat/ref-registry";
import {
  type ChatThreadReader,
  readChatThreadScopeOnTx,
} from "@/api/lib/chat/thread-access";
import type { DesktopRunnerControl } from "@/api/lib/desktop-runner/control";
import type { DatabaseError } from "@/api/lib/errors/tagged-errors";
import { resolveEffectiveMatterIds } from "@/api/lib/memory/memory-read-scope";
import type { McpRequestResources } from "@/api/mcp/context";

/** What a memory saved in a chat may belong to and records of its origin. */
type McpChatMemoryOrigin = {
  /** The chat's own matter, the only one a matter memory can be for. */
  matter: AccessibleWorkspace | null;
  /** The member's own database: the chat may have read more matters than the call reaches. */
  safeDb: SafeDb;
  /** Read as the memory is saved, so the turn's reads until then count. */
  sourceMatterIds: () => readonly SafeId<"workspace">[];
  /**
   * `unknown` where the chat's assistant reaches matters beyond the chat's
   * and stella keeps no record of which it read.
   */
  reads: "known" | "unknown";
  sourceMessageId: SafeId<"chatMessage"> | null;
  /** The chat's refs as links that hold outside it. */
  toDurableText: (text: string) => ChatDurableRefText;
};

/** The chat a tool call belongs to, as the server knows it. */
export type McpChatTurn = {
  type: "chat";
  contextMode: ChatThreadContextMode;
  /** `null` where nothing the call does can save a memory. */
  memoryOrigin: McpChatMemoryOrigin | null;
  /** The matters the chat is about, never every matter its caller can open. */
  matterIds: readonly SafeId<"workspace">[];
  /** Counts matters as read by the chat whose content an answer holds. */
  readMatters: (workspaceIds: readonly SafeId<"workspace">[]) => void;
};

/**
 * Where a call comes from. A client connected from outside stella has no
 * chat, so a handler decides what it gets before it can name a matter.
 */
export type McpChatFacts = McpChatTurn | { type: "outside-client" };

type RunChatScope = NonNullable<
  Awaited<ReturnType<typeof readChatThreadScopeOnTx>>
> & {
  /** The member's own database, not one narrowed to the token's matters. */
  safeDb: SafeDb;
  threadId: SafeId<"chatThread">;
};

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
    const scope = await safeDb(
      async (tx) => await readChatThreadScopeOnTx({ reader, threadId, tx }),
    );
    return scope.map((read) =>
      read === null ? null : { ...read, safeDb, threadId },
    );
  };

/** The run ended, or its chat is not one the member can read. */
export class McpRunChatUnavailable extends TaggedError(
  "McpRunChatUnavailable",
)<{ message: string }> {}

type McpChatFactsContext = Pick<
  McpRequestResources,
  | "accessibleWorkspaceIdSet"
  | "accessibleWorkspaceStatusById"
  | "chatTurn"
  | "credential"
  | "readRunChatScope"
  | "runCall"
>;

/** Where a memory saved by a call of a local run comes from. */
const runMemoryOrigin = (
  { accessibleWorkspaceStatusById, runCall }: McpChatFactsContext,
  { contextMatterIds, dataWorkspaceIds, safeDb, workspaceId }: RunChatScope,
): McpChatMemoryOrigin | null => {
  if (runCall === undefined) {
    return null;
  }
  const status =
    workspaceId === null
      ? undefined
      : accessibleWorkspaceStatusById.get(workspaceId);
  const chatMatterIds = resolveEffectiveMatterIds({
    contextMatterIds,
    workspaceId,
  });
  const reads =
    chatMatterIds.length > 0 &&
    runCall.workspaceIds.every((id) => chatMatterIds.includes(id))
      ? "known"
      : "unknown";
  // Not narrowed to what the member can open now: a source they lost keeps
  // the memory from being saved rather than from naming it.
  const sourceMatterIds = [
    ...new Set([
      ...(workspaceId === null ? [] : [workspaceId]),
      ...dataWorkspaceIds,
      ...(reads === "known" ? runCall.workspaceIds : []),
    ]),
  ];
  return {
    matter:
      workspaceId === null || status === undefined
        ? null
        : { id: workspaceId, status },
    safeDb,
    sourceMatterIds: () => sourceMatterIds,
    reads,
    sourceMessageId: runCall.sourceMessageId,
    // The refs of the turn that started the run are not bound here.
    toDurableText: createChatRefRegistry().toDurableRefText,
  };
};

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
    memoryOrigin: runMemoryOrigin(context, scope.value),
    matterIds: reachable(
      resolveEffectiveMatterIds({ contextMatterIds, workspaceId }),
    ),
    // A run's settlement counts every matter the run reached.
    readMatters: () => undefined,
  });
};

import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import {
  CHAT_PLACE_CHOICE,
  CHAT_RUN_TARGET_KIND,
  CHAT_RUN_TARGET_SOURCE,
  type ChatContextEstimate,
  type ChatContextUsage,
  type ChatLastRunOn,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";
import {
  CHAT_TURN_STEERING,
  type ChatTurnSteering,
} from "@stll/api-contract/chat-send-intent";
import {
  CHAT_THREAD_ACCESS_TYPE,
  CHAT_THREAD_SHARING,
} from "@stll/api-contract/chat-thread-shares";
import { booleanFromString } from "@stll/api-contract/http-input";

import type { SafeDbError } from "@/api/db/safe-db-types";
import { chatThreads } from "@/api/db/schema";
import { chatMessageFromPersisted } from "@/api/handlers/chat/chat-message-parts";
import {
  estimateChatContextPromptTokens,
  estimateChatRevisionNoteTokens,
} from "@/api/handlers/chat/chat-prompt";
import { readChatRevisionContextChanges } from "@/api/handlers/chat/chat-revision-context";
import {
  assertChatThreadScopeMatches,
  chatThreadScopeMismatchError,
  resolveChatScope,
} from "@/api/handlers/chat/chat-scope";
import { computeThreadContextUsage } from "@/api/handlers/chat/compaction";
import { loadWindowedThreadMessages } from "@/api/handlers/chat/history-window";
import { loadChatMessagePage } from "@/api/handlers/chat/message-page";
import { readLatestChatCompactionOnTx } from "@/api/handlers/chat/persistent-compaction";
import { refreshSkillLawNotices } from "@/api/handlers/chat/skill-law-notices";
import { readPageAuthorshipOnTx } from "@/api/handlers/chat/thread-shares/authorship";
import { callerVisibleMessages } from "@/api/handlers/chat/thread-shares/reader-view";
import {
  EMPTY_CHAT_THREAD_ATTACHED_FILES,
  readChatThreadAttachedFiles,
} from "@/api/handlers/chat/threads/list-context";
import {
  areSubagentToolsRegistered,
  isWebSearchAvailable,
} from "@/api/handlers/chat/tools/chat-tools";
import type { ChatMessage } from "@/api/handlers/chat/types";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import {
  currentThreadModelSelection,
  resolveEffectiveChatModelId,
} from "@/api/lib/chat-model-selection";
import { THREAD_ARTEFACT_PROVENANCE_SELECTION } from "@/api/lib/chat/artefact-provenance";
import { resolveChatCompactionBudget } from "@/api/lib/chat/compaction-budget";
import { readChatLastRunOn } from "@/api/lib/chat/last-run-on";
import {
  type ChatPlacement,
  type NewChatStart,
  readNewChatStart,
} from "@/api/lib/chat/new-chat-start";
import {
  chatRunTargetOf,
  hasStoredRunTarget,
  localRunContextUsage,
} from "@/api/lib/chat/run-target";
import {
  chatThreadAccessColumns,
  chatThreadAccessOf,
  readableChatThreadPredicate,
} from "@/api/lib/chat/thread-access";
import { readChatCopyProjection } from "@/api/lib/chat/withdrawn-copies";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { getDesktopRunnerControl } from "@/api/lib/desktop-runner/runtime";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { getDisabledNativeToolSlugsFromSettingsRow } from "@/api/lib/mcp-connectors/catalog-metadata";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import type { ManagedModelTier } from "@/api/lib/usage/managed-model-tier";
import { readManagedModelTierOnTx } from "@/api/lib/usage/organization-access-state";
import { resolveWebSearchProvidersFromOrgSettingsRow } from "@/api/lib/web-search/load-org-keys";

/**
 * Where a thread runs, as a reader it is shared with sees it: the computer's
 * harness and model, without the folder of the owner's computer it works in.
 */
const withoutOwnerFolder = (target: ChatRunTarget): ChatRunTarget => {
  switch (target.kind) {
    case CHAT_RUN_TARGET_KIND.cloud:
      return target;
    case CHAT_RUN_TARGET_KIND.local:
      return {
        kind: target.kind,
        harness: target.harness,
        model: target.model,
        approvals: target.approvals,
        reasoningEffort: target.reasoningEffort,
      };
    default:
      target satisfies never;
      return panic("Unhandled chat run target");
  }
};

/**
 * Unwrap a read helper's Result when it ran on this handler's shared `tx`:
 * with `tx`, the helper's `withScopedTx` never produces an error Result — a
 * failure throws and is caught by this transaction's own `safeDb`, so an
 * error Result here would mean that invariant broke.
 */
const unwrapTxRead = <T>(result: Result<T, SafeDbError>): T =>
  Result.isError(result)
    ? panic(
        "Chat messages tx-scoped read unexpectedly returned an error Result",
      )
    : result.value;

const serializeThreadRevision = (updatedAt: Date | null): string | null =>
  updatedAt?.toISOString() ?? null;

/**
 * Where a thread's opening history came from, as the three states the two
 * provenance columns can express. `forkedFromMessageId` is the discriminator:
 * it survives the parent's deletion, which nulls `parentThreadId` alone.
 *
 * "unavailable" deliberately covers both a deleted parent and one this reader
 * can no longer see (a matter whose access they lost): the distinction is not
 * the reader's to learn, and either way the source cannot be opened.
 */
type ForkProvenance =
  | { type: "none" }
  | { type: "parent-unavailable" }
  | {
      threadId: SafeId<"chatThread">;
      title: string;
      type: "parent";
      workspaceId: SafeId<"workspace"> | null;
    };

const resolveForkProvenance = ({
  forkedFromMessageId,
  parent,
}: {
  forkedFromMessageId: SafeId<"chatMessage"> | null;
  parent:
    | {
        id: SafeId<"chatThread">;
        title: string;
        workspaceId: SafeId<"workspace"> | null;
      }
    | undefined;
}): ForkProvenance => {
  if (forkedFromMessageId === null) {
    return { type: "none" };
  }
  if (parent === undefined) {
    return { type: "parent-unavailable" };
  }
  return {
    threadId: parent.id,
    title: parent.title,
    type: "parent",
    workspaceId: parent.workspaceId,
  };
};

const config = {
  effect: "unverified",
  contract: "patch",
  contentDelivery: {
    type: "none",
    reason:
      "Returns chat messages and computed context metadata, not stored-file grants.",
  },
  description:
    "Read the most recent page of a chat thread you own or that is shared " +
    "with you, together with how you reach it (access: owner, or a share " +
    "and its role), who wrote each message of a shared thread (authorship), " +
    "the thread's context matters, model and reasoning-effort settings, " +
    "anonymization flag, whether web search is available and enabled, and an " +
    "estimate of the model context the next send would carry. Pass " +
    "matterId for a matter-scoped thread and omit it for a global one; a " +
    "scope that contradicts the stored thread is rejected. With " +
    "allowMissingThread, a thread that does not exist yet returns an empty " +
    "draft instead of a 404. runTarget is where the next turn runs; while " +
    "runTargetSource is not chat, the thread stores no place and would start " +
    "there now, and lastRunOn is the member's last choice (null: never " +
    "chose). placeChoice offered lets it start on a ready computer nobody " +
    "chose although a cloud model can answer. Page further back with " +
    "chat.older-messages.list.",
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "assistant_chat",
    consumesServices: false,
  },
  params: v.object({ threadId: resourceIdSchema("chatThread") }),
  query: v.object({
    allowMissingThread: v.optional(booleanFromString()),
    workspaceId: v.optional(resourceIdSchema("workspace")),
    /** Whether the client lets the member change where the chat runs. */
    placeChoice: v.optional(v.picklist(Object.values(CHAT_PLACE_CHOICE))),
  }),
} satisfies HandlerConfig;

const ACTIVE_TURN_STEERING_SINK = failureSink({
  event: "chat.active_turn_steering_read_failed",
  expected: [],
});

/**
 * Whether the thread's unsettled turn takes a message mid-turn, for a page
 * opened while it runs or waits on the member; a read of the turn's run tells
 * it again on the stream. A failed read tells `not_steerable`: a message then
 * waits for the turn's end, and nothing the turn shows is declined.
 */
const readActiveTurnSteering = async ({
  activeTurnId,
  organizationId,
  runTarget,
  threadId,
  userId,
}: {
  activeTurnId: SafeId<"chatTurn"> | null;
  organizationId: SafeId<"organization">;
  runTarget: ChatRunTarget;
  threadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
}): Promise<ChatTurnSteering> => {
  // Only a turn on a computer has a run that can take a message.
  if (activeTurnId === null || runTarget.kind !== CHAT_RUN_TARGET_KIND.local) {
    return CHAT_TURN_STEERING.notSteerable;
  }
  const read = await getDesktopRunnerControl().control.readChatTurnSteering({
    owner: { organizationId, userId },
    chat: { threadId, turnId: activeTurnId },
  });
  if (Result.isError(read)) {
    observeFailure(read.error, { sink: ACTIVE_TURN_STEERING_SINK });
    return CHAT_TURN_STEERING.notSteerable;
  }
  return read.value;
};

const getMessages = createSafeRootHandler(
  config,
  async function* ({
    getWorkspaceAccess,
    memberRole,
    scopedDb,
    params: { threadId },
    query: {
      allowMissingThread,
      placeChoice = CHAT_PLACE_CHOICE.none,
      workspaceId,
    },
    featureAccessSnapshot,
    safeDb,
    session,
    user,
    getOrgAISettings,
  }) {
    const scope = yield* resolveChatScope({
      admitted: "active-or-archived",
      getWorkspaceAccess,
      workspaceId,
    });
    const reader = {
      organizationId: session.activeOrganizationId,
      userId: user.id,
    };

    const settings = await getOrgAISettings();
    const { orgAIConfig } = settings;
    const readStart = async (lastRunOn: ChatLastRunOn | null) =>
      await readNewChatStart({
        safeDb,
        owner: reader,
        lastRunOn,
        settings,
        featureAccessSnapshot,
        placeChoice,
      });
    // The next-send context estimate the meter renders, built for every
    // response — an existing thread, a brand-new empty one, or a draft that
    // has no row yet. With no messages and no summary the estimate collapses
    // to the honest cache-stable floor (system prompt + tools) the very first
    // send will pay, so the meter never shows a misleading 0% that jumps on
    // send. Mirrors the send path: `webResearch` steers the core rules through
    // the same gate, and the trigger denominator resolves the same model the
    // next send would use.
    const buildNextSendContext = ({
      messages,
      revisionNoteTokens = 0,
      summary,
      threadChatModel,
      webResearch,
      modelTier,
    }: {
      modelTier: ManagedModelTier;
      messages: readonly ChatMessage[];
      revisionNoteTokens?: number;
      summary: {
        summarizedMessageCount: number;
        summaryMarkdown: string;
      } | null;
      threadChatModel: string | null;
      webResearch: "none" | "search_and_fetch";
    }): ChatContextEstimate => {
      const { promptTokens, toolTokens } = estimateChatContextPromptTokens({
        toolAvailability: {
          docxEditMode: null,
          templateAuthoring: false,
          documentReview: false,
          webResearch,
          folioAgentDocTools: false,
          library: false,
          subagents: areSubagentToolsRegistered({ delegationDepth: 0 }),
        },
      });
      const chatModelOverride = resolveEffectiveChatModelId({
        devModelId: undefined,
        threadChatModel,
        orgAIConfig,
      });
      const { triggerTokens } = resolveChatCompactionBudget({
        chatModelOverride,
        orgAIConfig,
        organizationId: session.activeOrganizationId,
        modelTier,
      });
      return computeThreadContextUsage({
        messages,
        conversationContextTokens: revisionNoteTokens,
        promptTokens,
        toolTokens,
        triggerTokens,
        summary,
      });
    };

    // One shared scoped transaction for the whole read-only sequence below:
    // the thread lookup, org settings (jurisdictions, tool overrides, and
    // web-search BYOK keys in one widened select), the most-recent message
    // page, the active compaction checkpoint, and the per-send windowed
    // history used to estimate context usage. All reads share the same RLS
    // scope (workspace access mode/organizationId/userId), so one transaction is
    // semantically identical to the independent transactions this replaced,
    // while paying for a single `set_config`.
    const reads = yield* Result.await(
      safeDb(async (tx) => {
        const thread = (
          await tx
            .select({
              activeSkill: chatThreads.activeSkill,
              workspaceId: chatThreads.workspaceId,
              contextMatterIds: chatThreads.contextMatterIds,
              webSearchEnabled: chatThreads.webSearchEnabled,
              usedAnonymization: chatThreads.usedAnonymization,
              chatModel: chatThreads.chatModel,
              chatReasoningEffort: chatThreads.chatReasoningEffort,
              chatLocalRunTarget: chatThreads.chatLocalRunTarget,
              chatCloudApprovals: chatThreads.chatCloudApprovals,
              forkedFromMessageId: chatThreads.forkedFromMessageId,
              parentThreadId: chatThreads.parentThreadId,
              updatedAt: chatThreads.updatedAt,
              ...chatThreadAccessColumns(reader),
            })
            .from(chatThreads)
            .where(
              and(
                eq(chatThreads.id, threadId),
                readableChatThreadPredicate(reader),
              ),
            )
            .limit(1)
        ).at(0);

        // Widened to also cover the web-search BYOK key columns, so this one
        // row read serves both the native-tool-override computation below
        // and web-search provider resolution — replacing a second,
        // independent read of the same organizationSettings row.

        const orgSettingsForChat =
          await tx.query.organizationSettings.findFirst({
            where: {
              organizationId: { eq: session.activeOrganizationId },
            },
            columns: {
              practiceJurisdictions: true,
              nativeToolOverrides: true,
              webSearchApiKeyEncrypted: true,
              webSearchApiKeyIv: true,
              urlFetchApiKeyEncrypted: true,
              urlFetchApiKeyIv: true,
            },
          });
        const disabledNativeToolSlugs =
          getDisabledNativeToolSlugsFromSettingsRow(orgSettingsForChat);
        const { webSearchProvider } =
          await resolveWebSearchProvidersFromOrgSettingsRow(
            session.activeOrganizationId,
            orgSettingsForChat,
          );
        const webSearchAvailable = isWebSearchAvailable({
          webSearchProviderAvailable: webSearchProvider !== null,
          disabledNativeToolSlugs,
        });

        const modelTier = await readManagedModelTierOnTx(
          tx,
          session.activeOrganizationId,
        );

        if (!thread) {
          return {
            kind: "not-found" as const,
            draftLastRunOn:
              allowMissingThread === true
                ? await readChatLastRunOn(tx, reader)
                : null,
            webSearchAvailable,
            modelTier,
          };
        }

        // Reject requests whose scope contradicts the persisted thread.
        // A workspace-scoped thread asked for as global (or vice versa)
        // is a client bug — fail loud instead of silently 404'ing or
        // creating a duplicate. The shared assertion owns the check; this
        // read short-circuits with a discriminated kind so the mismatch
        // 400 is emitted after the transaction closes.
        if (
          Result.isError(
            assertChatThreadScopeMatches({
              persistedWorkspaceId: thread.workspaceId ?? null,
              scope,
            }),
          )
        ) {
          return {
            kind: "scope-mismatch" as const,
            workspaceId: thread.workspaceId ?? null,
          };
        }

        // The most-recent page is loaded first; older pages are fetched on
        // demand from the sibling /messages/older endpoint as the user
        // scrolls up. lastActivityAt is the newest message's timestamp,
        // which the client compares against the recap staleness window.
        const ownerUserId = brandPersistedUserId(thread.ownerUserId);
        const page = unwrapTxRead(
          await loadChatMessagePage({ tx, threadId, userId: ownerUserId }),
        );
        const authorship = await readPageAuthorshipOnTx({
          tx,
          organizationId: session.activeOrganizationId,
          threadId,
          ownerUserId,
          page,
        });
        const attachedFiles = await readChatThreadAttachedFiles({
          threadId,
          tx,
        });
        const access = chatThreadAccessOf(thread, user.id);
        // Nothing decided yet where the chat runs, and it is its owner's alone.
        const unplaced =
          page.messages.length === 0 &&
          !hasStoredRunTarget(thread) &&
          access.type === CHAT_THREAD_ACCESS_TYPE.owner &&
          access.sharing === CHAT_THREAD_SHARING.private
            ? { lastRunOn: await readChatLastRunOn(tx, reader) }
            : null;

        // Estimate the model context the next send would carry, mirroring the
        // send path: the active compaction summary plus the same windowed
        // history the model receives. Computed only here (the initial page);
        // the /older pagination endpoint does not carry it. The checkpoint is
        // read once and threaded into loadWindowedThreadMessages (which would
        // otherwise re-run the identical query itself), so both observe the
        // same compaction state instead of racing as two independent reads.
        // Provenance of a forked thread, for the "forked from …" link. Read
        // by primary key under the same RLS scope, so a parent the reader can
        // no longer see resolves to no row instead of leaking its title.
        const parent = thread.parentThreadId
          ? (
              await tx
                .select({
                  id: chatThreads.id,
                  title: chatThreads.title,
                  titleSource: chatThreads.titleSource,
                  ...THREAD_ARTEFACT_PROVENANCE_SELECTION,
                  subjectDecisionId: chatThreads.subjectDecisionId,
                  workspaceId: chatThreads.workspaceId,
                })
                .from(chatThreads)
                .where(
                  and(
                    eq(chatThreads.id, thread.parentThreadId),
                    readableChatThreadPredicate(reader),
                  ),
                )
                .limit(1)
            ).at(0)
          : undefined;

        const checkpoint = await readLatestChatCompactionOnTx({
          threadId,
          tx,
        });
        const windowedMessages = unwrapTxRead(
          await loadWindowedThreadMessages({
            tx,
            threadId,
            checkpoint,
          }),
        );
        const revisionChanges = unwrapTxRead(
          await readChatRevisionContextChanges({
            messages: windowedMessages,
            threadId,
            tx,
          }),
        );

        const { projection: parentWithdrawal } = await readChatCopyProjection({
          tx,
          threadIds: [threadId],
          values: parent,
        });
        const maskedParent =
          parent === undefined
            ? undefined
            : {
                id: parent.id,
                title: parentWithdrawal.thread(parent).title,
                workspaceId: parent.workspaceId,
              };
        return {
          kind: "ok" as const,
          access,
          unplaced,
          attachedFiles,
          authorship,
          webSearchAvailable,
          modelTier,
          thread,
          page,
          parent: maskedParent,
          checkpoint,
          windowedMessages,
          revisionNoteTokens: estimateChatRevisionNoteTokens(revisionChanges),
        };
      }),
    );

    if (reads.kind === "not-found") {
      if (allowMissingThread) {
        return Result.ok({
          // A draft with no row yet is the caller's own.
          access: {
            type: CHAT_THREAD_ACCESS_TYPE.owner,
            sharing: CHAT_THREAD_SHARING.private,
          },
          activeSkill: null,
          authorship: { type: "owner" } as const,
          activeTurnId: null,
          activeTurnApprovals: null,
          activeTurnSteering: CHAT_TURN_STEERING.notSteerable,
          attachedFiles: EMPTY_CHAT_THREAD_ATTACHED_FILES,
          forkProvenance: { type: "none" } as const,
          messages: [],
          olderCursor: null,
          contextMatterIds: [],
          lastActivityAt: null,
          threadRevision: null,
          threadExists: false,
          usedAnonymization: false,
          webSearchAvailable: reads.webSearchAvailable,
          webSearchEnabled: false,
          model: null,
          reasoningEffort: null,
          ...(await readStart(reads.draftLastRunOn)),
          // A not-yet-created draft still carries the cache-stable floor its
          // first send will pay. Web search is off (`webSearchEnabled: false`)
          // and the model defaults (`threadChatModel: null`) until the draft
          // opts in or picks a model, exactly as the first send would resolve.
          context: buildNextSendContext({
            messages: [],
            summary: null,
            threadChatModel: null,
            webResearch: "none",
            modelTier: reads.modelTier,
          }),
        });
      }

      return Result.err(
        new HandlerError({
          status: 404,
          message: "Chat thread not found",
        }),
      );
    }

    if (reads.kind === "scope-mismatch") {
      return Result.err(
        yield* Result.await(
          Result.tryPromise(
            async () =>
              await chatThreadScopeMismatchError({
                workspaceId: reads.workspaceId,
                getWorkspaceAccess,
              }),
          ),
        ),
      );
    }

    const {
      access,
      unplaced,
      attachedFiles,
      authorship,
      thread,
      webSearchAvailable,
      page,
      parent,
      checkpoint,
      windowedMessages,
      modelTier,
      revisionNoteTokens,
    } = reads;

    const persistedMessages = windowedMessages.map((message) =>
      chatMessageFromPersisted(message),
    );
    // A thread whose turns run on the member's computer shows only what its
    // harness reported: the harness builds and compacts that context, so
    // stella's estimate of its own cloud send would measure something else.
    // Every other thread is estimated, empty ones included: with no messages
    // and no summary the estimate is just the cache-stable floor, so the
    // meter is honest from the first render instead of reading 0% until the
    // first send. Web research steers the core rules through the same two
    // gates the send path applies (provider availability and the thread's
    // opt-in), and (unlike template studio) the standalone read path never
    // carries template-authoring tools. The trigger denominator resolves the
    // same model the next send uses.
    const context: ChatContextUsage =
      localRunContextUsage({
        target: chatRunTargetOf(thread),
        messages: persistedMessages,
      }) ??
      buildNextSendContext({
        revisionNoteTokens,
        messages: persistedMessages.map(({ id, role, parts }) => ({
          id,
          role,
          parts,
        })),
        summary: checkpoint
          ? {
              summarizedMessageCount: checkpoint.summarizedMessageCount,
              summaryMarkdown: checkpoint.summaryMarkdown,
            }
          : null,
        threadChatModel: thread.chatModel,
        webResearch:
          webSearchAvailable && thread.webSearchEnabled
            ? "search_and_fetch"
            : "none",
        modelTier,
      });

    const runTarget = chatRunTargetOf(thread);
    const placement: ChatPlacement & Partial<NewChatStart> =
      unplaced === null
        ? { runTarget, runTargetSource: CHAT_RUN_TARGET_SOURCE.chat }
        : await readStart(unplaced.lastRunOn);
    // A reader only follows the thread: no turn of it is theirs to steer, and
    // which folder of the owner's computer it runs in stays the owner's.
    const readerView = access.type === CHAT_THREAD_ACCESS_TYPE.participant;
    const activeTurnSteering = readerView
      ? CHAT_TURN_STEERING.notSteerable
      : await readActiveTurnSteering({
          activeTurnId: page.activeTurnId,
          organizationId: session.activeOrganizationId,
          runTarget,
          threadId,
          userId: user.id,
        });

    return Result.ok({
      /** How the caller reaches the thread: owner, or a share and its role. */
      access,
      activeSkill: thread.activeSkill,
      activeTurnId: page.activeTurnId,
      /** The level the active turn runs at, whatever the thread stores since;
       *  null when none is active or its row does not say. */
      activeTurnApprovals: readerView ? null : page.activeTurnApprovals,
      /** Whether the active turn takes a message mid-turn (`ChatTurnSteering`). */
      activeTurnSteering,
      attachedFiles,
      /** Who wrote the page, unless its owner alone did (`ChatThreadAuthorship`). */
      authorship,
      forkProvenance: resolveForkProvenance({
        forkedFromMessageId: thread.forkedFromMessageId,
        parent,
      }),
      messages: await refreshSkillLawNotices(
        { scopedDb, memberRole, organizationId: session.activeOrganizationId },
        callerVisibleMessages({
          authorship,
          callerId: user.id,
          messages: page.messages,
        }),
      ),
      olderCursor: page.olderCursor,
      contextMatterIds: thread.contextMatterIds,
      lastActivityAt: page.lastActivityAt,
      threadRevision: serializeThreadRevision(thread.updatedAt),
      threadExists: true,
      // The flag is only ever set: a turn stored after the thread read is on
      // the page, and only the page's own snapshot knows it was anonymized.
      usedAnonymization: thread.usedAnonymization || page.usedAnonymization,
      webSearchAvailable,
      webSearchEnabled: thread.webSearchEnabled,
      ...currentThreadModelSelection({
        chatModel: thread.chatModel,
        chatReasoningEffort: thread.chatReasoningEffort,
      }),
      runTarget: readerView
        ? withoutOwnerFolder(runTarget)
        : placement.runTarget,
      runTargetSource: placement.runTargetSource,
      ...(placement.lastRunOn === undefined
        ? {}
        : { lastRunOn: placement.lastRunOn }),
      context,
    });
  },
);

export default getMessages;

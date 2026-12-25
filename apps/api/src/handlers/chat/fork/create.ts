import { panic, Result, TaggedError } from "better-result";
import { and, desc, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import * as v from "valibot";

import {
  CHAT_FORK_STEP_CONTENT,
  type ChatForkStepContent,
} from "@stll/api-contract/chat-local-run-step-content";
import { chatLocalRunOfCall } from "@stll/api-contract/chat-local-run-step-output";
import { memberWaitsOf } from "@stll/api-contract/chat-member-wait";
import { CHAT_THREAD_ACCESS_TYPE } from "@stll/api-contract/chat-thread-shares";
import { pushEach } from "@stll/collections";
import { chunk as chunkItems } from "@stll/concurrency/chunk";
import { sha256Hex } from "@stll/sha256/bun";

import { defaultDatabaseRetry, type SafeDbError } from "@/api/db/safe-db";
import {
  chatLocalRunStepContents,
  chatMessages,
  chatThreads,
  userFiles,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  attachTerminalTurnOutcome,
  cancelPendingChatToolCalls,
  chatMessageFromPersisted,
  closeLocalRunRequests,
  continueStoredChatPart,
  createChatAttachmentPart,
  getChatAttachmentFilename,
  getChatAttachmentMimeType,
  getChatAttachmentPlaceholder,
  getChatAttachmentUrl,
  isChatAttachmentPart,
  toPersistableChatMessage,
  toPersistedChatMessageContentV3,
} from "@/api/handlers/chat/chat-message-parts";
import { resolveChatScope } from "@/api/handlers/chat/chat-scope";
import {
  NO_UNSTARTED_APPROVALS,
  settleOpenToolCallsForOutcome,
} from "@/api/handlers/chat/chat-turn-settlement";
import type { ChatMessagePrefixRow } from "@/api/handlers/chat/history-window";
import { loadChatMessagePrefixOnTx } from "@/api/handlers/chat/history-window";
import { readerMetadata } from "@/api/handlers/chat/thread-shares/reader-view";
import type {
  ChatPart,
  PersistableChatMessage,
} from "@/api/handlers/chat/types";
import { captureError } from "@/api/lib/analytics/capture";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { createSafeId } from "@/api/lib/branded-types";
import { readWithdrawnCopyProjection } from "@/api/lib/case-law/withdrawn-copy-read";
import {
  copyThreadArtefactTitle,
  THREAD_ARTEFACT_PROVENANCE_FORK_DISPOSITION,
  THREAD_ARTEFACT_PROVENANCE_SELECTION,
} from "@/api/lib/chat/artefact-provenance";
import { NO_STORED_CHAT_RUN_TARGET } from "@/api/lib/chat/run-target";
import { readableChatThreadPredicate } from "@/api/lib/chat/thread-access";
import {
  THREAD_STORED_CONTENT_SEND_MODE,
  threadStoredContentSendModeOf,
} from "@/api/lib/chat/thread-stored-content-send-mode";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { isDeploymentFeatureEnabled } from "@/api/lib/deployment-feature";
import type { DesktopRunnerControl } from "@/api/lib/desktop-runner/control";
import { getDesktopRunnerControl } from "@/api/lib/desktop-runner/runtime";
import { consumeInBatches } from "@/api/lib/destructive-effect-chunks";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { createUserFileThumbnailKey, type FileKey } from "@/api/lib/file-key";
import { commitFileCopy } from "@/api/lib/files/commit-file-copy";
import {
  abortCopyPublicationTransaction,
  copyOrganizationFilesForPublication,
  lockCopyPublicationIntentsInTransaction,
  retirePublishedCopyIntentsInTransaction,
} from "@/api/lib/files/copy-organization-files";
import { deleteOrganizationFilesWithSignal } from "@/api/lib/files/delete-organization-file";
import {
  type CheckedFileCopy,
  OrganizationFileUsageError,
} from "@/api/lib/files/organization-file-usage";
import { createUserFileKey } from "@/api/lib/files/utils";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { isMissingS3ObjectError } from "@/api/lib/s3";
import {
  copyObject,
  headObject,
  S3ObjectMissingError,
  type S3PresignError,
} from "@/api/lib/s3-presign";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import {
  flushChatThreadSearchRepairs,
  flushSearchRepairsAfterCommit,
} from "@/api/lib/search/projection-repair-flush";
import { enqueueChatThreadSearchRepairs } from "@/api/lib/search/projection-repair-queue";
import { parseUserFileId, toUserFileUrl } from "@/api/lib/user-files/types";

const config = {
  effect: "write",
  contract: "patch",
  contentDelivery: {
    type: "none",
    reason:
      "Copies thread attachments and returns thread metadata rather than stored-file bytes.",
  },
  description:
    "Fork a chat thread you own, or continue one shared with you in your own " +
    "private copy: a new thread of yours that keeps the history up to a " +
    "chosen answer, so another direction or model can be explored without " +
    "touching the original. The boundary must be an assistant message: a " +
    "fork branches off an answer, not off an ask; omit upToMessageId to " +
    "keep every answer so far. A copy of a shared thread carries none of " +
    "its owner's own state and stays yours when the original is unshared " +
    "or deleted. The new thread id is minted by " +
    "the caller, which makes a retried fork return the existing copy instead " +
    "of duplicating it. Attachments are duplicated, never shared: deleting " +
    "either thread leaves the other's files intact. The fork records where " +
    "it came from and starts with no compaction state of its own.",
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "write",
  mcp: {
    type: "capability",
    reason: "assistant_chat",
    consumesServices: false,
  },
  params: v.object({ threadId: resourceIdSchema("chatThread") }),
  query: v.object({ workspaceId: v.optional(resourceIdSchema("workspace")) }),
  body: v.object({
    newThreadId: resourceIdSchema("chatThread"),
    /** The last answer the copy keeps; the thread's newest answer when omitted. */
    upToMessageId: v.optional(resourceIdSchema("chatMessage")),
  }),
} satisfies HandlerConfig;

/**
 * Every column of `chatThreads` is either written by a fork or listed here as
 * deliberately not copied, with its reason, so adding a column cannot silently
 * drop it from forks.
 */
type ChatThreadColumn = keyof typeof chatThreads.$inferSelect;
type ForkThreadColumnDisposition =
  | { kind: "copied" }
  | { kind: "own-only"; reason: string }
  | { kind: "fresh"; reason: string }
  | { kind: "not-copied"; reason: string };

const FORK_THREAD_COLUMN_DISPOSITION = {
  id: { kind: "fresh", reason: "Caller-minted id for the new fork." },
  workspaceId: { kind: "copied" },
  userId: { kind: "fresh", reason: "The fork belongs to the calling member." },
  organizationId: {
    kind: "fresh",
    reason: "Active organization of the calling member.",
  },
  activeSkill: {
    kind: "not-copied",
    reason: "A fork starts without the source thread's initial skill binding.",
  },
  title: { kind: "copied" },
  ...THREAD_ARTEFACT_PROVENANCE_FORK_DISPOSITION,
  titleSource: { kind: "copied" },
  rollbackToken: {
    kind: "not-copied",
    reason: "Disconnect rollback state belongs only to the creating send.",
  },
  contextMatterIds: { kind: "copied" },
  dataWorkspaceIds: { kind: "copied" },
  webSearchEnabled: { kind: "copied" },
  chatModel: { kind: "copied" },
  chatReasoningEffort: { kind: "copied" },
  chatRunTarget: {
    kind: "not-copied",
    reason:
      "Superseded legacy column; run target lives in chatLocalRunTarget and chatCloudApprovals.",
  },
  chatLocalRunTarget: {
    kind: "own-only",
    reason:
      "Copied verbatim on own branches so legacy computer places stay non-null; cleared on copies of shared threads.",
  },
  chatCloudApprovals: {
    kind: "own-only",
    reason:
      "Copied verbatim on own branches; cleared on copies of shared threads.",
  },
  recapText: {
    kind: "not-copied",
    reason: "Recap cache is derived lazily from the fork's own message window.",
  },
  recapMessageId: {
    kind: "not-copied",
    reason: "Recap cache token belongs to the source thread.",
  },
  recapPromptVersion: {
    kind: "not-copied",
    reason: "Recap cache version belongs to the source thread.",
  },
  recapGeneratedAt: {
    kind: "not-copied",
    reason: "Recap cache timestamp belongs to the source thread.",
  },
  usedAnonymization: { kind: "copied" },
  parentThreadId: { kind: "fresh", reason: "Points to the source thread." },
  forkedFromMessageId: {
    kind: "fresh",
    reason: "Points to the boundary assistant message.",
  },
  subjectDecisionId: { kind: "copied" },
  compactionScheduledAt: {
    kind: "not-copied",
    reason: "A fork starts with no compaction queue state of its own.",
  },
  compactionAttemptedAt: {
    kind: "not-copied",
    reason: "Compaction attempt history belongs to the source thread.",
  },
  compactionAttempts: {
    kind: "not-copied",
    reason: "Compaction backoff counter belongs to the source thread.",
  },
  compactionEpoch: {
    kind: "not-copied",
    reason: "Compaction invalidation epoch starts at 0 for the fork.",
  },
  lastReadAt: {
    kind: "not-copied",
    reason: "The fork's own read cursor starts at insert time.",
  },
  pinnedAt: {
    kind: "not-copied",
    reason: "Pin state is per-thread and not inherited on fork.",
  },
  lastTurnOrdinal: {
    kind: "not-copied",
    reason:
      "Written only by the chat_turns insert trigger for the fork's own turns.",
  },
  createdAt: {
    kind: "not-copied",
    reason: "The fork gets its own creation timestamp.",
  },
  updatedAt: {
    kind: "not-copied",
    reason: "The fork gets its own update timestamp.",
  },
} as const satisfies Record<ChatThreadColumn, ForkThreadColumnDisposition>;

type WrittenForkThreadColumn = {
  [
    K in ChatThreadColumn
  ]: (typeof FORK_THREAD_COLUMN_DISPOSITION)[K]["kind"] extends "not-copied"
    ? never
    : K;
}[ChatThreadColumn];

type ForkThreadInsertValues = Required<
  Pick<typeof chatThreads.$inferInsert, WrittenForkThreadColumn>
>;

/**
 * Settings a fork inherits verbatim from its source thread.
 */
const FORKED_THREAD_COLUMNS = {
  chatModel: chatThreads.chatModel,
  chatReasoningEffort: chatThreads.chatReasoningEffort,
  contextMatterIds: chatThreads.contextMatterIds,
  dataWorkspaceIds: chatThreads.dataWorkspaceIds,
  title: chatThreads.title,
  titleSource: chatThreads.titleSource,
  ...THREAD_ARTEFACT_PROVENANCE_SELECTION,
  subjectDecisionId: chatThreads.subjectDecisionId,
  webSearchEnabled: chatThreads.webSearchEnabled,
  workspaceId: chatThreads.workspaceId,
} as const;

/**
 * Rows per INSERT for the copied history and attachments. A prefix has no
 * upper bound (nothing caps a thread's length), and one statement cannot
 * carry more than 65,535 bind parameters.
 */
const FORK_INSERT_BATCH_SIZE = 200;

/**
 * Attachment copies in flight at once. A prefix has no upper bound and each
 * attachment costs up to two CopyObject calls (object plus thumbnail), so an
 * unbounded fan-out on a long thread is one burst against storage that a
 * single throttled request can fail after every other copy was paid for.
 */
const FORK_COPY_CONCURRENCY = 16;

/** The columns a fork's copy of one attachment is rebuilt from. */
type SourceUserFileRow = {
  extractedText: string | null;
  fileName: string;
  id: SafeId<"userFile">;
  mimeType: string;
  placeholder: string | null;
  s3Key: FileKey;
  scanWarnings: string[] | null;
  sha256Hex: string;
  sizeBytes: number;
  thumbnailFileId: string | null;
  userId: string;
};

type UserFileCopy = {
  copiedS3Key: FileKey;
  copiedThumbnailFileId: string | null;
  newFileId: SafeId<"userFile">;
  source: SourceUserFileRow;
};

/** A prefix row beside its decoded message, so each row is decoded once. */
type PrefixMessage = {
  message: PersistableChatMessage;
  /** The id the fork stores its copy of the message under. */
  newMessageId: SafeId<"chatMessage">;
  row: ChatMessagePrefixRow;
};

/** A step of a local run that a copied message shows. */
type PrefixStep = { stepKey: string; messageId: SafeId<"chatMessage"> };

/**
 * The steps of local runs the copied prefix shows, each with the fork's
 * message that shows it. A fork keeps its source's call ids, so a step's key
 * is the same in both threads; a call repeated across messages belongs to
 * the first that shows it.
 */
const collectPrefixSteps = (
  prefix: readonly Pick<PrefixMessage, "message" | "newMessageId">[],
): PrefixStep[] => {
  const steps = new Map<string, PrefixStep>();
  for (const { message, newMessageId } of prefix) {
    for (const part of message.parts) {
      if (part.type !== "tool-call" || chatLocalRunOfCall(part.id) === null) {
        continue;
      }
      const stepKey = sha256Hex(part.id);
      if (!steps.has(stepKey)) {
        steps.set(stepKey, { stepKey, messageId: newMessageId });
      }
    }
  }
  return [...steps.values()];
};

/** The fork exists; what its copied steps stored could not be copied with it. */
const FORK_STEP_CONTENT_SINK = failureSink({
  event: "chat.fork_step_content_copy_failed",
  expected: [],
});

/**
 * Every `stella://file::<id>` a copied prefix points at, in insertion order.
 * A message may repeat an attachment and several messages may share one, so
 * the set is what drives the copy, not the parts.
 */
const collectPrefixUserFileIds = (
  prefix: readonly PrefixMessage[],
): SafeId<"userFile">[] => {
  const fileIds = new Set<SafeId<"userFile">>();
  for (const { message } of prefix) {
    for (const part of message.parts) {
      if (!isChatAttachmentPart(part)) {
        continue;
      }
      const fileId = parseUserFileId(getChatAttachmentUrl(part));
      if (fileId !== null) {
        fileIds.add(fileId);
      }
    }
  }
  return [...fileIds];
};

/**
 * Point one attachment part at the fork's own copy of its file.
 *
 * A part whose file was not copied is left untouched: either its id resolved
 * to no `user_files` row, so the source's own URL already dangles, or the row
 * exists but its storage object is gone, so there are no bytes to share. In
 * both cases the fork inherits a dead reference rather than a live shared
 * object. Each miss is reported as telemetry by the caller.
 */
const remapChatAttachmentPart = (
  part: ChatPart,
  copiedFileIds: ReadonlyMap<SafeId<"userFile">, SafeId<"userFile">>,
): ChatPart => {
  if (!isChatAttachmentPart(part)) {
    return part;
  }
  const sourceFileId = parseUserFileId(getChatAttachmentUrl(part));
  const copiedFileId =
    sourceFileId === null ? undefined : copiedFileIds.get(sourceFileId);
  if (copiedFileId === undefined) {
    return part;
  }
  const filename = getChatAttachmentFilename(part);
  const placeholder = getChatAttachmentPlaceholder(part);
  return continueStoredChatPart(
    part,
    createChatAttachmentPart({
      mimeType: getChatAttachmentMimeType(part),
      url: toUserFileUrl(copiedFileId),
      ...(filename === undefined ? {} : { filename }),
      ...(placeholder === undefined ? {} : { placeholder }),
    }),
  );
};

/**
 * Settle every interaction the copied message still awaits. A fork copies
 * history, not turn ownership: the source's `awaiting-user` chat turn stays
 * with the source, so an approval or client-tool call copied verbatim would
 * render as answerable on a thread with no turn able to own its answer. The
 * copy takes the same terminal shape a superseded pending turn gets
 * (`cancelPendingChatToolCalls` plus a `superseded` outcome), so it reads as
 * history and the continuation check rejects it like any settled call.
 */
const settleForkedPendingInteractions = (
  message: PersistableChatMessage,
): PersistableChatMessage => {
  // An approved call without its result may already have run in the source
  // thread; the fork gets its outcome as unknown, never the approval.
  const settled = toPersistableChatMessage({
    ...message,
    ...(message.metadata === undefined
      ? {}
      : {
          metadata: closeLocalRunRequests(message.metadata, {
            status: "cancelled",
          }),
        }),
    parts: settleOpenToolCallsForOutcome({
      outcome: "cancelled",
      parts: message.parts,
      unstarted: NO_UNSTARTED_APPROVALS,
    }),
  });
  // A pre-outcome message carries no `turnOutcome` and can still hold an
  // unanswered call, so the parts decide too. A message that awaited the user
  // is superseded on the fork even when settling left nothing to answer.
  const pending = memberWaitsOf({
    parts: settled.parts,
    role: settled.role,
  });
  if (
    pending.length === 0 &&
    settled.metadata?.turnOutcome?.type !== "awaiting-user"
  ) {
    return settled;
  }
  return attachTerminalTurnOutcome({
    message: cancelPendingChatToolCalls(settled),
    turnOutcome: { reason: "superseded", type: "cancelled" },
  });
};

/**
 * A message as the forking member's copy keeps it: whole when they wrote it
 * (or asked for it), else with the metadata a reader of the thread sees. The
 * copy is theirs, so nothing would pick it for them on a later read.
 */
const forkedMessage = (
  row: ChatMessagePrefixRow,
  callerId: SafeId<"user">,
): PersistableChatMessage => {
  const message = settleForkedPendingInteractions(
    chatMessageFromPersisted(row),
  );
  return row.userId === callerId || message.metadata === undefined
    ? message
    : { ...message, metadata: readerMetadata(message.metadata) };
};

/**
 * What copying one attachment's storage produced. A source object the store
 * confirms is gone is not a failure of the fork: the source thread already
 * lacks those bytes, so the fork skips the file (or, for a thumbnail alone,
 * copies the file without one) and the caller reports the gap. Every other
 * storage error is fatal, because it says nothing about the object.
 */
type UserFileCopyOutcome =
  | { kind: "copied"; copy: UserFileCopy; missingThumbnail: boolean }
  | { kind: "source-object-missing"; fileId: SafeId<"userFile"> };

const stageUserFileCopies = (
  files: SourceUserFileRow[],
  organizationId: SafeId<"organization">,
) =>
  files.map((file) => {
    const newFileId = createSafeId<"userFile">();
    const copiedThumbnailFileId =
      file.thumbnailFileId === null ? null : Bun.randomUUIDv7();
    const copiedS3Key = createUserFileKey({
      fileId: newFileId,
      mimeType: file.mimeType,
      organizationId,
    });
    return {
      source: file,
      newFileId,
      copiedS3Key,
      copiedThumbnailFileId,
      thumbnailKey:
        copiedThumbnailFileId === null
          ? null
          : (createUserFileThumbnailKey({
              sourceKey: copiedS3Key,
              thumbnailFileId: copiedThumbnailFileId,
              organizationId,
              uploaderUserId: brandPersistedUserId(file.userId),
            }) ?? panic("The copied attachment key must have a valid owner")),
    };
  });

const prepareUserFileCopy = async (
  copy: ReturnType<typeof stageUserFileCopies>[number],
) => {
  const mainHead = isDeploymentFeatureEnabled("FEATURE_FILE_USAGE_LIMITS")
    ? await headObject(copy.source.s3Key)
    : undefined;
  if (mainHead !== undefined && Result.isError(mainHead)) {
    if (isMissingS3ObjectError(mainHead.error.cause)) {
      return Result.ok({
        status: "source-missing" as const,
        fileId: copy.source.id,
      });
    }
    return Result.err(
      new HandlerError({
        status: 500,
        message: "Failed to inspect chat attachment storage object",
        cause: mainHead.error,
      }),
    );
  }
  return Result.ok({ status: "ready" as const, ...copy });
};

const prepareUserFileThumbnail = async (
  copy: ReturnType<typeof stageUserFileCopies>[number],
  organizationId: SafeId<"organization">,
) => {
  const thumbnailSource =
    copy.source.thumbnailFileId === null
      ? null
      : createUserFileThumbnailKey({
          sourceKey: copy.source.s3Key,
          thumbnailFileId: copy.source.thumbnailFileId,
          organizationId,
          uploaderUserId: brandPersistedUserId(copy.source.userId),
        });
  const thumbnailHead =
    thumbnailSource !== null &&
    isDeploymentFeatureEnabled("FEATURE_FILE_USAGE_LIMITS")
      ? await headObject(thumbnailSource)
      : undefined;
  return { ...copy, thumbnailSource, thumbnailHead };
};

type CopyCleanupScopeArgs = {
  newThreadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
  workspaceIds: SafeId<"workspace">[];
};

const copyCleanupScope = ({
  newThreadId,
  userId,
  workspaceIds,
}: CopyCleanupScopeArgs) =>
  workspaceIds.length === 0
    ? {
        type: "organization" as const,
        chatThreadId: newThreadId,
        writerUserId: userId,
      }
    : {
        type: "workspaces" as const,
        chatThreadId: newThreadId,
        writerUserId: userId,
        workspaces: workspaceIds.map((id) => ({
          id,
          state: "active" as const,
        })),
      };

type CopyUserFilesArgs = CopyCleanupScopeArgs & {
  copiedS3Keys: string[];
  files: SourceUserFileRow[];
  fileUsageDb?: Parameters<typeof copyOrganizationFilesForPublication>[0]["db"];
  organizationId: SafeId<"organization">;
};

type CopiedUserFiles = {
  cleanupIntentIds: SafeId<"pendingUpload">[];
  outcomes: UserFileCopyOutcome[];
};

const attachmentCopyFailure = (
  error: S3ObjectMissingError | S3PresignError | OrganizationFileUsageError,
) =>
  error instanceof OrganizationFileUsageError
    ? error
    : new HandlerError({
        status: 500,
        message: "Failed to copy chat attachment storage object",
        cause: error.cause,
      });

const prepareUserFileCopies = async (
  staged: ReturnType<typeof stageUserFileCopies>,
) => {
  const prepared: Awaited<ReturnType<typeof prepareUserFileCopy>>[] = [];
  for (const itemBatch of chunkItems(staged, FORK_COPY_CONCURRENCY)) {
    pushEach(
      prepared,
      await Promise.all(
        itemBatch.map(async (copy) => await prepareUserFileCopy(copy)),
      ),
    );
  }
  return Result.all(prepared);
};

const copyUserFiles = async ({
  copiedS3Keys,
  files,
  fileUsageDb,
  newThreadId,
  organizationId,
  userId,
  workspaceIds,
}: CopyUserFilesArgs): Promise<
  Result<CopiedUserFiles, HandlerError<409 | 500 | 503>>
> => {
  const staged = stageUserFileCopies(files, organizationId);
  const cleanupIntentIds: SafeId<"pendingUpload">[] = [];
  const ready = await prepareUserFileCopies(staged);
  if (Result.isError(ready)) {
    return Result.err(ready.error);
  }
  const available = ready.value.filter((copy) => copy.status === "ready");
  const mainObjects = available.map((copy) => ({
    sourceKey: copy.source.s3Key,
    destinationKey: copy.copiedS3Key,
    sizeBytes: copy.source.sizeBytes,
  }));
  const copyObjects = async (objects: typeof mainObjects) => {
    const inputs = objects.map(({ sourceKey, destinationKey, sizeBytes }) => {
      copiedS3Keys.push(destinationKey);
      return {
        organizationId,
        objectKey: destinationKey,
        sizeBytes,
        source: sourceKey,
        confirmedDestinationAbsentOnCopyError: (
          error: S3ObjectMissingError | S3PresignError,
        ) =>
          S3ObjectMissingError.is(error) || isMissingS3ObjectError(error.cause),
      };
    });
    const cleanupScope = copyCleanupScope({
      newThreadId,
      userId,
      workspaceIds,
    });
    const copied = await copyOrganizationFilesForPublication({
      inputs: inputs.map((input) => ({
        ...input,
        cleanupScope,
        // The copy runs only inside the publication ledger's checked operation.
        copy: async (checked: CheckedFileCopy<string>) => {
          const object = await copyObject(checked.source, checked.objectKey);
          return Result.isError(object)
            ? Result.err(object.error)
            : Result.ok(checked.objectKey);
        },
      })),
      concurrency: FORK_COPY_CONCURRENCY,
      db: fileUsageDb,
    });
    return copied.map(({ copies, publicationIntents }) => {
      pushEach(
        cleanupIntentIds,
        publicationIntents.flatMap(({ cleanupIntentIds: ids }) => ids),
      );
      return new Map(
        inputs.map((input, index) => {
          const result = copies.at(index);
          if (!result) {
            panic("Chat attachment copy must have a storage result");
          }
          return [input.objectKey, result] as const;
        }),
      );
    });
  };
  // A confirmed-missing main is a skipped attachment. Its thumbnail must not
  // open a reservation or stop later rounds with an otherwise ignored error.
  const mains = await copyObjects(mainObjects);
  if (Result.isError(mains)) {
    return Result.err(mains.error);
  }
  const outcomes: UserFileCopyOutcome[] = ready.value.flatMap((copy) =>
    copy.status === "source-missing"
      ? [{ kind: "source-object-missing" as const, fileId: copy.fileId }]
      : [],
  );
  const successful: ReturnType<typeof stageUserFileCopies> = [];
  for (const copy of available) {
    const main = mains.value.get(copy.copiedS3Key);
    if (!main) {
      panic("Chat attachment copy must have a main storage result");
    }
    if (Result.isError(main)) {
      if (S3ObjectMissingError.is(main.error)) {
        outcomes.push({
          kind: "source-object-missing",
          fileId: copy.source.id,
        });
        continue;
      }
      if (
        !(main.error instanceof OrganizationFileUsageError) &&
        isMissingS3ObjectError(main.error.cause)
      ) {
        outcomes.push({
          kind: "source-object-missing",
          fileId: copy.source.id,
        });
        continue;
      }
      return Result.err(attachmentCopyFailure(main.error));
    }
    successful.push(copy);
  }
  const inspected: Awaited<ReturnType<typeof prepareUserFileThumbnail>>[] = [];
  for (const itemBatch of chunkItems(successful, FORK_COPY_CONCURRENCY)) {
    pushEach(
      inspected,
      await Promise.all(
        itemBatch.map(
          async (copy) => await prepareUserFileThumbnail(copy, organizationId),
        ),
      ),
    );
  }
  const thumbnailObjects: typeof mainObjects = [];
  const missingThumbnails = new Set<string>();
  for (const copy of inspected) {
    if (copy.thumbnailSource === null || copy.thumbnailKey === null) {
      continue;
    }
    const head = copy.thumbnailHead;
    if (head !== undefined && Result.isError(head)) {
      if (
        !S3ObjectMissingError.is(head.error) &&
        !isMissingS3ObjectError(head.error.cause)
      ) {
        return Result.err(attachmentCopyFailure(head.error));
      }
      missingThumbnails.add(copy.thumbnailKey);
      continue;
    }
    thumbnailObjects.push({
      sourceKey: copy.thumbnailSource,
      destinationKey: copy.thumbnailKey,
      sizeBytes:
        head === undefined ? copy.source.sizeBytes : head.value.contentLength,
    });
  }
  const thumbnails = await copyObjects(thumbnailObjects);
  if (Result.isError(thumbnails)) {
    return Result.err(thumbnails.error);
  }
  for (const copy of inspected) {
    const thumbnail =
      copy.thumbnailKey === null
        ? undefined
        : thumbnails.value.get(copy.thumbnailKey);
    if (thumbnail !== undefined && Result.isError(thumbnail)) {
      if (
        thumbnail.error instanceof OrganizationFileUsageError ||
        (!S3ObjectMissingError.is(thumbnail.error) &&
          !isMissingS3ObjectError(thumbnail.error.cause))
      ) {
        return Result.err(attachmentCopyFailure(thumbnail.error));
      }
      if (copy.thumbnailKey !== null) {
        missingThumbnails.add(copy.thumbnailKey);
      }
    }
    const missingThumbnail =
      copy.thumbnailKey !== null && missingThumbnails.has(copy.thumbnailKey);
    outcomes.push({
      kind: "copied",
      copy: {
        copiedS3Key: copy.copiedS3Key,
        copiedThumbnailFileId: missingThumbnail
          ? null
          : copy.copiedThumbnailFileId,
        newFileId: copy.newFileId,
        source: copy.source,
      },
      missingThumbnail,
    });
  }
  return Result.ok({ cleanupIntentIds, outcomes });
};

/**
 * A copied message references a `stella://file::<id>` with no `user_files` row.
 * Not fatal: the reference already dangles in the source thread, so the fork is
 * no worse. Reported because the alternative cause — an attachment row that is
 * not owned by the thread that references it — breaks the storage-ownership
 * model the fork's duplication relies on.
 */
class ChatForkAttachmentRowMissingError extends TaggedError(
  "ChatForkAttachmentRowMissingError",
)<{
  message: string;
}> {}

/**
 * A `user_files` row of the copied prefix points at a storage object (or a
 * thumbnail) the store no longer holds. Not fatal for the same reason as a
 * missing row, but reported: a live row without its object means a delete
 * removed the bytes and never reached the row.
 */
class ChatForkAttachmentObjectMissingError extends TaggedError(
  "ChatForkAttachmentObjectMissingError",
)<{ message: string }> {}

/**
 * Delete storage objects a failed fork already created. Rollback failures are
 * captured, never thrown: they must not mask the error that triggered them,
 * and the worst outcome they leave is an unreferenced object.
 */
const rollbackCopiedS3Keys = async (
  copiedS3Keys: string[],
  fileUsageDb: Parameters<typeof copyOrganizationFilesForPublication>[0]["db"],
): Promise<void> => {
  if (copiedS3Keys.length === 0) {
    return;
  }
  const deleted = await Result.tryPromise({
    try: async () =>
      await deleteOrganizationFilesWithSignal(
        copiedS3Keys,
        AbortSignal.timeout(10_000),
        fileUsageDb === undefined ? {} : { fileUsageDb },
      ),
    catch: (cause) =>
      new HandlerError({
        status: 500,
        message: "Failed to roll back chat attachment copies",
        cause,
      }),
  });
  const completed = Result.flatten(deleted);
  if (Result.isError(completed)) {
    captureError(
      completed.error,
      handlerErrorContext("fork.rollbackCopiedS3Keys.completed_error", {
        source: "chat-fork-rollback",
      }),
    );
  }
};

// Forks a chat thread at one of its assistant messages. The prefix, its
// attachments and the thread's settings are copied; turns, compaction state
// and the file / template thread mappings are not, so interactions the prefix
// still awaits are settled in the copy. The fork's id comes from
// the caller, so a retry converges on one copy instead of duplicating it.
export const createForkThread = ({
  control,
  fileUsageDb,
  flushSearchRepairs = flushChatThreadSearchRepairs,
}: {
  /** The gateway control that copies stored step content; the process's own by default. */
  control?: () => Pick<DesktopRunnerControl, "copyStepContents">;
  fileUsageDb?: Parameters<typeof copyOrganizationFilesForPublication>[0]["db"];
  /** Search-index write, which runs on the root database; supplied by the
   *  focused integration test, whose fixture only stands up a scoped one. */
  flushSearchRepairs?: typeof flushChatThreadSearchRepairs;
} = {}) =>
  createSafeRootHandler(
    config,
    async function* ({
      getWorkspaceAccess,
      body: { newThreadId, upToMessageId },
      query: { workspaceId },
      params,
      recordAuditEvent,
      safeDb,
      session,
      user,
    }) {
      if (newThreadId === params.threadId) {
        yield* Result.err(
          new HandlerError({
            status: 400,
            message: "A chat thread cannot be forked onto itself",
          }),
        );
      }

      const scope = yield* resolveChatScope({
        admitted: "active",
        getWorkspaceAccess,
        workspaceId,
      });

      /**
       * A `newThreadId` that already exists is either this same request retried
       * (return it, the copy is already durable) or a collision with an
       * unrelated thread (409). Checked before any storage copy so an ordinary
       * retry costs nothing.
       */
      const readExistingFork = async (tx: Transaction) =>
        await tx
          .select({
            forkedFromMessageId: chatThreads.forkedFromMessageId,
            id: chatThreads.id,
            parentThreadId: chatThreads.parentThreadId,
            title: chatThreads.title,
            titleSource: chatThreads.titleSource,
            ...THREAD_ARTEFACT_PROVENANCE_SELECTION,
            subjectDecisionId: chatThreads.subjectDecisionId,
          })
          .from(chatThreads)
          .where(
            and(
              eq(chatThreads.id, newThreadId),
              eq(chatThreads.organizationId, session.activeOrganizationId),
              eq(chatThreads.userId, user.id),
            ),
          )
          .limit(1);

      /**
       * A retried request and the durable fork it created agree on (owner, id,
       * boundary message, source-while-linked). `parentThreadId` goes null when
       * the source thread is deleted, so a null parent still matches — the
       * boundary message alone then carries the identity — while a live parent
       * must be the thread this request names, so a request naming the wrong
       * source cannot adopt an unrelated fork as its own.
       */
      // A request that names no boundary keeps whatever its first attempt
      // resolved, so the source alone identifies its copy; a thread that is
      // no fork at all is never one.
      const matchesForkIdentity = (fork: {
        forkedFromMessageId: SafeId<"chatMessage"> | null;
        parentThreadId: SafeId<"chatThread"> | null;
      }): boolean =>
        (upToMessageId === undefined
          ? fork.forkedFromMessageId !== null
          : fork.forkedFromMessageId === upToMessageId) &&
        (fork.parentThreadId === null ||
          fork.parentThreadId === params.threadId);
      const reader = {
        organizationId: session.activeOrganizationId,
        userId: user.id,
      };

      /**
       * Copy what `steps` stored in the source thread to the fork. The fork
       * is whole without it, so a failure is reported and answered as
       * `incomplete`, never raised: the same request sent again copies what
       * is missing, since a row the fork already holds is kept.
       */
      const copyStepContent = async ({
        sourceThreadId,
        steps: copiedSteps,
      }: {
        sourceThreadId: SafeId<"chatThread">;
        steps: readonly PrefixStep[];
      }): Promise<ChatForkStepContent> => {
        if (copiedSteps.length === 0) {
          return CHAT_FORK_STEP_CONTENT.complete;
        }
        const stepControl = control?.() ?? getDesktopRunnerControl().control;
        const copied = await stepControl.copyStepContents({
          owner: {
            userId: user.id,
            organizationId: session.activeOrganizationId,
          },
          sourceThreadId,
          targetThreadId: newThreadId,
          steps: copiedSteps,
        });
        if (copied.isErr()) {
          observeFailure(copied.error, { sink: FORK_STEP_CONTENT_SINK });
          return CHAT_FORK_STEP_CONTENT.incomplete;
        }
        return CHAT_FORK_STEP_CONTENT.complete;
      };

      /**
       * Copy again for a fork that already exists: its own stored messages
       * say which steps it shows. A fork whose source thread is gone has
       * nothing left to copy from.
       */
      const repairStepContent = async (fork: {
        parentThreadId: SafeId<"chatThread"> | null;
      }): Promise<Result<ChatForkStepContent, SafeDbError>> => {
        const sourceThreadId = fork.parentThreadId;
        if (sourceThreadId === null) {
          return Result.ok(CHAT_FORK_STEP_CONTENT.complete);
        }
        const forkSteps = await safeDb(async (tx) => {
          const last = (
            await tx
              .select({ id: chatMessages.id })
              .from(chatMessages)
              .where(eq(chatMessages.threadId, newThreadId))
              .orderBy(desc(chatMessages.createdAt), desc(chatMessages.id))
              .limit(1)
          ).at(0);
          const rows =
            last === undefined
              ? null
              : await loadChatMessagePrefixOnTx({
                  targetMessageId: last.id,
                  threadId: newThreadId,
                  tx,
                });
          // A fork that holds no message shows no step.
          return rows === null
            ? []
            : collectPrefixSteps(
                rows.map((row) => ({
                  message: chatMessageFromPersisted(row),
                  newMessageId: row.id,
                })),
              );
        });
        if (Result.isError(forkSteps)) {
          return Result.err(forkSteps.error);
        }
        return Result.ok(
          await copyStepContent({ sourceThreadId, steps: forkSteps.value }),
        );
      };

      const reads = yield* Result.await(
        safeDb(async (tx) => {
          // Resolved before the source lookup so a retry still converges after
          // the source thread was deleted in the meantime: its fork survives
          // with a null parent, and a 404 here would break the retry contract.
          const existingFork = (await readExistingFork(tx)).at(0);
          if (existingFork) {
            return { kind: "existing" as const, existingFork };
          }

          // The request's scope is part of the lookup, so a thread that exists
          // in another scope reads as absent rather than as a scope mismatch,
          // the same way rename, update and delete resolve their thread.
          // A thread shared with the caller is copied like their own: what it
          // shows is theirs to read, and the copy is a new thread of theirs.
          const source = (
            await tx
              .select({
                ...FORKED_THREAD_COLUMNS,
                ownerUserId: chatThreads.userId,
              })
              .from(chatThreads)
              .where(
                and(
                  eq(chatThreads.id, params.threadId),
                  readableChatThreadPredicate(reader),
                  scope.scope === "workspace"
                    ? eq(chatThreads.workspaceId, scope.workspaceId)
                    : isNull(chatThreads.workspaceId),
                ),
              )
              .limit(1)
          ).at(0);

          if (!source) {
            return { kind: "source-missing" as const };
          }

          // No boundary named: every answer so far, up to the newest.
          const boundaryId =
            upToMessageId ??
            (
              await tx
                .select({ id: chatMessages.id })
                .from(chatMessages)
                .where(
                  and(
                    eq(chatMessages.threadId, params.threadId),
                    eq(chatMessages.role, "assistant"),
                  ),
                )
                .orderBy(desc(chatMessages.createdAt), desc(chatMessages.id))
                .limit(1)
            ).at(0)?.id;
          if (boundaryId === undefined) {
            return { kind: "boundary-not-assistant" as const };
          }
          const prefixRows = await loadChatMessagePrefixOnTx({
            targetMessageId: boundaryId,
            threadId: params.threadId,
            tx,
          });
          if (prefixRows === null) {
            return { kind: "boundary-missing" as const };
          }
          // Read after the messages, never with the initial source select: a
          // turn accepted between the two would be copied under a flag or run
          // target that misses it.
          const postPrefixThread = (
            await tx
              .select({
                usedAnonymization: chatThreads.usedAnonymization,
                chatLocalRunTarget: chatThreads.chatLocalRunTarget,
                chatCloudApprovals: chatThreads.chatCloudApprovals,
              })
              .from(chatThreads)
              .where(eq(chatThreads.id, params.threadId))
              .limit(1)
          ).at(0);
          const sendMode = threadStoredContentSendModeOf(postPrefixThread);
          const ownRunTarget =
            postPrefixThread === undefined
              ? NO_STORED_CHAT_RUN_TARGET
              : {
                  chatLocalRunTarget: postPrefixThread.chatLocalRunTarget,
                  chatCloudApprovals: postPrefixThread.chatCloudApprovals,
                };
          // A fork branches off an answer: the boundary is the last row of the
          // copied prefix, and ending on an ask would hand the fork a thread
          // whose final turn is an unanswered question.
          if (prefixRows.at(-1)?.role !== "assistant") {
            return { kind: "boundary-not-assistant" as const };
          }
          const prefix: PrefixMessage[] = prefixRows.map((row) => ({
            message: forkedMessage(row, user.id),
            newMessageId: createSafeId<"chatMessage">(),
            row,
          }));

          // The images the copied steps viewed are chat files of the source
          // thread: the fork copies them with the attachments, and the step
          // copy then names the fork's own file of the same bytes.
          const steps = collectPrefixSteps(prefix);
          const stepImages =
            steps.length === 0
              ? []
              : await tx
                  .select({
                    stepKey: chatLocalRunStepContents.stepKey,
                    userFileId: userFiles.id,
                  })
                  .from(chatLocalRunStepContents)
                  .innerJoin(
                    userFiles,
                    eq(userFiles.id, chatLocalRunStepContents.userFileId),
                  )
                  .where(
                    and(
                      eq(chatLocalRunStepContents.threadId, params.threadId),
                      inArray(
                        chatLocalRunStepContents.stepKey,
                        steps.map((step) => step.stepKey),
                      ),
                      isNotNull(chatLocalRunStepContents.userFileId),
                    ),
                  )
                  // At most one image per copied step.
                  .limit(steps.length);

          const sourceFileIds = [
            ...new Set([
              ...collectPrefixUserFileIds(prefix),
              ...stepImages.map((image) => image.userFileId),
            ]),
          ];
          const sourceFiles =
            sourceFileIds.length === 0
              ? []
              : await tx
                  .select({
                    extractedText: userFiles.extractedText,
                    fileName: userFiles.fileName,
                    id: userFiles.id,
                    mimeType: userFiles.mimeType,
                    placeholder: userFiles.placeholder,
                    s3Key: userFiles.s3Key,
                    scanWarnings: userFiles.scanWarnings,
                    sha256Hex: userFiles.sha256Hex,
                    sizeBytes: userFiles.sizeBytes,
                    thumbnailFileId: userFiles.thumbnailFileId,
                    userId: userFiles.userId,
                  })
                  .from(userFiles)
                  .where(
                    and(
                      // Whoever uploaded it: any member who writes the
                      // thread may, and the copy is the caller's.
                      eq(userFiles.threadId, params.threadId),
                      inArray(userFiles.id, sourceFileIds),
                    ),
                  )
                  // Bounded by the distinct attachment ids the copied prefix
                  // references, which the prefix read above already bounded.
                  .limit(sourceFileIds.length);

          const resolvedFileIds = new Set(sourceFiles.map((file) => file.id));
          return {
            kind: "ok" as const,
            boundaryId,
            ownRunTarget,
            prefix,
            source,
            sourceFiles,
            steps,
            unresolvedFileIds: sourceFileIds.filter(
              (fileId) => !resolvedFileIds.has(fileId),
            ),
            usedAnonymization:
              sendMode === THREAD_STORED_CONTENT_SEND_MODE.anonymized,
          };
        }),
      );

      if (reads.kind === "boundary-not-assistant") {
        return Result.err(
          new HandlerError({
            status: 400,
            message:
              "A chat thread can only be forked from an assistant message",
          }),
        );
      }

      if (
        reads.kind === "source-missing" ||
        reads.kind === "boundary-missing"
      ) {
        return Result.err(
          new HandlerError({
            status: 404,
            message:
              reads.kind === "source-missing"
                ? "Chat thread not found"
                : "Chat message not found in this thread",
          }),
        );
      }

      if (reads.kind === "existing") {
        const { existingFork } = reads;
        if (!matchesForkIdentity(existingFork)) {
          return Result.err(
            new HandlerError({
              status: 409,
              message: "A different chat thread already uses this id",
            }),
          );
        }
        const projection = yield* Result.await(
          Result.tryPromise(async () =>
            readWithdrawnCopyProjection({ values: existingFork }),
          ),
        );
        // A retry of a fork whose step content did not copy completes it.
        const repaired = yield* Result.await(repairStepContent(existingFork));
        return Result.ok({
          stepContent: repaired,
          threadId: existingFork.id,
          title: projection.thread(existingFork).title,
        });
      }

      const {
        boundaryId,
        ownRunTarget,
        prefix,
        source,
        sourceFiles,
        steps,
        unresolvedFileIds,
        usedAnonymization,
      } = reads;
      // Only what the caller wrote in a thread of their own feeds their
      // personal memory.
      const copiesSharedThread = source.ownerUserId !== user.id;
      const projection = yield* Result.await(
        Result.tryPromise(async () =>
          readWithdrawnCopyProjection({ values: source }),
        ),
      );
      if (unresolvedFileIds.length > 0) {
        captureError(
          new ChatForkAttachmentRowMissingError({
            message:
              "Chat fork prefix references attachments with no user_files row",
          }),
          handlerErrorContext("chat.fork.missingAttachmentRow", {
            fileIds: unresolvedFileIds.join(","),
            threadId: params.threadId,
          }),
        );
      }
      const forkWorkspaceId = source.workspaceId;
      const copiedS3Keys: string[] = [];
      const copyWorkspaceIds = [
        ...new Set(
          forkWorkspaceId === null
            ? source.dataWorkspaceIds
            : [forkWorkspaceId, ...source.dataWorkspaceIds],
        ),
      ];
      const copiedFiles = await copyUserFiles({
        copiedS3Keys,
        files: sourceFiles,
        fileUsageDb,
        newThreadId,
        organizationId: session.activeOrganizationId,
        userId: user.id,
        workspaceIds: copyWorkspaceIds,
      });
      if (Result.isError(copiedFiles)) {
        await rollbackCopiedS3Keys(copiedS3Keys, fileUsageDb);
        return Result.err(copiedFiles.error);
      }
      const copies: UserFileCopy[] = [];
      const missingObjectFileIds: SafeId<"userFile">[] = [];
      const missingThumbnailFileIds: SafeId<"userFile">[] = [];
      for (const copied of copiedFiles.value.outcomes) {
        switch (copied.kind) {
          case "copied": {
            copies.push(copied.copy);
            if (copied.missingThumbnail) {
              missingThumbnailFileIds.push(copied.copy.source.id);
            }
            break;
          }
          case "source-object-missing": {
            missingObjectFileIds.push(copied.fileId);
            break;
          }
          default: {
            copied satisfies never;
            panic(`Unhandled value: ${String(copied)}`);
          }
        }
      }
      if (
        missingObjectFileIds.length > 0 ||
        missingThumbnailFileIds.length > 0
      ) {
        captureError(
          new ChatForkAttachmentObjectMissingError({
            message:
              "Chat fork prefix references attachments whose storage objects are gone",
          }),
          handlerErrorContext("chat.fork.missingAttachmentObject", {
            fileIds: missingObjectFileIds.join(","),
            threadId: params.threadId,
            thumbnailFileIds: missingThumbnailFileIds.join(","),
          }),
        );
      }
      const copiedFileIds = new Map(
        copies.map((copy) => [copy.source.id, copy.newFileId]),
      );

      const boundaryCopyId =
        prefix.at(-1)?.newMessageId ??
        panic("A fork keeps at least its boundary message");
      const written = await commitFileCopy(
        async (tx) => {
          abortCopyPublicationTransaction(
            await lockCopyPublicationIntentsInTransaction({
              intentIds: copiedFiles.value.cleanupIntentIds,
              organizationId: session.activeOrganizationId,
              tx,
              workspaceIds: copyWorkspaceIds,
              workspaceMode: "share",
            }),
          );
          const runTarget = copiesSharedThread
            ? NO_STORED_CHAT_RUN_TARGET
            : ownRunTarget;
          const forkThreadValues = {
            ...runTarget,
            chatModel: source.chatModel,
            chatReasoningEffort: source.chatReasoningEffort,
            contextMatterIds: source.contextMatterIds,
            dataWorkspaceIds: source.dataWorkspaceIds,
            forkedFromMessageId: boundaryId,
            id: newThreadId,
            organizationId: session.activeOrganizationId,
            parentThreadId: params.threadId,
            ...copyThreadArtefactTitle(source),
            subjectDecisionId: source.subjectDecisionId,
            usedAnonymization,
            userId: user.id,
            webSearchEnabled: source.webSearchEnabled,
            workspaceId: forkWorkspaceId,
          } satisfies ForkThreadInsertValues;
          await tx.insert(chatThreads).values(forkThreadValues);

          await consumeInBatches({
            batchSize: FORK_INSERT_BATCH_SIZE,
            consume: async (batch) => {
              // audit: skip — the attachment copies belong to the CHAT_THREAD
              // create event recorded below, which names the fork they were
              // made for.
              await tx.insert(userFiles).values(
                batch.map((copy) => ({
                  extractedText: copy.source.extractedText,
                  fileName: copy.source.fileName,
                  id: copy.newFileId,
                  mimeType: copy.source.mimeType,
                  placeholder: copy.source.placeholder,
                  s3Key: copy.copiedS3Key,
                  scanWarnings: copy.source.scanWarnings,
                  sha256Hex: copy.source.sha256Hex,
                  sizeBytes: copy.source.sizeBytes,
                  threadId: newThreadId,
                  thumbnailFileId: copy.copiedThumbnailFileId,
                  userId: user.id,
                })),
              );
            },
            items: copies,
          });

          await consumeInBatches({
            batchSize: FORK_INSERT_BATCH_SIZE,
            consume: async (batch) => {
              // audit: skip — copied history belongs to the CHAT_THREAD create
              // event recorded below.
              await tx.insert(chatMessages).values(
                batch.map(({ message, newMessageId, row }) => ({
                  // Timestamps are preserved: keyset ordering, recap and
                  // compaction all read (createdAt, id), so a re-stamped copy
                  // would reorder the fork against its own history.
                  createdAt: row.createdAt,
                  content: toPersistedChatMessageContentV3(
                    {
                      data: message.parts.map((part) =>
                        remapChatAttachmentPart(part, copiedFileIds),
                      ),
                      ...(message.metadata === undefined
                        ? {}
                        : { metadata: message.metadata }),
                    },
                    row.id,
                  ),
                  id: newMessageId,
                  memoryExtractionEligible:
                    !copiesSharedThread &&
                    row.userId === user.id &&
                    row.memoryExtractionEligible,
                  role: row.role,
                  threadId: newThreadId,
                  userId: user.id,
                  workspaceId: row.workspaceId,
                })),
              );
            },
            items: prefix,
          });
          await enqueueChatThreadSearchRepairs(tx, [newThreadId]);

          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.CREATE,
            resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
            resourceId: newThreadId,
            workspaceId: forkWorkspaceId,
            metadata: {
              forkedFromMessageId: boundaryId,
              messageCount: prefix.length,
              parentThreadId: params.threadId,
              // How the caller read the source: their own, or shared with them.
              sourceAccess: copiesSharedThread
                ? CHAT_THREAD_ACCESS_TYPE.participant
                : CHAT_THREAD_ACCESS_TYPE.owner,
            },
          });
          abortCopyPublicationTransaction(
            await retirePublishedCopyIntentsInTransaction({
              intentIds: copiedFiles.value.cleanupIntentIds,
              organizationId: session.activeOrganizationId,
              tx,
              workspaceIds: copyWorkspaceIds,
            }),
          );
          return Result.ok({ boundaryCopyId });
        },
        {
          safeDb,
          retry: defaultDatabaseRetry,
          // A repeat of this request can own the thread id; the message ids are
          // minted by this attempt alone.
          isStored: async (tx, { boundaryCopyId: copyId }) =>
            (
              await tx
                .select({ id: chatMessages.id })
                .from(chatMessages)
                .where(
                  and(
                    eq(chatMessages.id, copyId),
                    eq(chatMessages.threadId, newThreadId),
                  ),
                )
                .limit(1)
            ).length > 0,
          deleteCopiedFiles: async () => {
            await rollbackCopiedS3Keys(copiedS3Keys, fileUsageDb);
          },
        },
      );

      if (Result.isError(written)) {
        // A concurrent repeat of this request may have made the fork.
        const raced = await safeDb(async (tx) =>
          (await readExistingFork(tx)).at(0),
        );
        if (
          raced.isOk() &&
          raced.value !== undefined &&
          matchesForkIdentity(raced.value)
        ) {
          const repaired = yield* Result.await(repairStepContent(raced.value));
          return Result.ok({
            stepContent: repaired,
            threadId: raced.value.id,
            title: projection.thread(raced.value).title,
          });
        }
        return Result.err(written.error);
      }

      // What the copied steps stored is written only on the gateway's owner
      // connection, so it is copied once the fork exists.
      const stepContent = await copyStepContent({
        sourceThreadId: params.threadId,
        steps,
      });

      flushSearchRepairsAfterCommit({
        flush: flushSearchRepairs,
        ids: [newThreadId],
        context: handlerErrorContext("createForkThread.flushSearchRepairs"),
      });

      return Result.ok({
        stepContent,
        threadId: newThreadId,
        title: projection.thread(source).title,
      });
    },
  );

export default createForkThread();

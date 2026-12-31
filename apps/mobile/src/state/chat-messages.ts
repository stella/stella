import { Result } from "better-result";
import * as v from "valibot";

import type { AIErrorKind } from "@stll/api-contract/ai-errors";
import { shownInChatThread } from "@stll/api-contract/chat-command-ledger";
import {
  CHAT_CONTEXT_NOTICE_METADATA_KEY,
  chatContextNoticeSchema,
} from "@stll/api-contract/chat-context-notice";
import type { ChatContextNotice } from "@stll/api-contract/chat-context-notice";
import {
  type ChatLocalRunNotice,
  chatLocalRunNoticesOf,
  isChatLocalRunNoticeShown,
} from "@stll/api-contract/chat-local-run-notice";
import {
  chatLocalRunRequestsOf,
  type LocalRunRequestUnanswered,
  unansweredLocalRunRequest,
} from "@stll/api-contract/chat-local-run-request";
import {
  CHAT_CLOUD_RUN_TARGET,
  CHAT_PLACE_CHOICE,
  CHAT_RUN_TARGET_KIND,
  CHAT_RUN_TARGET_SOURCE,
  chatLastRunOnSchema,
  type ChatLocalRunHarness,
  chatLocalRunReroutedModel,
  chatRunTargetSchema,
} from "@stll/api-contract/chat-run-target";
import {
  CHAT_TURN_STEERING,
  type ChatTurnSteering,
  chatTurnSteeringSchema,
} from "@stll/api-contract/chat-send-intent";
import { messageAuthors } from "@stll/api-contract/chat-thread-seat";
import type {
  ChatThreadAccess,
  ChatThreadAuthorship,
  ChatThreadPerson,
} from "@stll/api-contract/chat-thread-shares";
import { DESKTOP_RUNNER_APPROVAL_MODES } from "@stll/api-contract/desktop-runner";
import {
  knownUnscannedContentReasons,
  type UnscannedContentReason,
} from "@stll/api-contract/file-scan-warnings";
import {
  thumbnailPlaceholderOf,
  userFileIdFromUrl,
} from "@stll/api-contract/user-file-url";

import type { Fetch } from "@/connection/http";
import type { AccessTokenSource } from "@/connection/session";
import { requestApi } from "@/state/api-request";
import type { ApiError } from "@/state/api-request";
import { answerBlocks, messageText } from "@/state/chat-answer";
import type { AnswerBlock } from "@/state/chat-answer";
import type { ChatDraft, SentFile } from "@/state/chat-attachments";
import { readCloudStart } from "@/state/chat-cloud-start";
import { draftDocumentsOf } from "@/state/chat-documents";
import type { ChatDraftDocument } from "@/state/chat-documents";
import {
  storedFailureHarness,
  storedFailureProvider,
  storedTurnFailure,
} from "@/state/chat-failure";
import { storedLimitResetsAt } from "@/state/chat-limit-reminder";
import { pendingInputOf } from "@/state/chat-pending-input";
import type { PendingInput } from "@/state/chat-pending-input";
import {
  type ChatPlace,
  PLACE_NOT_TAKEN,
  type ReadChatPlace,
  type UnreadChatPlace,
} from "@/state/chat-place";
import {
  chatThreadAccessSchema,
  chatThreadAuthorshipSchema,
} from "@/state/chat-thread-shares";

/**
 * A stored message part. Text, reasoning, tool calls and attached files are
 * drawn (`./chat-answer.ts`); every other kind passes the schema and is
 * skipped, so a part this build has never seen does not fail the thread.
 */
const partSchema = v.looseObject({
  type: v.string(),
  content: v.optional(v.unknown()),
  name: v.optional(v.unknown()),
  source: v.optional(v.unknown()),
  metadata: v.optional(v.unknown()),
});

/**
 * An attached file's part: an image or a document, with the file's address,
 * name and type, why some of its content was not scanned, if it was not, and
 * the blur of the thumbnail the server made of it, if it made one. A reason
 * this build does not know, or a blur it cannot read, is skipped rather than
 * failing the file.
 */
const filePartSchema = v.object({
  type: v.picklist(["image", "document"]),
  source: v.looseObject({
    value: v.optional(v.string()),
    mimeType: v.optional(v.string()),
  }),
  metadata: v.optional(
    v.looseObject({
      filename: v.optional(v.string()),
      placeholder: v.optional(v.unknown()),
      unscannedContent: v.optional(v.unknown()),
    }),
  ),
});

/** A file as a message in the thread shows it. */
export type ShownFile = SentFile & {
  /** Why some of the file's content was not scanned when it was stored. */
  readonly unscannedContent: readonly UnscannedContentReason[];
  /** The file's id on the server, which opens it; null for one not stored there. */
  readonly fileId: string | null;
  /**
   * The blur of the thumbnail the server made of it, shown with the
   * thumbnail instead of the file's chip; null when it made none.
   */
  readonly placeholder: string | null;
};

/** The file a stored part attaches, as the thread shows it; null for any other part. */
export const shownFileOf = (part: unknown): ShownFile | null => {
  const file = v.safeParse(filePartSchema, part);
  return file.success
    ? {
        name: file.output.metadata?.filename ?? "",
        mimeType: file.output.source.mimeType ?? "",
        unscannedContent: knownUnscannedContentReasons(
          file.output.metadata?.unscannedContent,
        ),
        fileId:
          file.output.source.value === undefined
            ? null
            : userFileIdFromUrl(file.output.source.value),
        placeholder: thumbnailPlaceholderOf(file.output.metadata?.placeholder),
      }
    : null;
};

const messageSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1)),
  role: v.string(),
  createdAt: v.pipe(v.string(), v.isoTimestamp()),
  parts: v.array(partSchema),
  /**
   * Read for whether the message's turn waits for the person or failed, and
   * for the answer's context notice.
   */
  metadata: v.optional(v.unknown()),
});

const messagesPageSchema = v.object({
  messages: v.array(messageSchema),
  olderCursor: v.nullable(v.string()),
  activeTurnId: v.optional(v.nullable(v.string()), null),
  /** Whether that turn takes a message mid-turn; unsaid, it takes none. */
  activeTurnSteering: v.optional(
    chatTurnSteeringSchema,
    CHAT_TURN_STEERING.notSteerable,
  ),
  /** The level that turn runs at; unsaid, an answer goes by its thread. */
  activeTurnApprovals: v.optional(
    v.nullable(v.picklist(DESKTOP_RUNNER_APPROVAL_MODES)),
    null,
  ),
  usedAnonymization: v.optional(v.boolean(), false),
  /** Where the thread's turns run, read where a paused one is answered. */
  runTarget: v.optional(v.unknown()),
  /** Whether the thread stores that, or the server would start it there. */
  runTargetSource: v.optional(v.unknown()),
  /** The member's last choice, which such a start was decided on. */
  lastRunOn: v.optional(v.unknown()),
  /** How the reader reaches the thread: as its owner, or through a share. */
  access: chatThreadAccessSchema,
  /** Who wrote each message of the page, in a shared thread. */
  authorship: chatThreadAuthorshipSchema,
});

/** A page before the latest: its messages, who wrote them, and what precedes it. */
const olderMessagesPageSchema = v.object({
  messages: v.array(messageSchema),
  olderCursor: v.nullable(v.string()),
  authorship: chatThreadAuthorshipSchema,
});

/** A page before the latest, as the thread shows it. */
type OlderChatMessagesPage = Pick<
  ChatMessagesPage,
  "authorship" | "entries" | "olderCursor" | "shown"
>;

/**
 * A message as the thread shows it: its text, an answer's texts and the
 * steps between them in order, the files the person attached, and the
 * drafts the assistant wrote.
 */
export type ChatEntry = {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly createdAt: string;
  /** The message's text, as copying it gives it. */
  readonly text: string;
  /** An answer as it is drawn; a person's own message draws its `text`. */
  readonly blocks: readonly AnswerBlock[];
  readonly files: readonly ShownFile[];
  readonly drafts: readonly ChatDraftDocument[];
  /** Why the answer's turn failed; absent for one that did not. */
  readonly failure?: AIErrorKind;
  /** The provider the failure names, if it names one. */
  readonly failureProvider?: string;
  /** The agent on the computer the failure names, if it names one. */
  readonly failureHarness?: ChatLocalRunHarness;
  /** The answer's parts, for what its turn did before it ended. */
  readonly answerParts?: Parameters<typeof answerBlocks>[0];
  /**
   * When the usage limit of the agent on the person's computer that stopped
   * the answer's turn resets; absent for any other answer.
   */
  readonly limitResetsAt?: string;
  /** What the answer's context left out, as the web says it too. */
  readonly contextNotice: ChatContextNotice | null;
  /**
   * The number of the earlier version of a document the stored answer went
   * by; absent when it read none.
   */
  readonly answeredFromVersion?: number;
  /**
   * The model a coding agent's answer ran on when the harness rerouted it
   * away from the one asked for; absent when it ran on that one.
   */
  readonly ranOnModel?: string;
  /**
   * Why steps the run on the person's computer asked about went on without
   * their answer, once per reason; absent when none did.
   */
  readonly unansweredRequests?: readonly LocalRunRequestUnanswered[];
  /**
   * What the run on the person's computer said about itself and still has
   * to say, each notice in its latest state; absent when nothing.
   */
  readonly localRunNotices?: readonly ChatLocalRunNotice[];
  /** The run's agent is silent; only on an answer still arriving. */
  readonly localRunSilent?: true;
  /**
   * Who wrote the message, in a shared thread: its sender, or for an answer
   * whom it answered. Absent in a private thread, and on a message the page
   * does not name yet.
   */
  readonly author?: ChatThreadPerson;
  /**
   * A stored message of the person's: its parts as the thread stores them,
   * which an edit sends back. Absent on an answer and on a message still
   * being sent from here.
   */
  readonly parts?: readonly unknown[];
};

const contextNoticeMetadataSchema = v.object({
  [CHAT_CONTEXT_NOTICE_METADATA_KEY]: v.nullable(chatContextNoticeSchema),
});

/**
 * The context notice a stored message's or a stream event's metadata states:
 * the notice, `null` where the stream withdraws one an earlier attempt
 * streamed, or undefined where it says nothing of one. A notice this build
 * does not know says nothing, so it does not fail the thread.
 */
export const contextNoticeIn = (
  metadata: unknown,
): ChatContextNotice | null | undefined => {
  const parsed = v.safeParse(contextNoticeMetadataSchema, metadata);
  return parsed.success
    ? parsed.output[CHAT_CONTEXT_NOTICE_METADATA_KEY]
    : undefined;
};

const answeredFromVersionSchema = v.object({
  answeredFromVersion: v.pipe(v.number(), v.integer(), v.minValue(1)),
});

/** The earlier version a stored answer's metadata says it went by, if any. */
const answeredFromVersionIn = (
  metadata: unknown,
): Pick<ChatEntry, "answeredFromVersion"> => {
  const parsed = v.safeParse(answeredFromVersionSchema, metadata);
  return parsed.success ? parsed.output : {};
};

/**
 * What answers the thread's latest message again once its answer failed:
 * that message as the thread stores it.
 */
export type ChatRetry = {
  /** The answer that failed, which the new one replaces. */
  readonly answerId: string;
  readonly messageId: string;
  readonly parts: readonly unknown[];
};

/**
 * Messages oldest first, the cursor for the page before them (null at the
 * thread's start), the turn still answering, if one is, whether the thread
 * has sent anonymized text, which every later message must keep to, and, on
 * the thread's latest page, what its paused turn waits for.
 */
export type ChatMessagesPage = {
  /** Whether the server stores the thread; not one this phone just named. */
  readonly stored: boolean;
  readonly entries: readonly ChatEntry[];
  /** What the page shows the thread's commands (`shownInChatThread`). */
  readonly shown: ReadonlySet<string>;
  readonly olderCursor: string | null;
  readonly activeTurnId: string | null;
  /** Whether the active turn takes a message mid-turn, as the server knows it. */
  readonly activeTurnSteering: ChatTurnSteering;
  readonly usedAnonymization: boolean;
  readonly pendingInput: PendingInput | null;
  /** On the thread's latest page, when its latest answer failed. */
  readonly retry: ChatRetry | null;
  /** Where the thread's next message runs. */
  readonly place: ChatPlace;
  /** How the reader reaches the thread: as its owner, or through a share. */
  readonly access: ChatThreadAccess;
  /**
   * Who wrote the page's messages: private when no one else reads the
   * thread, else each message's author, as its entries carry them.
   */
  readonly authorship: ChatThreadAuthorship;
};

type StoredMessage = v.InferOutput<typeof messageSchema>;

/**
 * Why requests a message's run asked went on without the person's answer,
 * once per reason, as the web's notice says it. A request still pending
 * says nothing: its run may still take the answer.
 */
const localRunRequestsUnanswered = (
  metadata: unknown,
): readonly LocalRunRequestUnanswered[] => [
  ...new Set(
    chatLocalRunRequestsOf(metadata).flatMap(
      (request) => unansweredLocalRunRequest(request, true) ?? [],
    ),
  ),
];

/**
 * The notices an answer shows, as a `ChatEntry` field: a retry that ended
 * with its turn says nothing beside the turn's own failure or stop.
 */
export const shownLocalRunNotices = (
  notices: readonly ChatLocalRunNotice[],
): Pick<ChatEntry, "localRunNotices"> => {
  const shown = notices.filter(isChatLocalRunNoticeShown);
  return shown.length === 0 ? {} : { localRunNotices: shown };
};

/**
 * What a phone can show of one stored message. System messages and messages
 * with nothing to draw are left out; a failed answer always draws, as the
 * reason it failed.
 */
export const toChatEntry = (message: StoredMessage): ChatEntry | undefined => {
  if (message.role !== "user" && message.role !== "assistant") {
    return undefined;
  }
  const text = messageText(message.parts);
  const blocks =
    message.role === "assistant"
      ? answerBlocks(message.parts, chatLocalRunRequestsOf(message.metadata))
      : [];
  const files = message.parts.flatMap((part) => shownFileOf(part) ?? []);
  const drafts = draftDocumentsOf(message.parts);
  const failure =
    message.role === "assistant"
      ? storedTurnFailure(message.metadata)
      : undefined;
  const failureProvider =
    message.role === "assistant"
      ? storedFailureProvider(message.metadata)
      : undefined;
  const failureHarness =
    message.role === "assistant"
      ? storedFailureHarness(message.metadata)
      : null;
  const limitResetsAt =
    message.role === "assistant"
      ? storedLimitResetsAt(message.metadata)
      : undefined;
  const ranOnModel =
    message.role === "assistant"
      ? chatLocalRunReroutedModel(message.metadata)
      : null;
  const unansweredRequests =
    message.role === "assistant"
      ? localRunRequestsUnanswered(message.metadata)
      : [];
  if (
    text === "" &&
    blocks.length === 0 &&
    files.length === 0 &&
    drafts.length === 0 &&
    failure === undefined
  ) {
    return undefined;
  }
  return {
    id: message.id,
    role: message.role,
    createdAt: message.createdAt,
    text,
    blocks,
    files,
    drafts,
    contextNotice:
      message.role === "assistant"
        ? (contextNoticeIn(message.metadata) ?? null)
        : null,
    ...(failure === undefined ? {} : { failure }),
    ...(message.role === "assistant"
      ? {
          answerParts: message.parts,
          ...answeredFromVersionIn(message.metadata),
        }
      : {}),
    ...(failureProvider === undefined ? {} : { failureProvider }),
    ...(failureHarness === null ? {} : { failureHarness }),
    ...(limitResetsAt === undefined ? {} : { limitResetsAt }),
    ...(ranOnModel === null ? {} : { ranOnModel }),
    ...(unansweredRequests.length === 0 ? {} : { unansweredRequests }),
    ...(message.role === "assistant"
      ? shownLocalRunNotices(chatLocalRunNoticesOf(message.metadata))
      : {}),
    ...(message.role === "user" ? { parts: message.parts } : {}),
  };
};

/**
 * The retry a page offers: only when its last message is an answer that
 * failed, for the person's message it answered, which is then the thread's
 * latest.
 */
const retryOf = (messages: readonly StoredMessage[]): ChatRetry | null => {
  const last = messages.at(-1);
  if (
    last?.role !== "assistant" ||
    storedTurnFailure(last.metadata) === undefined
  ) {
    return null;
  }
  const asked = messages.findLast(({ role }) => role === "user");
  return asked === undefined
    ? null
    : {
        answerId: last.id,
        messageId: asked.id,
        parts: asked.parts,
      };
};

/** A message this phone sends, as the thread shows it until the stored one replaces it. */
export const sentEntry = ({
  createdAt,
  draft: { files, text },
  messageId,
}: {
  readonly createdAt: string;
  readonly draft: ChatDraft;
  readonly messageId: string;
}): ChatEntry => ({
  id: messageId,
  role: "user",
  createdAt,
  text,
  blocks: [],
  // The thread names each file; its bytes have gone with the message, and
  // its thumbnail comes with the stored message.
  files: files.map(({ mimeType, name }) => ({
    mimeType,
    name,
    unscannedContent: [],
    fileId: null,
    placeholder: null,
  })),
  drafts: [],
  contextNotice: null,
});

/**
 * A page's messages with who wrote each, as the page names them: in a shared
 * thread, a member's message names its sender and an answer whom it answered.
 */
const withAuthors = (
  entries: readonly ChatEntry[],
  authorship: ChatThreadAuthorship,
): ChatEntry[] => {
  const authorOf = messageAuthors(authorship);
  return entries.map((entry) => {
    const author = authorOf(entry);
    return author === null ? entry : { ...entry, author };
  });
};

const chatRunTargetSourceSchema = v.picklist(
  Object.values(CHAT_RUN_TARGET_SOURCE),
);

/** A place this build cannot read is never shown as another one. */
const placeOf = ({
  runTarget,
  runTargetSource,
}: Pick<
  v.InferOutput<typeof messagesPageSchema>,
  "runTarget" | "runTargetSource"
>): ReadChatPlace | UnreadChatPlace => {
  // Servers up to the release before `runTargetSource`, self-hosted ones
  // among them, name no source and run a message where the thread runs, the
  // cloud when it names no place. Remove once no supported server predates it.
  if (runTargetSource === undefined) {
    const stored = v.safeParse(
      v.optional(chatRunTargetSchema, CHAT_CLOUD_RUN_TARGET),
      runTarget,
    );
    return stored.success
      ? { type: "read", runTarget: stored.output, source: PLACE_NOT_TAKEN }
      : { type: "unread" };
  }
  const target = v.safeParse(chatRunTargetSchema, runTarget);
  const source = v.safeParse(chatRunTargetSourceSchema, runTargetSource);
  return target.success && source.success
    ? { type: "read", runTarget: target.output, source: source.output }
    : { type: "unread" };
};

/** The computer a new chat's member last chose, when it starts in the cloud. */
const passedOverComputer = (
  place: ReadChatPlace | UnreadChatPlace,
  lastRunOn: unknown,
) => {
  if (
    place.type !== "read" ||
    place.source === CHAT_RUN_TARGET_SOURCE.chat ||
    place.runTarget.kind !== CHAT_RUN_TARGET_KIND.cloud
  ) {
    return null;
  }
  const last = v.safeParse(chatLastRunOnSchema, lastRunOn);
  return last.success && last.output.kind === CHAT_RUN_TARGET_KIND.local
    ? last.output
    : null;
};

/** The thread's latest page as a read returns it, its place known. */
type ReadChatMessagesPage = ChatMessagesPage & {
  readonly place: ReadChatPlace | UnreadChatPlace;
};

/**
 * A page as the thread shows it. Only the latest page can end on a turn
 * that waits. A waiting turn is still the thread's active one, so the page
 * names it in `activeTurnId` as well.
 */
const toPage = (
  page: v.InferOutput<typeof messagesPageSchema>,
): ReadChatMessagesPage => ({
  // The server answers a thread it does not store with a 404.
  stored: true,
  entries: withAuthors(
    page.messages.flatMap((message) => toChatEntry(message) ?? []),
    page.authorship,
  ),
  shown: shownInChatThread(page.messages),
  access: page.access,
  authorship: page.authorship,
  olderCursor: page.olderCursor,
  activeTurnId: page.activeTurnId,
  activeTurnSteering: page.activeTurnSteering,
  usedAnonymization: page.usedAnonymization,
  place: placeOf(page),
  pendingInput: pendingInputOf({
    message: page.messages.at(-1),
    runTarget: page.runTarget,
    turnApprovals: page.activeTurnApprovals,
  }),
  retry: retryOf(page.messages),
});

/**
 * Whether the turn takes a message mid-turn once the thread's page is read
 * again: as the page says, unless a turn's stream is open, which says it for
 * its own turn.
 */
export const steeringAfterPageRead = ({
  page,
  shown,
  streamOpen,
}: {
  readonly page: ChatTurnSteering;
  readonly shown: ChatTurnSteering;
  readonly streamOpen: boolean;
}): ChatTurnSteering => (streamOpen ? shown : page);

/** An older page in front of what is loaded, without a message twice. */
export const prependOlderPage = (
  loaded: readonly ChatEntry[],
  older: readonly ChatEntry[],
): ChatEntry[] => {
  const seen = new Set(loaded.map((entry) => entry.id));
  return [...older.filter((entry) => !seen.has(entry.id)), ...loaded];
};

/**
 * The loaded thread once its latest page is read again, as the server holds
 * it now: that page, after the loaded messages known to come before it (the
 * ones before the page's oldest message). A message the server no longer
 * holds, such as one an edit elsewhere replaced, leaves. When the page's
 * oldest message is not loaded, nothing loaded is known to come before it:
 * the page stands alone (`standalone`), and paging starts again from its
 * cursor.
 */
export const withLatestPage = (
  loaded: readonly ChatEntry[],
  latest: readonly ChatEntry[],
): { readonly entries: readonly ChatEntry[]; readonly standalone: boolean } => {
  const oldest = latest[0];
  const index =
    oldest === undefined ? -1 : loaded.findIndex(({ id }) => id === oldest.id);
  return index === -1
    ? { entries: latest, standalone: true }
    : { entries: [...loaded.slice(0, index), ...latest], standalone: false };
};

const threadPath = (threadId: string) =>
  `/v1/chat/threads/${encodeURIComponent(threadId)}/messages`;

/**
 * The query of a messages read: the page to continue from, and the thread's
 * matter, without which the server refuses a matter's thread as out of scope.
 */
export const messagesQuery = ({
  allowMissingThread = false,
  before,
  matterId,
}: {
  /** Reads a thread the server does not hold yet as an empty one. */
  readonly allowMissingThread?: boolean | undefined;
  readonly before?: string | undefined;
  readonly matterId: string | undefined;
}): string => {
  const params = [
    ...(allowMissingThread ? ["allowMissingThread=true"] : []),
    // The phone offers no choice of where a chat runs, so a new one starts on
    // the member's computer only as they chose elsewhere, or for want of a
    // cloud model. Only the latest page says where.
    ...(before === undefined
      ? [`placeChoice=${CHAT_PLACE_CHOICE.none}`]
      : [`before=${encodeURIComponent(before)}`]),
    ...(matterId === undefined
      ? []
      : [`workspaceId=${encodeURIComponent(matterId)}`]),
  ];
  return params.length === 0 ? "" : `?${params.join("&")}`;
};

/** A thread's latest messages. */
export const readChatThread = async ({
  allowMissingThread,
  fetch,
  matterId,
  source,
  threadId,
}: {
  readonly allowMissingThread?: boolean | undefined;
  readonly fetch: Fetch;
  readonly matterId: string | undefined;
  readonly source: AccessTokenSource;
  readonly threadId: string;
}): Promise<Result<ReadChatMessagesPage, ApiError>> =>
  await Result.gen(async function* () {
    const page = yield* Result.await(
      requestApi({
        fetch,
        path: `${threadPath(threadId)}${messagesQuery({ allowMissingThread, matterId })}`,
        schema: messagesPageSchema,
        source,
      }),
    );
    const read = toPage(page);
    const remembered = passedOverComputer(read.place, page.lastRunOn);
    return Result.ok(
      read.place.type === "unread" || remembered === null
        ? read
        : {
            ...read,
            place: {
              ...read.place,
              passedOver: readCloudStart({ fetch, remembered, source }),
            },
          },
    );
  });

/** The page of messages before `before`, the cursor a previous read returned. */
export const readOlderChatMessages = async ({
  before,
  fetch,
  matterId,
  source,
  threadId,
}: {
  readonly before: string;
  readonly fetch: Fetch;
  readonly matterId: string | undefined;
  readonly source: AccessTokenSource;
  readonly threadId: string;
}): Promise<Result<OlderChatMessagesPage, ApiError>> =>
  await Result.gen(async function* () {
    const page = yield* Result.await(
      requestApi({
        fetch,
        path: `${threadPath(threadId)}/older${messagesQuery({ before, matterId })}`,
        schema: olderMessagesPageSchema,
        source,
      }),
    );
    return Result.ok({
      entries: withAuthors(
        page.messages.flatMap((message) => toChatEntry(message) ?? []),
        page.authorship,
      ),
      shown: shownInChatThread(page.messages),
      olderCursor: page.olderCursor,
      authorship: page.authorship,
    });
  });

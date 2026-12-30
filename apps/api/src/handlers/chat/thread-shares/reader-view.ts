import { EventType } from "@tanstack/ai";
import type { StreamChunk, StreamDurability } from "@tanstack/ai";
import { panic } from "better-result";

import {
  CHAT_THREAD_PARTICIPANT_ROLE,
  CHAT_THREAD_PARTICIPANT_ROLES,
} from "@stll/api-contract/chat-thread-shares";
import type {
  ChatThreadAuthorship,
  ChatThreadParticipantRole,
} from "@stll/api-contract/chat-thread-shares";

import type { ClientMessage } from "@/api/handlers/chat/message-page";
import type {
  ChatMessageMetadata,
  SkillLawNotice,
} from "@/api/handlers/chat/persisted-chat-types";
import type { SafeId } from "@/api/lib/branded-types";
import { brandPersistedSignalId } from "@/api/lib/safe-id-boundaries";

// What a reader a thread is shared with sees of it, beside what its owner
// sees: the same messages and the same answer as it forms, without anything
// only the owner can act on (approval prompts, a run's resume state) or that
// describes the owner's own session (provider state, usage, client tools).

/**
 * What a reader's stream does with each event of a running answer: `pass` it
 * as the owner gets it, `strip` it to its identity, or `drop` it. Total over
 * the SDK's events, so a new event needs a decision here.
 */
const READER_STREAM_EVENT = {
  // The answer's text, its tool calls and their results, as stored messages
  // show them to the reader too.
  [EventType.TEXT_MESSAGE_START]: "pass",
  [EventType.TEXT_MESSAGE_CONTENT]: "pass",
  [EventType.TEXT_MESSAGE_END]: "pass",
  [EventType.TEXT_MESSAGE_CHUNK]: "pass",
  [EventType.TOOL_CALL_START]: "pass",
  [EventType.TOOL_CALL_ARGS]: "pass",
  [EventType.TOOL_CALL_END]: "pass",
  [EventType.TOOL_CALL_CHUNK]: "pass",
  [EventType.TOOL_CALL_RESULT]: "pass",
  [EventType.REASONING_START]: "pass",
  [EventType.REASONING_MESSAGE_START]: "pass",
  [EventType.REASONING_MESSAGE_CONTENT]: "pass",
  [EventType.REASONING_MESSAGE_END]: "pass",
  [EventType.REASONING_MESSAGE_CHUNK]: "pass",
  [EventType.REASONING_END]: "pass",
  [EventType.STEP_STARTED]: "pass",
  [EventType.STEP_FINISHED]: "pass",
  [EventType.SUBAGENT_STARTED]: "pass",
  [EventType.SUBAGENT_FINISHED]: "pass",
  [EventType.SUBAGENT_ERROR]: "pass",
  [EventType.RUN_STARTED]: "pass",
  // A compacted prefix of the same content events.
  [EventType.MESSAGES_SNAPSHOT]: "pass",
  // The run's end and failure, without what rides on them: the outcome
  // carries the owner's pending approvals, the rest usage and provider
  // details of the owner's session.
  [EventType.RUN_FINISHED]: "strip",
  [EventType.RUN_ERROR]: "strip",
  // Provider-encrypted state that continues the owner's run, not content.
  [EventType.REASONING_ENCRYPTED_VALUE]: "drop",
  // Application state and provider passthrough: nothing a reader renders.
  [EventType.STATE_SNAPSHOT]: "drop",
  [EventType.STATE_DELTA]: "drop",
  [EventType.ACTIVITY_SNAPSHOT]: "drop",
  [EventType.ACTIVITY_DELTA]: "drop",
  [EventType.RAW]: "drop",
  // Named events carry what the owner's session acts on: approval and
  // client-tool requests, steering, secrets and connector prompts, turn
  // handovers, and what the owner's computer reports. The reader's view of
  // their content arrives with the stored messages once the turn settles.
  [EventType.CUSTOM]: "drop",
} as const satisfies Record<StreamChunk["type"], "pass" | "strip" | "drop">;

/**
 * One event of a running answer as a reader receives it, or null. The map
 * above is an allow-list: a kind reaches a reader only when its entry passes
 * or strips it, a new SDK kind fails to compile until it has an entry, and a
 * kind the map does not hold at run time (a log written by a newer producer)
 * is dropped.
 */
export const readerStreamChunk = (chunk: StreamChunk): StreamChunk | null => {
  const kind: string = chunk.type;
  if (!Object.hasOwn(READER_STREAM_EVENT, kind)) {
    return null;
  }
  const decision = READER_STREAM_EVENT[chunk.type];
  switch (decision) {
    case "drop":
      return null;
    case "pass":
      return withReaderMetadata(chunk);
    case "strip":
      if (chunk.type === EventType.RUN_FINISHED) {
        return {
          type: chunk.type,
          threadId: chunk.threadId,
          runId: chunk.runId,
          ...(chunk.timestamp === undefined
            ? {}
            : { timestamp: chunk.timestamp }),
        };
      }
      if (chunk.type === EventType.RUN_ERROR) {
        return {
          type: chunk.type,
          message: chunk.message,
          ...(chunk.code === undefined ? {} : { code: chunk.code }),
          ...(chunk.timestamp === undefined
            ? {}
            : { timestamp: chunk.timestamp }),
        };
      }
      return panic(`A stripped stream event has no shape: ${chunk.type}`);
    default:
      decision satisfies never;
      return panic("Unhandled reader stream decision");
  }
};

/**
 * `chunk` with what it says of its message picked as a stored message's is
 * (`READER_SHOWN_METADATA`): a run's requests, its notices and its resume
 * state ride there too, and stay the sender's. The SDK's own block passes.
 */
const withReaderMetadata = (chunk: StreamChunk): StreamChunk => {
  if (chunk.type === EventType.MESSAGES_SNAPSHOT) {
    return {
      ...chunk,
      messages: chunk.messages.map((message) =>
        message.metadata === undefined
          ? message
          : { ...message, metadata: streamedReaderMetadata(message.metadata) },
      ),
    };
  }
  if (
    chunk.type === EventType.TEXT_MESSAGE_START ||
    chunk.type === EventType.TEXT_MESSAGE_CONTENT ||
    chunk.type === EventType.TEXT_MESSAGE_END ||
    chunk.type === EventType.TEXT_MESSAGE_CHUNK ||
    chunk.type === EventType.REASONING_MESSAGE_START ||
    chunk.type === EventType.REASONING_MESSAGE_CONTENT ||
    chunk.type === EventType.REASONING_MESSAGE_END ||
    chunk.type === EventType.REASONING_MESSAGE_CHUNK
  ) {
    return chunk.metadata === undefined
      ? chunk
      : { ...chunk, metadata: streamedReaderMetadata(chunk.metadata) };
  }
  return chunk;
};

type ReadNotices = (ids: SafeId<"signal">[]) => Promise<SkillLawNotice[]>;

const noticeIds = (metadata: Record<string, unknown> | undefined) => {
  const values = metadata?.["skillLawNotices"];
  return Array.isArray(values)
    ? values.flatMap((n: unknown) =>
        typeof n === "object" &&
        n !== null &&
        "signalId" in n &&
        typeof n.signalId === "string"
          ? [brandPersistedSignalId(n.signalId)]
          : [],
      )
    : [];
};

// A large replay gap folds terminal metadata into a snapshot. Re-resolve
// all observations as the reader before sending either representation.
export const readerReplayChunk = async (
  event: StreamChunk,
  readNotices: ReadNotices,
): Promise<StreamChunk | null> => {
  const chunk = readerStreamChunk(event);
  if (chunk?.type === EventType.MESSAGES_SNAPSHOT) {
    const ids = new Set(chunk.messages.flatMap((m) => noticeIds(m.metadata)));
    if (!ids.size) {
      return chunk;
    }
    const current = new Map(
      (await readNotices([...ids])).map((n) => [n.signalId, n]),
    );
    return {
      ...chunk,
      messages: chunk.messages.map((message) => {
        const previous = noticeIds(message.metadata);
        if (!previous.length) {
          return message;
        }
        const notices = previous
          .map((id) => current.get(id))
          .filter((n) => n !== undefined);
        return {
          ...message,
          metadata: {
            ...message.metadata,
            skillLawNotices: notices.length ? notices : undefined,
          },
        };
      }),
    };
  }
  if (chunk?.type !== EventType.TEXT_MESSAGE_END) {
    return chunk;
  }
  const ids = noticeIds(chunk.metadata);
  if (!ids.length) {
    return chunk;
  }
  const notices = await readNotices(ids);
  return {
    ...chunk,
    metadata: {
      ...chunk.metadata,
      skillLawNotices: notices.length ? notices : undefined,
    },
  };
};

/**
 * A rejoined run's delivery as a reader receives it: the same offsets, so a
 * reconnect resumes where it left off, with each event passed through
 * {@link readerStreamChunk}. A viewer never produces, so append stays refused.
 */
export const readerRunReplay = (
  replay: StreamDurability,
  readNotices: ReadNotices,
): StreamDurability => ({
  ...replay,
  async *read(offset, signal) {
    for await (const entry of replay.read(offset, signal)) {
      const chunk = await readerReplayChunk(entry.chunk, readNotices);
      if (chunk !== null) {
        yield { offset: entry.offset, chunk };
      }
    }
  },
  snapshot: async () => {
    const visible: { offset: string; chunk: StreamChunk }[] = [];
    for (const entry of await replay.snapshot()) {
      const chunk = await readerReplayChunk(entry.chunk, readNotices);
      if (chunk !== null) {
        visible.push({ offset: entry.offset, chunk });
      }
    }
    return visible;
  },
});

/**
 * What of the thread's queue each participant role reads, and so is told of
 * live when anyone changes it (a message queued, edited, moved or removed,
 * the queue paused or resumed). Total over the roles, so a new role needs a
 * decision here.
 */
const PARTICIPANT_QUEUE = {
  // A view reader sends nothing, so has nothing queued to follow, and the
  // queue's read takes the thread lock, which only a writer may: they read
  // no queue and are not told of one.
  [CHAT_THREAD_PARTICIPANT_ROLE.view]: "none",
  // A co-worker queues messages of their own and acts on the queue, so
  // reads all of it, the hold included, as the owner does.
  [CHAT_THREAD_PARTICIPANT_ROLE.cowork]: "read",
} as const satisfies Record<ChatThreadParticipantRole, "none" | "read">;

/** The participant roles a change of the thread's queue is announced to, beside its owner. */
export const QUEUE_READING_ROLES = CHAT_THREAD_PARTICIPANT_ROLES.filter(
  (role) => PARTICIPANT_QUEUE[role] === "read",
);

/**
 * The message metadata a reader sees, picked by name. What the answer says
 * and how it was made is shown; what only the owner acts on or that describes
 * the owner's own session or computer stays the owner's: the resume state of
 * a turn awaiting them (the approvals it waits on), their draft binding and
 * edit preferences, their spend and usage, and what their computer asked,
 * noticed, kept back, filled or undid. The number of the earlier version an
 * answer rests on is shown, so the answer is not taken for the current text;
 * the version a question was asked on names it by id and is not.
 */
const READER_SHOWN_METADATA = [
  "answerQuotes",
  "answeredFromVersion",
  "skillLawNotices",
  "anonRestorations",
  "contextNotice",
  "localRunModel",
  "mentions",
  "refContext",
  "refEncoding",
  "serverProvenance",
  "sourceDocuments",
  "turnModel",
  "turnOutcome",
  "turnTiming",
] as const satisfies readonly (keyof ChatMessageMetadata)[];

const STREAMED_READER_METADATA: ReadonlySet<string> = new Set([
  ...READER_SHOWN_METADATA,
  "tanstack",
]);

const streamedReaderMetadata = (metadata: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(metadata).filter(([key]) =>
      STREAMED_READER_METADATA.has(key),
    ),
  );

const OWNER_ONLY_METADATA = [
  "activeDraftContext",
  "askedOnVersion",
  "docxEditPreferences",
  "localFilesUndone",
  "localRunContext",
  "localRunFilesNotShared",
  "localRunNotices",
  "localRunRequests",
  "localRunSilence",
  "pendingLawSkillIds",
  "resumeSnapshot",
  "turnSpend",
  "usage",
] as const satisfies readonly (keyof ChatMessageMetadata)[];

// Every metadata key is decided: a new one fails to compile until it is
// listed above, so nothing reaches a reader by default.
type DecidedMetadata =
  (typeof READER_SHOWN_METADATA)[number] | (typeof OWNER_ONLY_METADATA)[number];
true satisfies Exclude<keyof ChatMessageMetadata, DecidedMetadata> extends never
  ? true
  : never;

const copyMetadata = <K extends keyof ChatMessageMetadata>(
  target: ChatMessageMetadata,
  source: Pick<ChatMessageMetadata, K>,
  key: K,
): void => {
  if (source[key] !== undefined) {
    target[key] = source[key];
  }
};

/** What of a message's metadata everyone but its author reads. */
export const readerMetadata = (
  source: ChatMessageMetadata,
): ChatMessageMetadata => {
  const picked: ChatMessageMetadata = {};
  for (const key of READER_SHOWN_METADATA) {
    copyMetadata(picked, source, key);
  }
  if (picked.skillLawNotices) {
    picked.skillLawNotices = picked.skillLawNotices.map((n) => ({
      ...n,
      review: null,
    }));
  }
  return picked;
};

/**
 * A page's messages as the caller sees them. Where more than the thread's
 * owner may have written it, each message
 * is whole only for its author (who sent it, or for an answer who asked for
 * it): a turn's approval prompts, resume state and spend are its sender's,
 * so everyone else, the owner included, sees it as a reader does. A page
 * its owner alone wrote is read by them whole.
 */
export const callerVisibleMessages = ({
  authorship,
  callerId,
  messages,
}: {
  authorship: ChatThreadAuthorship;
  callerId: string;
  messages: readonly ClientMessage[];
}): ClientMessage[] => {
  switch (authorship.type) {
    case "owner":
      return [...messages];
    case "members": {
      const authorOf = new Map(
        authorship.authors.map(({ messageId, author }) => [
          messageId,
          author.id,
        ]),
      );
      return messages.map((message) =>
        authorOf.get(message.id) === callerId
          ? message
          : (readerVisibleMessages([message]).at(0) ??
            panic("A reader's view of a message is missing")),
      );
    }
    default:
      authorship satisfies never;
      return panic("Unhandled chat thread authorship");
  }
};

/**
 * A message kept by a rewrite as the caller sees it: whole only for its
 * author, as {@link callerVisibleMessages} shows a page.
 */
export const callerVisibleKeptMessage = ({
  authorId,
  callerId,
  message,
}: {
  authorId: string | null;
  callerId: string;
  message: ClientMessage;
}): ClientMessage =>
  authorId === callerId
    ? message
    : (readerVisibleMessages([message]).at(0) ??
      panic("A reader's view of a message is missing"));

type ChatThreadAuthorshipEntry = Extract<
  ChatThreadAuthorship,
  { type: "members" }
>["authors"][number];

/**
 * What everyone who reads a shared thread, a view reader included, sees of
 * who wrote each message of a page: the message, its author, who last
 * changed its text and when, and who last rewrote it and when (edited or
 * regenerated; the people are members of the thread's organization,
 * named as its authors are). Every field is decided: a new one fails to
 * compile until it is listed here, as shown or kept back.
 */
const READER_SHOWN_AUTHORSHIP = [
  "messageId",
  "author",
  "edit",
  "rewrite",
] as const satisfies readonly (keyof ChatThreadAuthorshipEntry)[];

true satisfies Exclude<
  keyof ChatThreadAuthorshipEntry,
  (typeof READER_SHOWN_AUTHORSHIP)[number]
> extends never
  ? true
  : never;

/**
 * A page's messages as a reader sees them, each field picked: the message
 * itself, and of its metadata only {@link READER_SHOWN_METADATA}.
 */
export const readerVisibleMessages = (
  messages: readonly ClientMessage[],
): ClientMessage[] =>
  messages.map((message) => ({
    createdAt: message.createdAt,
    edited: message.edited,
    id: message.id,
    ...(message.metadata === undefined
      ? {}
      : { metadata: readerMetadata(message.metadata) }),
    parts: message.parts,
    revision: message.revision,
    role: message.role,
  }));

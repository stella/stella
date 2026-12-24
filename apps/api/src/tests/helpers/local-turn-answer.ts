import type { StreamChunk, UIMessage } from "@tanstack/ai";
import { panic } from "better-result";
import { expect } from "bun:test";

import type { StreamChatFinishEvent } from "@/api/handlers/chat/stream-chat";
import {
  processServerChatStream,
  toChatMessage,
} from "@/api/handlers/chat/stream-chat";
import { createTurnMessageIdMapper } from "@/api/handlers/chat/stream-message-identity";
import type {
  ChatMessage,
  PersistableChatMessage,
} from "@/api/handlers/chat/types";
import { toSafeId } from "@/api/lib/branded-types";
import { createStreamMessageCapture } from "@/api/lib/chat/stream-message-capture";
import type { PublicStreamChunk } from "@/api/lib/chat/tanstack-chat-runtime";
import {
  adoptedSource,
  createComputer,
  localSource,
} from "@/api/tests/helpers/fake-local-computer";

// A local turn's answer, read through the processor that stores a turn:
// whole, or in two reads when a stopping task released it to another.

/** The answer as the API holds it once it worked off a chunk of the source. */
export type SettledAnswer = {
  /** How much of the turn's log had been written by then. */
  read: number;
  parts: UIMessage["parts"];
};

type Computer = ReturnType<typeof createComputer>;

/** What a run's computer holds besides its events, such as the steers. */
type PrepareComputer = (computer: Computer) => void;

const asCreated: PrepareComputer = () => undefined;

type Processed = {
  /** What the turn's log and viewers receive. */
  emitted: PublicStreamChunk[];
  settled: SettledAnswer[];
  finished: StreamChatFinishEvent | undefined;
  released: PersistableChatMessage | undefined;
};

/** `source`, with `note` called each time its reader worked off a chunk. */
export const notedSource = async function* (
  source: AsyncIterable<PublicStreamChunk>,
  note: () => void,
): AsyncIterable<PublicStreamChunk> {
  for await (const chunk of source) {
    yield chunk;
    note();
  }
};

/** Read `source` through the processor that stores a turn. */
export const processTurn = async ({
  abortSignal = new AbortController().signal,
  initialMessages,
  source,
}: {
  abortSignal?: AbortSignal;
  /** The released answer an adopted read continues; none for a new turn. */
  initialMessages: ChatMessage[];
  source: AsyncIterable<PublicStreamChunk>;
}): Promise<Processed> => {
  const { processor, message } = createStreamMessageCapture({
    initialMessages,
    capture: toChatMessage,
  });
  const processed: Processed = {
    emitted: [],
    settled: [],
    finished: undefined,
    released: undefined,
  };
  for await (const chunk of processServerChatStream({
    abortSignal,
    deadlineSignal: new AbortController().signal,
    getResponseMessage: message,
    initialMessages,
    // An adopted read continues the released answer under its id.
    mapMessageId: createTurnMessageIdMapper(
      initialMessages.length === 0
        ? undefined
        : toSafeId<"chatMessage">(initialMessages[0]?.id ?? ""),
    ),
    processor,
    source: notedSource(source, () => {
      processed.settled.push({
        read: processed.emitted.length,
        parts:
          processor.getMessages().findLast(({ role }) => role === "assistant")
            ?.parts ?? [],
      });
    }),
    answerSoFar: initialMessages.length === 0 ? "none" : "released",
    onFinish: (event) => {
      processed.finished = event;
    },
    onRelease: (answer) => {
      processed.released = answer;
    },
  })) {
    processed.emitted.push(chunk);
  }
  return processed;
};

/** The answer a page builds from what a turn's viewers received. */
export const pageAnswer = (emitted: readonly PublicStreamChunk[]) => {
  const { processor } = createStreamMessageCapture({
    initialMessages: [],
    capture: () => null,
  });
  for (const chunk of emitted) {
    processor.processChunk(chunk);
  }
  processor.finalizeStream();
  return (
    processor.getMessages().findLast(({ role }) => role === "assistant") ??
    panic("The page built no answer")
  );
};

/** The answer one uninterrupted read stores, and what its page shows. */
export const uninterruptedAnswer = async (
  chunks: readonly StreamChunk[],
  prepare = asCreated,
) => {
  const computer = createComputer();
  prepare(computer);
  computer.events(chunks);
  computer.finish();
  const { emitted, finished, settled } = await processTurn({
    initialMessages: [],
    source: localSource(computer)(new AbortController().signal),
  });
  return {
    emitted,
    settled,
    page: pageAnswer(emitted),
    stored: finished ?? panic("The uninterrupted turn did not finish"),
  };
};

/**
 * The answer a task stores when it is asked to release the turn once its
 * read caught up with the first `cut` events, while the computer goes on
 * with the rest: the read stops at the first boundary it may stop at.
 */
const readAskedToRelease = async (
  chunks: readonly StreamChunk[],
  cut: number,
  prepare: PrepareComputer,
) => {
  const computer = createComputer();
  prepare(computer);
  computer.events(chunks.slice(0, cut));
  const handOver = new AbortController();
  const { control } = computer.context;
  computer.context.control = {
    ...control,
    // A read asks for the run's state only once no stored event is left.
    readRun: async (options) => {
      if (!handOver.signal.aborted) {
        handOver.abort();
        computer.events(chunks.slice(cut));
      }
      return await control.readRun(options);
    },
  };
  const processed = await processTurn({
    initialMessages: [],
    source: localSource(computer)(
      new AbortController().signal,
      handOver.signal,
    ),
  });
  return { ...processed, readSeq: computer.chatReadSeq() };
};

/** The answer a task released at `cut` stores (see `readAskedToRelease`). */
export const releasedAnswer = async (
  chunks: readonly StreamChunk[],
  cut: number,
  prepare = asCreated,
) => {
  const { emitted, finished, released, readSeq, settled } =
    await readAskedToRelease(chunks, cut, prepare);
  expect(finished).toBeUndefined();
  return {
    answer: released ?? panic("The turn was not released"),
    emitted,
    readSeq,
    settled,
  };
};

/** The answer the adopter stores, continuing `released` from `readSeq`. */
export const adoptedAnswer = async ({
  chunks,
  prepare = asCreated,
  readSeq,
  released,
}: {
  chunks: readonly StreamChunk[];
  prepare?: PrepareComputer;
  readSeq: number;
  released: PersistableChatMessage;
}) => {
  const computer = createComputer();
  prepare(computer);
  computer.events(chunks);
  computer.finish();
  computer.releaseAt(readSeq);
  const checkpoint = released;
  const { emitted, finished, settled } = await processTurn({
    initialMessages: [checkpoint],
    source: adoptedSource(computer)(new AbortController().signal),
  });
  return {
    emitted,
    settled,
    stored: finished ?? panic("The adopted turn did not finish"),
  };
};

import { EventType, RUN_CANCEL_REASON } from "@tanstack/ai";
import type { StreamChunk } from "@tanstack/ai";
import { describe, expect, test } from "bun:test";

import { harnessSessionId } from "@stll/agent-engine";
import { CHAT_LOCAL_RUN_DOCUMENT_CALL_EVENT } from "@stll/api-contract/chat-local-run-document-call";
import { CHAT_LOCAL_RUN_QUESTION_TOOL } from "@stll/api-contract/chat-local-run-question";
import {
  CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY,
  chatLocalRunRequestsOf,
} from "@stll/api-contract/chat-local-run-request";
import { CHAT_LOCAL_RUN_COMPUTER_EVENT } from "@stll/api-contract/chat-run-target";

import { isChatTurnReleasedChunk } from "@/api/handlers/chat/local-run-chunks";
import { isRecord } from "@/api/lib/type-guards";
import {
  adoptedSource,
  createComputer,
  harnessChunks,
  isAsk,
  localSource,
  REQUEST_ID,
  RUNNER_RUN_ID,
} from "@/api/tests/helpers/fake-local-computer";

const toolCall = {
  id: "item_3",
  name: "command_execution",
  input: { command: "bun test" },
};

/** A harness turn whose call is still open across most cut positions. */
const turnChunks = async () =>
  await harnessChunks([
    {
      type: "session.started",
      sessionId: harnessSessionId("session-adopted"),
      continuation: { type: "fresh" },
    },
    { type: "text.delta", messageId: "answer", delta: "Running the tests. " },
    { type: "tool.started", toolCall },
    {
      type: "tool.completed",
      toolCall,
      result: { content: "12 pass", status: "succeeded" },
    },
    { type: "text.delta", messageId: "answer", delta: "All tests pass." },
    {
      type: "text.completed",
      messageId: "answer",
      text: "Running the tests. All tests pass.",
    },
    { type: "turn.completed", usage: null, boundary: null },
  ]);

/** A chunk without the clock reading it was made at. */
const timeless = (chunk: StreamChunk) => {
  const { timestamp: _timestamp, ...rest } = chunk;
  return rest;
};

const readAll = async (source: AsyncIterable<StreamChunk>) => {
  const chunks: StreamChunk[] = [];
  for await (const chunk of source) {
    chunks.push(chunk);
  }
  return chunks.map(timeless);
};

/** Every chunk the run's whole read yields, read once without a handover. */
const uninterruptedRead = async (chunks: readonly StreamChunk[]) => {
  const computer = createComputer();
  computer.events(chunks);
  computer.finish();
  return await readAll(localSource(computer)(new AbortController().signal));
};

const adoptedRead = async (chunks: readonly StreamChunk[], cut: number) => {
  const computer = createComputer();
  computer.events(chunks);
  computer.finish();
  computer.releaseAt(cut);
  const read = await readAll(
    adoptedSource(computer)(new AbortController().signal),
  );
  return { computer, read };
};

/**
 * What the uninterrupted read yields for the events through `cut`: a read of
 * them, cut short once it caught up and waits for more.
 */
const readThrough = async (chunks: readonly StreamChunk[], cut: number) => {
  const computer = createComputer();
  computer.events(chunks.slice(0, cut));
  const caughtUp = Promise.withResolvers<"caught-up">();
  const { control } = computer.context;
  computer.context.control = {
    ...control,
    // A read asks for the run's state only once no stored event is left.
    readRun: async (options) => {
      caughtUp.resolve("caught-up");
      return await control.readRun(options);
    },
  };
  const stop = new AbortController();
  const reader = localSource(computer)(stop.signal)[Symbol.asyncIterator]();
  const read: StreamChunk[] = [];
  let next = reader.next();
  for (;;) {
    const step = await Promise.race([next, caughtUp.promise]);
    if (step === "caught-up") {
      stop.abort(RUN_CANCEL_REASON);
      break;
    }
    if (step.done === true) {
      return read.map(timeless);
    }
    read.push(step.value);
    next = reader.next();
  }
  for (let step = await next; step.done !== true; step = await reader.next()) {
    read.push(step.value);
  }
  return read.map(timeless);
};

/** Whether a chunk only says where the computer stands. */
const isComputerStatus = (chunk: ReturnType<typeof timeless>) =>
  chunk.type === EventType.CUSTOM &&
  "name" in chunk &&
  chunk.name === CHAT_LOCAL_RUN_COMPUTER_EVENT;

const answerOf = (chunks: ReturnType<typeof timeless>[]) =>
  chunks.filter((chunk) => !isComputerStatus(chunk));

/** Whether a chunk restates what the run asked the member. */
const isRequestsChunk = (chunk: ReturnType<typeof timeless>) =>
  chunk.type === EventType.TEXT_MESSAGE_START &&
  isRecord(chunk.metadata) &&
  CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY in chunk.metadata;

/** Each restatement of the run's requests a read yields, as their states. */
const requestStatesOf = (chunks: ReturnType<typeof timeless>[]) =>
  chunks
    .filter(isRequestsChunk)
    .map((chunk) =>
      chatLocalRunRequestsOf(
        "metadata" in chunk ? chunk.metadata : undefined,
      ).map(({ status }) => status),
    );

const isDocumentCall = (chunk: ReturnType<typeof timeless>) =>
  chunk.type === EventType.CUSTOM &&
  "name" in chunk &&
  chunk.name === CHAT_LOCAL_RUN_DOCUMENT_CALL_EVENT;

const OPEN_DOCUMENT = {
  workspaceId: "018f0000-0000-7000-8000-000000000001",
  entityId: "018f0000-0000-7000-8000-000000000002",
  fileFieldId: "018f0000-0000-7000-8000-000000000003",
};

/** Read until the run asked for both changes and the page heard of each. */
const documentCallsHeard = async (
  computer: ReturnType<typeof createComputer>,
  source: AsyncIterable<StreamChunk>,
) => {
  const heard: ReturnType<typeof timeless>[] = [];
  computer.askForChange("call-1");
  for await (const chunk of source) {
    const read = timeless(chunk);
    if (!isDocumentCall(read)) {
      continue;
    }
    heard.push(read);
    if (heard.length === 1) {
      computer.askForChange("call-2");
    } else {
      computer.finish();
    }
  }
  return heard;
};

describe("a change the run asks for in its open document", () => {
  test.each(["started", "adopted"] as const)(
    "is told to the page once, by its id alone, in a read that %s the run",
    async (kind) => {
      const computer = createComputer();
      computer.bindDocument(OPEN_DOCUMENT);
      const source = kind === "started" ? localSource : adoptedSource;
      const heard = await documentCallsHeard(
        computer,
        source(computer)(new AbortController().signal),
      );
      expect(heard).toMatchObject(
        ["call-1", "call-2"].map((callId) => ({
          value: { callId, document: OPEN_DOCUMENT },
        })),
      );
      expect(heard).toHaveLength(2);
    },
  );
});

describe("a local turn another task adopted", () => {
  test.each(["started", "adopted"] as const)(
    "reports only completed answers under the durable identity of a %s run",
    async (kind) => {
      for (const outcome of [
        "completed",
        "cancelled",
        "failed",
        "without_chunk",
      ] as const) {
        const computer = createComputer();
        const chunks = outcome === "without_chunk" ? [] : await turnChunks();
        computer.events(
          chunks.map((chunk) =>
            outcome === "cancelled" && chunk.type === EventType.RUN_FINISHED
              ? { ...chunk, outcome: { type: "cancelled" as const } }
              : chunk,
          ),
        );
        computer.finish(outcome === "failed" ? "failed" : "completed");
        if (kind === "adopted") {
          computer.releaseAt(0);
        }
        const ids: string[] = [];
        const source = kind === "started" ? localSource : adoptedSource;
        await readAll(
          source(computer, (id) => {
            ids.push(id);
          })(new AbortController().signal),
        );
        expect(ids).toEqual(
          outcome === "cancelled" || outcome === "failed"
            ? []
            : [RUNNER_RUN_ID],
        );
      }
    },
  );

  test("reads on as the uninterrupted read would, from every cut", async () => {
    const chunks = await turnChunks();
    const whole = await uninterruptedRead(chunks);
    // Every position a released reader can stop at: before any event, after
    // each one, and with only the run's own end left to read.
    for (let cut = 0; cut <= chunks.length; cut += 1) {
      const before = await readThrough(chunks, cut);
      const { computer, read } = await adoptedRead(chunks, cut);

      // A page rejoining the log sees progress at once.
      expect(read.at(0)).toMatchObject({
        type: EventType.CUSTOM,
        name: CHAT_LOCAL_RUN_COMPUTER_EVENT,
        value: { status: "connected" },
      });
      // What the released read yielded, then what the adopted one yields,
      // is what one read yields: nothing missing, nothing twice, and no
      // second run start.
      expect([...answerOf(before), ...answerOf(read)]).toEqual(answerOf(whole));
      expect(computer.queued.interrupts).toBe(0);
    }
  });

  test("a result after the cut belongs to the call opened before it", async () => {
    const chunks = await turnChunks();
    const opened = chunks.findIndex(
      (chunk) => chunk.type === EventType.TOOL_CALL_START,
    );
    expect(opened).toBeGreaterThan(-1);
    const { read } = await adoptedRead(chunks, opened + 1);

    expect(
      read.some(
        (chunk) =>
          chunk.type === EventType.TOOL_CALL_RESULT &&
          chunk.toolCallId.endsWith(toolCall.id),
      ),
    ).toBe(true);
  });

  test("a read released while an approval waits hands the adopter the pending request, which it closes once the run reports it", async () => {
    const chunks = await harnessChunks([
      {
        type: "session.started",
        sessionId: harnessSessionId("session-adopted-ask"),
        continuation: { type: "fresh" },
      },
      {
        type: "approval.requested",
        request: {
          requestId: REQUEST_ID,
          kind: "command",
          toolCall,
          paths: [],
          fields: [],
          grants: [],
          lasting: null,
          toolNamedBy: "harness",
          reason: "Run the test suite",
          options: [
            { id: "accept", decision: "approve" },
            { id: "decline", decision: "deny" },
          ],
        },
      },
      { type: "interaction.resolved", requestId: REQUEST_ID },
      {
        type: "tool.completed",
        toolCall,
        result: { content: "12 pass", status: "succeeded" },
      },
      { type: "text.completed", messageId: "answer", text: "All tests pass." },
      { type: "turn.completed", usage: null, boundary: null },
    ]);
    const cut = chunks.findIndex(isAsk) + 1;
    expect(cut).toBeGreaterThan(0);
    const before = await readThrough(chunks, cut);
    const { computer, read } = await adoptedRead(chunks, cut);

    // The released read showed the request waiting on the member.
    expect(requestStatesOf(before)).toEqual([["pending"]]);
    // The adopter folded the request from the run's events: it does not
    // open it again, and the run's report closes it.
    expect(requestStatesOf(read)).toEqual([["resolved"]]);
    const closed = read.findLast(isRequestsChunk);
    expect(
      closed !== undefined && "metadata" in closed
        ? chatLocalRunRequestsOf(closed.metadata)
        : [],
    ).toMatchObject([
      {
        requestId: REQUEST_ID,
        status: "resolved",
        ask: { kind: "approval", approvalKind: "command" },
      },
    ]);
    // Together they read as one uninterrupted read.
    expect([...answerOf(before), ...answerOf(read)]).toEqual(
      answerOf(await uninterruptedRead(chunks)),
    );
    expect(computer.queued.interrupts).toBe(0);
  });
});

/**
 * Run a turn through `localSource`, request hand-over right after `trigger`
 * is yielded, then adopt and finish reading. Returns the pre-release chunks
 * (excluding the release marker), the adopted chunks, and the recorded
 * `chatReadSeq` where the release stopped.
 */
const releaseOnChunkAndAdopt = async ({
  chunks,
  trigger,
}: {
  chunks: readonly StreamChunk[];
  trigger: (chunk: StreamChunk) => boolean;
}) => {
  const computer = createComputer();
  computer.events(chunks);
  computer.finish();

  const handOver = new AbortController();
  const before: StreamChunk[] = [];
  let sawRelease = false;
  for await (const chunk of localSource(computer)(
    new AbortController().signal,
    handOver.signal,
  )) {
    if (isChatTurnReleasedChunk(chunk)) {
      sawRelease = true;
      continue;
    }
    before.push(chunk);
    if (!handOver.signal.aborted && trigger(chunk)) {
      handOver.abort();
    }
  }
  const stoppedAt = computer.chatReadSeq();
  const after = await readAll(
    adoptedSource(computer)(new AbortController().signal),
  );
  return {
    after,
    before: before.map(timeless),
    computer,
    sawRelease,
    stoppedAt,
  };
};

describe("releaseGate waits for complete refs before releasing", () => {
  const refCases = [
    {
      name: "inside a #stella-mat ref",
      open: "See [M](#stella-mat:mat_1",
      close: ") next.",
      tail: " Done.",
    },
    {
      name: "inside a partial #st marker",
      open: "See [M](#st",
      close: "ella-workspace-ref=mat_1) next.",
      tail: " Done.",
    },
    {
      name: "inside an open link title",
      open: 'See [S](#stella-source-ref=src_1 "clause',
      close: ' 4") next.',
      tail: " Done.",
    },
    {
      name: "right after C#",
      open: "Use C#",
      close: " for this.",
      tail: " Done.",
    },
  ];

  for (const { name, open, close, tail } of refCases) {
    test(`waits when hand-over is requested ${name}`, async () => {
      const chunks: StreamChunk[] = [
        {
          type: EventType.TEXT_MESSAGE_START,
          messageId: "answer",
          role: "assistant",
          timestamp: 1,
        },
        {
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: "answer",
          delta: open,
          timestamp: 2,
        },
        {
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: "answer",
          delta: close,
          timestamp: 3,
        },
        {
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: "answer",
          delta: tail,
          timestamp: 4,
        },
        {
          type: EventType.TEXT_MESSAGE_END,
          messageId: "answer",
          timestamp: 5,
        },
        {
          type: EventType.RUN_FINISHED,
          runId: "r1",
          threadId: "desktop-thread",
          timestamp: 6,
        },
      ];
      const whole = await uninterruptedRead(chunks);
      const result = await releaseOnChunkAndAdopt({
        chunks,
        trigger: (chunk) =>
          chunk.type === EventType.TEXT_MESSAGE_CONTENT && chunk.delta === open,
      });

      expect(result.sawRelease).toBe(true);
      // Stopped right after the completing delta (seq 3), before `tail` (seq 4).
      expect(result.stoppedAt).toBe(3);
      expect([...answerOf(result.before), ...answerOf(result.after)]).toEqual(
        answerOf(whole),
      );
      expect(result.computer.queued.interrupts).toBe(0);
    });
  }

  test("waits when hand-over is requested inside an incomplete ref in reasoning", async () => {
    const chunks: StreamChunk[] = [
      {
        type: EventType.REASONING_MESSAGE_START,
        messageId: "thought",
        role: "reasoning",
        timestamp: 1,
      },
      {
        type: EventType.REASONING_MESSAGE_CONTENT,
        messageId: "thought",
        delta: "Checking [M](#stella-mat:mat_1",
        timestamp: 2,
      },
      {
        type: EventType.REASONING_MESSAGE_CONTENT,
        messageId: "thought",
        delta: ") now.",
        timestamp: 3,
      },
      {
        type: EventType.REASONING_MESSAGE_CONTENT,
        messageId: "thought",
        delta: " Moving on.",
        timestamp: 4,
      },
      {
        type: EventType.REASONING_MESSAGE_END,
        messageId: "thought",
        timestamp: 5,
      },
      {
        type: EventType.RUN_FINISHED,
        runId: "r1",
        threadId: "desktop-thread",
        timestamp: 6,
      },
    ];
    const whole = await uninterruptedRead(chunks);
    const result = await releaseOnChunkAndAdopt({
      chunks,
      trigger: (chunk) =>
        chunk.type === EventType.REASONING_MESSAGE_CONTENT &&
        chunk.delta.includes("#stella-mat:mat_1"),
    });

    expect(result.sawRelease).toBe(true);
    expect(result.stoppedAt).toBe(3);
    expect([...answerOf(result.before), ...answerOf(result.after)]).toEqual(
      answerOf(whole),
    );
  });

  test("TEXT_MESSAGE_END opens the gate after trailing '#' or incomplete ref", async () => {
    const chunks: StreamChunk[] = [
      {
        type: EventType.TEXT_MESSAGE_START,
        messageId: "answer",
        role: "assistant",
        timestamp: 1,
      },
      {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: "answer",
        delta: "Use C#",
        timestamp: 2,
      },
      {
        type: EventType.TEXT_MESSAGE_END,
        messageId: "answer",
        timestamp: 3,
      },
      {
        type: EventType.TEXT_MESSAGE_START,
        messageId: "answer-2",
        role: "assistant",
        timestamp: 4,
      },
      {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: "answer-2",
        delta: "Next part.",
        timestamp: 5,
      },
      {
        type: EventType.TEXT_MESSAGE_END,
        messageId: "answer-2",
        timestamp: 6,
      },
      {
        type: EventType.RUN_FINISHED,
        runId: "r1",
        threadId: "desktop-thread",
        timestamp: 7,
      },
    ];
    const whole = await uninterruptedRead(chunks);
    const result = await releaseOnChunkAndAdopt({
      chunks,
      trigger: (chunk) =>
        chunk.type === EventType.TEXT_MESSAGE_CONTENT &&
        chunk.delta === "Use C#",
    });

    expect(result.sawRelease).toBe(true);
    expect(result.stoppedAt).toBe(3);
    expect([...answerOf(result.before), ...answerOf(result.after)]).toEqual(
      answerOf(whole),
    );
  });

  test("a tool call clears open text state and releases once its input ends", async () => {
    const chunks: StreamChunk[] = [
      {
        type: EventType.TEXT_MESSAGE_START,
        messageId: "answer",
        role: "assistant",
        timestamp: 1,
      },
      {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: "answer",
        delta: "Use C#",
        timestamp: 2,
      },
      {
        type: EventType.TOOL_CALL_START,
        toolCallId: "call_1",
        toolCallName: "command_execution",
        timestamp: 3,
      },
      {
        type: EventType.TOOL_CALL_ARGS,
        toolCallId: "call_1",
        delta: '{"command":"bun test"}',
        timestamp: 4,
      },
      {
        type: EventType.TOOL_CALL_END,
        toolCallId: "call_1",
        timestamp: 5,
      },
      {
        type: EventType.TOOL_CALL_RESULT,
        messageId: "result_1",
        toolCallId: "call_1",
        content: "ok",
        timestamp: 6,
      },
      {
        type: EventType.RUN_FINISHED,
        runId: "r1",
        threadId: "desktop-thread",
        timestamp: 7,
      },
    ];
    const whole = await uninterruptedRead(chunks);
    const result = await releaseOnChunkAndAdopt({
      chunks,
      trigger: (chunk) =>
        chunk.type === EventType.TEXT_MESSAGE_CONTENT &&
        chunk.delta === "Use C#",
    });

    expect(result.sawRelease).toBe(true);
    // Waited past TOOL_CALL_START (3) and TOOL_CALL_ARGS (4), released at TOOL_CALL_END (5).
    expect(result.stoppedAt).toBe(5);
    expect([...answerOf(result.before), ...answerOf(result.after)]).toEqual(
      answerOf(whole),
    );
  });

  test("a question interrupt opens the gate after an incomplete text tail", async () => {
    const questionCall = {
      id: "q_1",
      name: CHAT_LOCAL_RUN_QUESTION_TOOL,
      input: { questions: [] },
    };
    const chunks = await harnessChunks([
      {
        type: "session.started",
        sessionId: harnessSessionId("session-gate-ask"),
        continuation: { type: "fresh" },
      },
      { type: "text.delta", messageId: "answer", delta: "Use C#" },
      {
        type: "question.requested",
        request: {
          requestId: REQUEST_ID,
          toolCall: questionCall,
          questions: [
            {
              id: "law",
              header: "Governing law",
              prompt: "Which law governs the lease?",
              options: [{ label: "Czech", description: "Czech Civil Code" }],
              allowsFreeText: false,
              multiSelect: false,
              secret: false,
            },
          ],
          answerWith: "response",
        },
      },
      { type: "interaction.resolved", requestId: REQUEST_ID },
      {
        type: "tool.completed",
        toolCall: questionCall,
        result: { content: "Czech", status: "succeeded" },
      },
      { type: "text.completed", messageId: "answer", text: "Done." },
      { type: "turn.completed", usage: null, boundary: null },
    ]);
    const whole = await uninterruptedRead(chunks);
    const askSeq = chunks.findIndex(isAsk) + 1;
    const result = await releaseOnChunkAndAdopt({
      chunks,
      trigger: (chunk) =>
        chunk.type === EventType.TEXT_MESSAGE_CONTENT &&
        chunk.delta === "Use C#",
    });

    expect(result.sawRelease).toBe(true);
    expect(result.stoppedAt).toBe(askSeq);
    expect([...answerOf(result.before), ...answerOf(result.after)]).toEqual(
      answerOf(whole),
    );
  });
});

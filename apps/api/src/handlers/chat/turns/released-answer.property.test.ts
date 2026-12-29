import { EventType } from "@tanstack/ai";
import type { StreamChunk } from "@tanstack/ai";
import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  type ChatSourceCitationTarget,
  toChatCellCitationHref,
  toChatResourceHref,
  toChatSourceCitationHref,
} from "@stll/api-contract";
import { CHAT_TOOL_EXECUTOR_METADATA_KEY } from "@stll/api-contract/chat";
import { keyReasoningSteps } from "@stll/api-contract/reasoning-steps";
import { assertProperty } from "@stll/property-testing";

import {
  chatMessageContentFromMessage,
  toPersistableChatMessage,
} from "@/api/handlers/chat/chat-message-parts";
import { clientMessageFromPageRow } from "@/api/handlers/chat/message-page";
import {
  processServerChatStream,
  toChatMessage,
  transformClientVisibleStream,
} from "@/api/handlers/chat/stream-chat";
import { createChatMessageIdMapper } from "@/api/handlers/chat/stream-message-identity";
import { releasedTurnHistory } from "@/api/handlers/chat/turns/released-history";
import { answerToStore } from "@/api/handlers/chat/turns/settle";
import type {
  ChatPart,
  PersistableChatMessage,
} from "@/api/handlers/chat/types";
import { toSafeId } from "@/api/lib/branded-types";
import {
  CHAT_CELL_CITATION_REF_PREFIX,
  CHAT_ENTITY_REF_PREFIX,
  CHAT_SOURCE_CITATION_REF_PREFIX,
  CHAT_WORKSPACE_REF_PREFIX,
  createChatRefRegistry,
} from "@/api/lib/chat/ref-registry";
import { CHAT_REF_ENCODING } from "@/api/lib/chat/ref-token";
import { createStreamMessageCapture } from "@/api/lib/chat/stream-message-capture";
import type { PublicStreamChunk } from "@/api/lib/chat/tanstack-chat-runtime";
import {
  adoptedSource,
  createComputer,
  localSource,
  THREAD_ID,
  TURN_ID,
} from "@/api/tests/helpers/fake-local-computer";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

const WS_1 = toSafeId<"workspace">("11111111-1111-4111-8111-111111111111");
const WS_2 = toSafeId<"workspace">("22222222-2222-4222-8222-222222222222");
const ENT_1 = toSafeId<"entity">("33333333-3333-4333-8333-333333333333");
const ENT_2 = toSafeId<"entity">("44444444-4444-4444-8444-444444444444");
const PROP_1 = toSafeId<"property">("55555555-5555-4555-8555-555555555555");
const VER_1 = toSafeId<"entityVersion">("77777777-7777-4777-8777-777777777777");
const FIELD_1 = toSafeId<"field">("88888888-8888-4888-8888-888888888888");
const MSG_ID = toSafeId<"chatMessage">("66666666-6666-4666-8666-666666666666");

const setupRegistry = () => {
  const registry = createChatRefRegistry();
  const mat1 = registry.toMatterRef(WS_1);
  const mat2 = registry.toMatterRef(WS_2);
  const ent1 = registry.toEntityRef({ entityId: ENT_1, workspaceId: WS_1 });
  const ent2 = registry.toEntityRef({ entityId: ENT_2, workspaceId: WS_2 });
  const prop1 = registry.toPropertyRef(PROP_1);
  const srcTarget: ChatSourceCitationTarget = {
    type: "pdf-bates",
    bates: "BATES-001",
    entityId: ENT_1,
    entityVersionId: VER_1,
    fieldId: FIELD_1,
    pageNumber: 2,
    workspaceId: WS_1,
  };
  const srcHref = registry.toSourceCitationHref(srcTarget);
  const src1 = srcHref.slice(CHAT_SOURCE_CITATION_REF_PREFIX.length);
  return {
    registry,
    mat1,
    mat2,
    ent1,
    ent2,
    prop1,
    src1,
    canonical: {
      matter1: toChatResourceHref({
        type: "workspace",
        resource: { type: "workspace", id: WS_1 },
      }),
      entity1: toChatResourceHref({
        type: "entity",
        resource: { type: "entity", id: ENT_1 },
        location: {
          type: "workspace",
          workspace: { type: "workspace", id: WS_1 },
        },
      }),
      source1: toChatSourceCitationHref(srcTarget),
      cell1: toChatCellCitationHref({
        entityId: ENT_1,
        propertyId: PROP_1,
        workspaceId: WS_1,
      }),
    },
  };
};

const HARNESS_META = {
  [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "harness",
} as const;

const contextOf = ({
  owningAssistantMessage,
  registry,
}: {
  owningAssistantMessage: PersistableChatMessage | undefined;
  registry: ReturnType<typeof createChatRefRegistry>;
}) => ({
  refs: {
    accessibleWorkspaceIds: new Set<string>([WS_1, WS_2]),
    observedBeforeRun: new Set<typeof WS_1>(),
    opaqueReadWorkspaceIds: [WS_1, WS_2],
    registry,
  },
  toolCalls: { ownership: "harness" as const },
  turn: { owningAssistantMessage },
});

const reloadRow = (row: PersistableChatMessage) =>
  clientMessageFromPageRow(
    {
      content: chatMessageContentFromMessage(row),
      createdAt: new Date("2026-12-25T00:00:00.000Z"),
      id: row.id,
      revision: 0,
      role: "assistant",
    },
    new Map(),
  );

/**
 * Run one segment of a local turn through the real read (`localSource` or
 * `adoptedSource` with its `releaseGate`) and `processServerChatStream`,
 * triggering hand-over once `shouldHandOver` matches an emitted chunk.
 */
const runRealSegment = async ({
  computer,
  handedAnswer,
  registry,
  shouldHandOver,
}: {
  computer: ReturnType<typeof createComputer>;
  handedAnswer: PersistableChatMessage | undefined;
  registry: ReturnType<typeof createChatRefRegistry>;
  shouldHandOver: (chunk: PublicStreamChunk) => boolean;
}) => {
  const handOver = new AbortController();
  const abort = new AbortController();
  const deadline = new AbortController();
  const initialMessages = handedAnswer === undefined ? [] : [handedAnswer];
  const { processor, message } = createStreamMessageCapture({
    initialMessages,
    capture: toChatMessage,
  });
  let released: ReturnType<typeof answerToStore> | undefined;
  let finished: ReturnType<typeof answerToStore> | undefined;

  const rawSource =
    handedAnswer === undefined
      ? localSource(computer)(abort.signal, handOver.signal)
      : adoptedSource(computer)(abort.signal, handOver.signal);

  const processed = processServerChatStream({
    abortSignal: abort.signal,
    answerSoFar: handedAnswer === undefined ? "none" : "released",
    deadlineSignal: deadline.signal,
    getResponseMessage: message,
    initialMessages,
    mapMessageId: createChatMessageIdMapper(() => MSG_ID),
    onFinish: (event) => {
      finished = answerToStore({
        context: contextOf({
          owningAssistantMessage: handedAnswer,
          registry,
        }),
        event: {
          handedAnswer,
          outcome: event.outcome,
          responseMessage: event.responseMessage,
        },
      });
    },
    onRelease: (responseMessage) => {
      released = answerToStore({
        context: contextOf({
          owningAssistantMessage: handedAnswer,
          registry,
        }),
        event: {
          handedAnswer,
          outcome: { type: "interrupted", reason: "owner-lost" },
          responseMessage,
        },
      });
    },
    processor,
    source: rawSource,
  });

  const chunks: PublicStreamChunk[] = [];
  for await (const chunk of processed) {
    chunks.push(chunk);
    if (!handOver.signal.aborted && shouldHandOver(chunk)) {
      handOver.abort();
    }
  }
  return { chunks, finished, released };
};

/** The chunks one task shows its turn's viewers of what it read. */
const presentSegment = ({
  chunks,
  handedAnswer,
  registry,
}: {
  chunks: readonly PublicStreamChunk[];
  handedAnswer: PersistableChatMessage | undefined;
  registry: ReturnType<typeof createChatRefRegistry>;
}) =>
  transformClientVisibleStream({
    resolveAssistantTextRefs: registry.resolveAssistantTextRefs,
    resolveAssistantValueRefs: registry.resolveAssistantValueRefs,
    continuedAnswer: handedAnswer,
    source: (async function* () {
      yield* chunks;
    })(),
    storedHistory:
      handedAnswer === undefined
        ? {
            rewrittenOnAcceptance: [],
            loadServed: async () => await Promise.resolve(Result.ok(new Map())),
          }
        : releasedTurnHistory({
            history: {
              existingIds: new Set([handedAnswer.id]),
              messages: [handedAnswer],
            },
            member: {
              recordAuditEvent: async () => {},
              safeDb: createScopedDbMock({}).safeDb,
            },
            turn: {
              execution: { id: TURN_ID, executionId: "execution" },
              owningAssistantMessage: handedAnswer,
              sendMode: null,
              threadId: THREAD_ID,
              userId: toSafeId<"user">("user_bound"),
              workspaceId: null,
            },
          }),
  });

/** Matches the `count`th chunk it is asked about, or none. */
const afterChunks = (count: number | undefined) => {
  let emitted = 0;
  return () => {
    emitted += 1;
    return emitted === count;
  };
};

/** A page that stays connected: the parts it holds, as it would store them. */
const createViewer = () => {
  const { processor } = createStreamMessageCapture({
    initialMessages: [],
    capture: toChatMessage,
  });
  return {
    read: (chunk: StreamChunk) => {
      const received = structuredClone(chunk);
      if (received.type === EventType.MESSAGES_SNAPSHOT) {
        // As the page does with every snapshot (`keepReasoningSteps`).
        keyReasoningSteps(received.messages);
      }
      processor.processChunk(received);
    },
    parts: (): ChatPart[] => {
      const answer = processor.getMessages().find(({ id }) => id === MSG_ID);
      return answer === undefined ? [] : (toChatMessage(answer)?.parts ?? []);
    },
  };
};

describe("released answer ref resolution properties", () => {
  test("keeps stored canonical source and cell links in tool-call arguments when state or output changes on adoption", () => {
    const setup = setupRegistry();
    const rawArgs = JSON.stringify({
      source: `[s](${CHAT_SOURCE_CITATION_REF_PREFIX}${setup.src1})`,
      cell: `[c](${CHAT_CELL_CITATION_REF_PREFIX}${setup.ent1}:${setup.prop1})`,
    });
    const inputCompleteCall: ChatPart = {
      arguments: rawArgs,
      id: "call_canonical_args",
      input: JSON.parse(rawArgs),
      name: "list_templates",
      state: "input-complete",
      type: "tool-call",
      metadata: HARNESS_META,
    };
    const released = answerToStore({
      context: contextOf({
        owningAssistantMessage: undefined,
        registry: setup.registry,
      }),
      event: {
        handedAnswer: undefined,
        outcome: { type: "interrupted", reason: "owner-lost" },
        responseMessage: toPersistableChatMessage({
          id: MSG_ID,
          parts: [inputCompleteCall],
          role: "assistant",
        }),
      },
    });
    if (released.isErr()) {
      panic(`Unexpected release error: ${released.error.message}`);
    }
    const storedCall = released.value.message.parts.at(0);
    if (storedCall?.type !== "tool-call") {
      panic("Expected tool-call after release");
    }
    expect(storedCall.arguments).toContain(setup.canonical.source1);
    expect(storedCall.arguments).toContain(setup.canonical.cell1);
    expect(storedCall.arguments).not.toContain("#stella-unresolved-ref");

    // Adopter receives output on the same call (arguments/input unchanged).
    const withOutput: ChatPart = {
      arguments: storedCall.arguments,
      id: storedCall.id,
      input: storedCall.input,
      metadata: HARNESS_META,
      name: "list_templates",
      output: { summary: `[M2](${CHAT_WORKSPACE_REF_PREFIX}${setup.mat2})` },
      state: "complete",
      type: "tool-call",
    };
    const settled = answerToStore({
      context: contextOf({
        owningAssistantMessage: released.value.message,
        registry: setup.registry,
      }),
      event: {
        handedAnswer: released.value.message,
        outcome: { type: "completed" },
        responseMessage: toPersistableChatMessage({
          id: MSG_ID,
          parts: [withOutput],
          role: "assistant",
        }),
      },
    });
    if (settled.isErr()) {
      panic(`Unexpected settle error: ${settled.error.message}`);
    }
    const finalCall = settled.value.message.parts.at(0);
    if (finalCall?.type !== "tool-call") {
      panic("Expected tool-call after settle");
    }
    expect(finalCall.arguments).toBe(storedCall.arguments);
    expect(finalCall.input).toEqual(storedCall.input);
    expect(finalCall.arguments).not.toContain("#stella-unresolved-ref");
    expect(JSON.stringify(finalCall.output)).toContain(
      `#stella-workspace=${WS_2}`,
    );
  });

  test("resolving a grown part preserves canonical links in its prefix and resolves new refs once", async () => {
    const setup = setupRegistry();
    const canonicalLinkArb = fc.constantFrom(
      `[M1](${setup.canonical.matter1})`,
      `[E1](${setup.canonical.entity1})`,
      `[S1](${setup.canonical.source1})`,
      `[C1](${setup.canonical.cell1})`,
    );
    const rawRefArb = fc.constantFrom(
      `[M2](${CHAT_WORKSPACE_REF_PREFIX}${setup.mat2})`,
      `[E2](${CHAT_ENTITY_REF_PREFIX}${setup.ent2})`,
      `[S1](${CHAT_SOURCE_CITATION_REF_PREFIX}${setup.src1})`,
      `[C1](${CHAT_CELL_CITATION_REF_PREFIX}${setup.ent1}:${setup.prop1})`,
    );
    await assertProperty(
      "resolving a grown part preserves canonical links in its prefix and resolves new refs once",
      fc.property(
        fc.array(canonicalLinkArb, { minLength: 1, maxLength: 4 }),
        fc.array(rawRefArb, { minLength: 1, maxLength: 4 }),
        (prefixLinks, suffixRefs) => {
          const prefixText = `${prefixLinks.join(" and ")} `;
          const suffixText = suffixRefs.join(" then ");
          const stored = toPersistableChatMessage({
            id: MSG_ID,
            metadata: {
              refEncoding: CHAT_REF_ENCODING.PERSISTED_RESOURCE_REFS_V2,
            },
            parts: [{ type: "text", content: prefixText }],
            role: "assistant",
          });
          const settled = answerToStore({
            context: contextOf({
              owningAssistantMessage: stored,
              registry: setup.registry,
            }),
            event: {
              handedAnswer: stored,
              outcome: { type: "completed" },
              responseMessage: toPersistableChatMessage({
                id: MSG_ID,
                parts: [
                  { type: "text", content: `${prefixText}${suffixText}` },
                ],
                role: "assistant",
              }),
            },
          });
          if (settled.isErr()) {
            panic(`Unexpected error: ${settled.error.message}`);
          }
          const out = settled.value.message.parts.at(0);
          expect(out?.type).toBe("text");
          if (out?.type !== "text") {
            return;
          }
          expect(out.content.startsWith(prefixText)).toBe(true);
          expect(out.content).not.toContain("#stella-unresolved-ref");
          expect(out.content).toBe(
            `${prefixText}${setup.registry.resolveAssistantTextRefs(suffixText)}`,
          );
        },
      ),
    );
  });

  test("a release at any place in a link title that names another ref stores what an unsplit read does", async () => {
    const setup = setupRegistry();
    const text = `See [a](${CHAT_ENTITY_REF_PREFIX}${setup.ent1} "see ${CHAT_ENTITY_REF_PREFIX}${setup.ent2} here") and more.`;
    const read = async (deltas: readonly string[], release: boolean) => {
      const computer = createComputer();
      computer.events([
        {
          type: EventType.TEXT_MESSAGE_START,
          messageId: "answer",
          role: "assistant",
        },
        ...deltas.map((delta): StreamChunk => ({
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: "answer",
          delta,
        })),
        { type: EventType.TEXT_MESSAGE_END, messageId: "answer" },
        {
          type: EventType.RUN_FINISHED,
          runId: "r1",
          threadId: "desktop-thread",
        },
      ]);
      computer.finish();
      const first = await runRealSegment({
        computer,
        handedAnswer: undefined,
        registry: setup.registry,
        shouldHandOver: (chunk) =>
          release && chunk.type === EventType.TEXT_MESSAGE_CONTENT,
      });
      const last =
        first.released === undefined
          ? first
          : await runRealSegment({
              computer,
              handedAnswer: first.released.unwrap().message,
              registry: setup.registry,
              shouldHandOver: () => false,
            });
      return {
        parts: last.finished?.unwrap().message.parts,
        releasedText: first.released?.unwrap().message.parts,
      };
    };
    const whole = await read([text], false);
    const releasedInTitle: number[] = [];
    for (let cut = 1; cut < text.length; cut += 1) {
      const continued = await read([text.slice(0, cut), text.slice(cut)], true);
      expect(continued.parts).toEqual(whole.parts);
      const released = continued.releasedText?.at(0);
      if (
        released?.type === "text" &&
        released.content.includes('"see ') &&
        !released.content.includes('here")')
      ) {
        releasedInTitle.push(cut);
      }
    }
    // The title was open at some of them, so the comparison is of that case.
    expect(releasedInTitle.length).toBeGreaterThan(0);
  });

  test("random splits through the real read with releaseGate at one to three releases equal the unsplit answer, refContext, live stream, and reload", async () => {
    const setup = setupRegistry();
    // Words a harness writes, each with links the model writes as refs.
    const texts = [
      [
        `See [M1](${CHAT_WORKSPACE_REF_PREFIX}${setup.mat1})`,
        `and [E2](${CHAT_ENTITY_REF_PREFIX}${setup.ent2})`,
        `and [S1](${CHAT_SOURCE_CITATION_REF_PREFIX}${setup.src1} "clause 4")`,
        `and [C1](${CHAT_CELL_CITATION_REF_PREFIX}${setup.ent1}:${setup.prop1}).`,
      ].join(" "),
      `Next [S1](${CHAT_SOURCE_CITATION_REF_PREFIX}${setup.src1}).`,
      "No link here.",
      `Or [a](${CHAT_ENTITY_REF_PREFIX}${setup.ent1} "see ${CHAT_ENTITY_REF_PREFIX}${setup.ent2} here").`,
      `Then [C1](${CHAT_CELL_CITATION_REF_PREFIX}${setup.ent1}:${setup.prop1})`,
    ] as const;
    const fullArgs = JSON.stringify({
      matter: setup.mat2,
      source: `[S1](${CHAT_SOURCE_CITATION_REF_PREFIX}${setup.src1})`,
    });
    const fullResultContent = JSON.stringify({
      found: `[M2](${CHAT_WORKSPACE_REF_PREFIX}${setup.mat2})`,
      quoted: `[S1](${CHAT_SOURCE_CITATION_REF_PREFIX}${setup.src1})`,
    });

    type Words = {
      type: "text" | "reasoning";
      content: string;
      /** Where the harness split them, as fractions of a thousand. */
      cuts: readonly number[];
      /** Whether the harness says these words end, or goes on without. */
      ends: boolean;
    };
    type Step =
      | { type: "call"; call: number; cut: number }
      | { type: "result"; call: number }
      | { type: "words"; words: Words };

    const split = (whole: string, cuts: readonly number[]): string[] => {
      const at = cuts
        .map((cut) => Math.floor((cut * whole.length) / 1000))
        .toSorted((left, right) => left - right);
      return [0, ...at]
        .map((start, index) => whole.slice(start, at.at(index)))
        .filter((piece) => piece.length > 0);
    };

    const chunksOf = (steps: readonly Step[]): StreamChunk[] => {
      const chunks = steps.flatMap((step, index): StreamChunk[] => {
        switch (step.type) {
          case "words": {
            const { content, cuts, ends, type } = step.words;
            const messageId = `${type}_${String(index)}`;
            if (type === "reasoning") {
              return [
                { type: EventType.REASONING_START, messageId },
                {
                  type: EventType.REASONING_MESSAGE_START,
                  messageId,
                  role: "reasoning",
                },
                {
                  type: EventType.REASONING_MESSAGE_CONTENT,
                  messageId,
                  delta: content,
                },
                { type: EventType.REASONING_MESSAGE_END, messageId },
                { type: EventType.REASONING_END, messageId },
              ];
            }
            return [
              {
                type: EventType.TEXT_MESSAGE_START,
                messageId,
                role: "assistant",
              },
              ...split(content, cuts).map((delta): StreamChunk => ({
                type: EventType.TEXT_MESSAGE_CONTENT,
                messageId,
                delta,
              })),
              ...(ends
                ? [{ type: EventType.TEXT_MESSAGE_END, messageId } as const]
                : []),
            ];
          }
          case "call": {
            const toolCallId = `call_${String(step.call)}`;
            return [
              {
                type: EventType.TOOL_CALL_START,
                toolCallId,
                toolCallName: "list_templates",
              },
              ...split(fullArgs, [step.cut]).map((delta): StreamChunk => ({
                type: EventType.TOOL_CALL_ARGS,
                toolCallId,
                delta,
              })),
              {
                type: EventType.TOOL_CALL_END,
                toolCallId,
                input: JSON.parse(fullArgs),
              },
            ];
          }
          case "result":
            return [
              {
                type: EventType.TOOL_CALL_RESULT,
                messageId: `result_${String(step.call)}`,
                toolCallId: `call_${String(step.call)}`,
                content: fullResultContent,
              },
            ];
          default:
            step satisfies never;
            return panic("Unhandled step");
        }
      });
      return [
        ...chunks,
        {
          type: EventType.RUN_FINISHED,
          runId: "r1",
          threadId: "desktop-thread",
        },
      ];
    };

    const cutArb = fc.integer({ min: 0, max: 1000 });
    const wordsArb: fc.Arbitrary<Words> = fc.record({
      type: fc.constantFrom("text", "text", "text", "reasoning"),
      content: fc.constantFrom(...texts),
      cuts: fc.array(cutArb, { maxLength: 3 }),
      ends: fc.boolean(),
    });
    // One to three calls, their results in any order after their call, and
    // words before, between and after all of them.
    const stepsArb = fc
      .integer({ min: 1, max: 3 })
      .chain((calls) =>
        fc.record({
          order: fc.shuffledSubarray(
            Array.from({ length: calls * 2 }, (_, index) => index % calls),
            { minLength: calls * 2 },
          ),
          argCut: cutArb,
          gaps: fc.array(fc.option(wordsArb, { nil: undefined, freq: 3 }), {
            minLength: calls * 2,
            maxLength: calls * 2,
          }),
          first: wordsArb,
        }),
      )
      .map(({ argCut, first, gaps, order }): Step[] => {
        const opened = new Set<number>();
        return [
          { type: "words", words: first },
          ...order.flatMap((call, index): Step[] => {
            const step: Step = opened.has(call)
              ? { type: "result", call }
              : { type: "call", call, cut: argCut };
            opened.add(call);
            const words = gaps.at(index);
            return words === undefined
              ? [step]
              : [step, { type: "words", words }];
          }),
        ];
      });

    const computerWith = (steps: readonly Step[]) => {
      const computer = createComputer();
      computer.events(chunksOf(steps));
      computer.finish();
      return computer;
    };
    const textOf = (parts: readonly ChatPart[]) =>
      parts
        .flatMap((part) => (part.type === "text" ? [part.content] : []))
        .join("");
    /** What the runs met, so a generator that stops reaching it fails. */
    const met = { releases: [0, 0, 0, 0], adoptedSnapshots: 0 };

    await assertProperty(
      "random splits through the real read with releaseGate at one to three releases equal the unsplit answer, refContext, live stream, and reload",
      fc.asyncProperty(
        stepsArb,
        // After how many of its chunks each read is asked to release.
        fc.array(fc.integer({ min: 1, max: 9 }), {
          minLength: 1,
          maxLength: 3,
        }),
        async (steps, releaseAfter) => {
          // Unsplit baseline through the exact same real read pipeline.
          const baseline = await runRealSegment({
            computer: computerWith(steps),
            handedAnswer: undefined,
            registry: setup.registry,
            shouldHandOver: () => false,
          });
          if (baseline.finished === undefined || baseline.finished.isErr()) {
            panic("Expected baseline to settle");
          }
          const unsplit = baseline.finished.value;

          const computer = computerWith(steps);
          const viewer = createViewer();
          let stored: PersistableChatMessage | undefined;
          let finalResult: ReturnType<typeof answerToStore> | undefined;
          const liveTextDeltas: string[] = [];
          let releases = 0;

          while (finalResult === undefined) {
            const segment = await runRealSegment({
              computer,
              handedAnswer: stored,
              registry: setup.registry,
              shouldHandOver: afterChunks(releaseAfter.at(releases)),
            });
            // Each task presents what it read to the viewers that stayed.
            for await (const chunk of presentSegment({
              chunks: segment.chunks,
              handedAnswer: stored,
              registry: setup.registry,
            })) {
              if (chunk.type === EventType.TEXT_MESSAGE_CONTENT) {
                liveTextDeltas.push(chunk.delta);
              }
              if (
                stored !== undefined &&
                chunk.type === EventType.MESSAGES_SNAPSHOT
              ) {
                met.adoptedSnapshots += 1;
              }
              viewer.read(chunk);
            }
            if (segment.released !== undefined) {
              if (segment.released.isErr()) {
                panic(
                  `Unexpected release error: ${segment.released.error.message}`,
                );
              }
              releases += 1;
              stored = segment.released.value.message;
              const reloadedAtRelease = reloadRow(stored);
              expect(reloadedAtRelease.parts).toEqual(stored.parts);
              expect(viewer.parts()).toEqual(reloadedAtRelease.parts);
            } else if (segment.finished !== undefined) {
              finalResult = segment.finished;
            } else {
              panic("Segment neither released nor finished");
            }
          }
          met.releases[releases] = (met.releases[releases] ?? 0) + 1;

          if (finalResult.isErr()) {
            panic(`Unexpected final error: ${finalResult.error.message}`);
          }
          const final = finalResult.value;
          expect(final.message.parts).toEqual(unsplit.message.parts);
          expect(final.message.metadata?.refContext).toEqual(
            unsplit.message.metadata?.refContext,
          );
          expect(final.workspaceIds.toSorted()).toEqual(
            unsplit.workspaceIds.toSorted(),
          );

          // Stayed-connected live viewer across all segments === reloaded === settled.
          const finalReload = reloadRow(final.message);
          expect(finalReload.parts).toEqual(unsplit.message.parts);
          expect(viewer.parts()).toEqual(finalReload.parts);
          expect(liveTextDeltas.join("")).toBe(textOf(unsplit.message.parts));
        },
      ),
      { numRuns: 300 },
    );
    expect(met.releases.slice(1).every((count) => count > 0)).toBe(true);
    expect(met.adoptedSnapshots).toBeGreaterThan(0);
  });
});

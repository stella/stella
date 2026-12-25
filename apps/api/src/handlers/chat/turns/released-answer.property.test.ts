import { EventType } from "@tanstack/ai";
import type { StreamChunk } from "@tanstack/ai";
import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import {
  type ChatSourceCitationTarget,
  toChatCellCitationHref,
  toChatResourceHref,
  toChatSourceCitationHref,
} from "@stll/api-contract";
import { CHAT_TOOL_EXECUTOR_METADATA_KEY } from "@stll/api-contract/chat";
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
} from "@/api/tests/helpers/fake-local-computer";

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

  test("resolving a grown part preserves canonical links in its prefix and resolves new refs once", () => {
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
    assertProperty(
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

  test("random splits through the real read with releaseGate at one to three releases equal the unsplit answer, refContext, live stream, and reload", async () => {
    const setup = setupRegistry();
    const fullText = [
      `See [M1](${CHAT_WORKSPACE_REF_PREFIX}${setup.mat1})`,
      `and [E2](${CHAT_ENTITY_REF_PREFIX}${setup.ent2})`,
      `and [S1](${CHAT_SOURCE_CITATION_REF_PREFIX}${setup.src1} "clause 4")`,
      `and [C1](${CHAT_CELL_CITATION_REF_PREFIX}${setup.ent1}:${setup.prop1}).`,
    ].join(" ");
    const fullArgs = JSON.stringify({
      matter: setup.mat2,
      source: `[S1](${CHAT_SOURCE_CITATION_REF_PREFIX}${setup.src1})`,
    });
    const fullResultContent = JSON.stringify({
      found: `[M2](${CHAT_WORKSPACE_REF_PREFIX}${setup.mat2})`,
    });

    const buildChunks = (
      textSplits: readonly number[],
      argSplit: number,
    ): StreamChunk[] => {
      const cuts = [0, ...textSplits, fullText.length];
      const textChunks: StreamChunk[] = [];
      let ts = 2;
      for (let i = 0; i < cuts.length - 1; i += 1) {
        const start = cuts[i] ?? 0;
        const end = cuts[i + 1] ?? fullText.length;
        if (end > start) {
          textChunks.push({
            type: EventType.TEXT_MESSAGE_CONTENT,
            messageId: "answer",
            delta: fullText.slice(start, end),
            timestamp: ts,
          });
          ts += 1;
        }
      }
      return [
        {
          type: EventType.TEXT_MESSAGE_START,
          messageId: "answer",
          role: "assistant",
          timestamp: 1,
        },
        ...textChunks,
        {
          type: EventType.TEXT_MESSAGE_END,
          messageId: "answer",
          timestamp: ts,
        },
        {
          type: EventType.TOOL_CALL_START,
          toolCallId: "call_1",
          toolCallName: "list_templates",
          timestamp: ts + 1,
        },
        {
          type: EventType.TOOL_CALL_ARGS,
          toolCallId: "call_1",
          delta: fullArgs.slice(0, argSplit),
          timestamp: ts + 2,
        },
        {
          type: EventType.TOOL_CALL_ARGS,
          toolCallId: "call_1",
          delta: fullArgs.slice(argSplit),
          timestamp: ts + 3,
        },
        {
          type: EventType.TOOL_CALL_END,
          toolCallId: "call_1",
          timestamp: ts + 4,
        },
        {
          type: EventType.TOOL_CALL_RESULT,
          messageId: "result_1",
          toolCallId: "call_1",
          content: fullResultContent,
          timestamp: ts + 5,
        },
        {
          type: EventType.RUN_FINISHED,
          runId: "r1",
          threadId: "desktop-thread",
          timestamp: ts + 6,
        },
      ];
    };

    // Unsplit baseline through the exact same real read pipeline.
    const baselineComputer = createComputer();
    baselineComputer.events(buildChunks([], Math.floor(fullArgs.length / 2)));
    baselineComputer.finish();
    const baseline = await runRealSegment({
      computer: baselineComputer,
      handedAnswer: undefined,
      registry: setup.registry,
      shouldHandOver: () => false,
    });
    if (baseline.finished === undefined || baseline.finished.isErr()) {
      panic("Expected baseline to settle");
    }
    const unsplit = baseline.finished.value;
    const unsplitFirst = unsplit.message.parts.at(0);
    if (unsplitFirst?.type !== "text") {
      panic("Expected text part in unsplit");
    }
    const expectedText = unsplitFirst.content;

    await assertProperty(
      "random splits through the real read with releaseGate at one to three releases equal the unsplit answer, refContext, live stream, and reload",
      fc.asyncProperty(
        fc.integer({ min: 1, max: 3 }),
        fc.integer({ min: 1, max: fullText.length - 1 }),
        fc.integer({ min: 1, max: fullText.length - 1 }),
        fc.integer({ min: 1, max: fullArgs.length - 1 }),
        async (releaseCount, s1, s2, argSplit) => {
          const textSplits = [s1, s2].toSorted((x, y) => x - y);
          const chunks = buildChunks(textSplits, argSplit);
          const computer = createComputer();
          computer.events(chunks);
          computer.finish();

          // Request hand-over at 1..3 points (inside text deltas and inside
          // tool-call args so `releaseGate` must hold until refs/args finish).
          const allTriggers: ((chunk: PublicStreamChunk) => boolean)[] = [
            (chunk) => chunk.type === EventType.TEXT_MESSAGE_CONTENT,
            (chunk) => chunk.type === EventType.TOOL_CALL_ARGS,
            (chunk) => chunk.type === EventType.TOOL_CALL_END,
          ];
          const triggers = allTriggers.slice(0, releaseCount);

          let stored: PersistableChatMessage | undefined;
          let finalResult: ReturnType<typeof answerToStore> | undefined;
          const allEmitted: PublicStreamChunk[] = [];
          let triggerIndex = 0;

          while (finalResult === undefined) {
            const trigger = triggers[triggerIndex];
            triggerIndex += 1;
            const segment = await runRealSegment({
              computer,
              handedAnswer: stored,
              registry: setup.registry,
              shouldHandOver: trigger ?? (() => false),
            });
            allEmitted.push(...segment.chunks);
            if (segment.released !== undefined) {
              if (segment.released.isErr()) {
                panic(
                  `Unexpected release error: ${segment.released.error.message}`,
                );
              }
              stored = segment.released.value.message;
              const reloadedAtRelease = reloadRow(stored);
              expect(reloadedAtRelease.parts).toEqual(stored.parts);
            } else if (segment.finished !== undefined) {
              finalResult = segment.finished;
            } else {
              panic("Segment neither released nor finished");
            }
          }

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
          const liveTextDeltas: string[] = [];
          const liveStream = transformClientVisibleStream({
            resolveAssistantTextRefs: setup.registry.resolveAssistantTextRefs,
            resolveAssistantValueRefs: setup.registry.resolveAssistantValueRefs,
            source: (async function* () {
              yield* allEmitted;
            })(),
            storedHistory: {
              rewrittenOnAcceptance: [],
              loadServed: async () =>
                await Promise.resolve(Result.ok(new Map())),
            },
          });
          for await (const chunk of liveStream) {
            if (chunk.type === EventType.TEXT_MESSAGE_CONTENT) {
              liveTextDeltas.push(chunk.delta);
            }
          }
          const finalReload = reloadRow(final.message);
          expect(finalReload.parts).toEqual(unsplit.message.parts);
          expect(liveTextDeltas.join("")).toBe(expectedText);
        },
      ),
      { numRuns: 30 },
    );
  });
});

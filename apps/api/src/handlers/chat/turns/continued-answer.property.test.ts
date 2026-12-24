import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import * as v from "valibot";

import { RESOURCE_TYPE, resourceRef } from "@stll/api-contract";
import { CHAT_TOOL_EXECUTOR_METADATA_KEY } from "@stll/api-contract/chat";
import { assertProperty } from "@stll/property-testing";

import { toPersistableChatMessage } from "@/api/handlers/chat/chat-message-parts";
import { ChatTurnOffer } from "@/api/handlers/chat/tools/chat-turn-offer";
import { hydrateRegistryToolInputRefs } from "@/api/handlers/chat/tools/registry-adapter/input-ref-hydration";
import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import { answerToStore } from "@/api/handlers/chat/turns/settle";
import type {
  ChatPart,
  PersistableChatMessage,
} from "@/api/handlers/chat/types";
import { toSafeId } from "@/api/lib/branded-types";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import {
  CHAT_REF_ENCODING,
  CHAT_REF_INPUT_STATE,
} from "@/api/lib/chat/ref-token";

type ToolCallPart = Extract<
  ChatPart,
  { name: `mcp__${string}`; type: "tool-call" }
>;
type ToolResultPart = Extract<ChatPart, { type: "tool-result" }>;
type CallAndResult = { call: ToolCallPart; result?: ToolResultPart };

const OFFERED_TOOL_NAME = "mcp__register__rename";
/** A tool of the turn that made the call; this one does not offer it. */
const EARLIER_TOOL_NAME = "mcp__register__look_up";
const offer = await ChatTurnOffer.of({
  connectorTools: undefined,
  place: "cloud",
  sandboxRun: undefined,
  tools: {
    [OFFERED_TOOL_NAME]: {
      name: OFFERED_TOOL_NAME,
      description: "A tool that takes and returns a name",
      inputSchema: toTanStackToolSchema(v.strictObject({ name: v.string() })),
      outputSchema: toTanStackToolSchema(v.strictObject({ name: v.string() })),
    },
  },
});

const STOPPED = { type: "cancelled", reason: "user-stop" } as const;
const ANSWER_ID = toSafeId<"chatMessage">("msg_continued_answer");
const answerOf = (parts: ChatPart[]): PersistableChatMessage =>
  toPersistableChatMessage({ id: ANSWER_ID, role: "assistant", parts });

/** Every name reads alike once prepared, so parts differ by place alone. */
const prepare = (name: string, prepared: boolean) =>
  prepared ? "[PERSON_1]" : name;
const written = (name: string) => `${name}, amended`;

const callOf = ({
  id,
  name,
  state,
  tool,
}: {
  id: string;
  name: string;
  state: ToolCallPart["state"];
  tool: ToolCallPart["name"];
}): ToolCallPart => ({
  arguments: JSON.stringify({ name }),
  id,
  input: { name },
  name: tool,
  state,
  type: "tool-call",
});
const unread = ({ input: _input, ...call }: ToolCallPart): ToolCallPart => call;
/** A call cut off inside its arguments. */
const cutOff = (call: ToolCallPart): ToolCallPart => ({
  ...unread(call),
  arguments: call.arguments.slice(0, -2),
});
const withOutput = (call: ToolCallPart, name: string): ToolCallPart => ({
  ...call,
  output: { name },
  state: "complete",
});
const resultOf = (toolCallId: string, name: string): ToolResultPart => ({
  content: JSON.stringify({ name }),
  state: "complete",
  toolCallId,
  type: "tool-result",
});

/** What a run did with a call it was handed, by how the call stood. */
const callShape = fc.oneof(
  fc.record({
    stands: fc.constant("unfinished" as const),
    run: fc.constantFrom("left", "read on", "finished"),
  }),
  // Its arguments arrived whole and were never read.
  fc.record({
    stands: fc.constant("unread" as const),
    run: fc.constantFrom("left", "finished"),
  }),
  fc.record({
    stands: fc.constant("open" as const),
    run: fc.constantFrom("left", "answered"),
  }),
  fc.record({
    stands: fc.constant("answered" as const),
    run: fc.constantFrom("left", "answered"),
  }),
);
const partName = fc.constantFrom("Novák", "Dvořák");
const handedPart = fc.oneof(
  fc.record({
    type: fc.constant("text" as const),
    name: partName,
    prepared: fc.boolean(),
    changed: fc.boolean(),
  }),
  fc.record({
    type: fc.constant("call" as const),
    name: partName,
    prepared: fc.boolean(),
    shape: callShape,
  }),
);

type HandedPart =
  typeof handedPart extends fc.Arbitrary<infer Part> ? Part : never;

/** One part of the answer as stored, as handed, as the run ended with it, and
 *  as the thread is to hold it then. */
type Told = {
  stored: ChatPart[];
  handed: ChatPart[];
  ended: ChatPart[];
  expected: ChatPart[];
};
const partsOf = ({ call, result }: CallAndResult): ChatPart[] =>
  result === undefined ? [call] : [call, result];

const tellCall = (
  id: string,
  { name, prepared, shape }: Extract<HandedPart, { type: "call" }>,
): Told => {
  // A call the run left may name a tool this turn does not offer.
  const tool = shape.run === "left" ? EARLIER_TOOL_NAME : OFFERED_TOOL_NAME;
  const handedName = prepare(name, prepared);
  const wrote = written(handedName);
  const tell = (
    copyOf: (called: string) => CallAndResult,
    ran: (handed: CallAndResult) => CallAndResult,
    keeps: (stored: CallAndResult, ended: CallAndResult) => CallAndResult = (
      _stored,
      ended,
    ) => ended,
  ): Told => {
    const stored = copyOf(name);
    const handed = copyOf(handedName);
    const ended = shape.run === "left" ? handed : ran(handed);
    return {
      stored: partsOf(stored),
      handed: partsOf(handed),
      ended: partsOf(ended),
      expected: partsOf(shape.run === "left" ? stored : keeps(stored, ended)),
    };
  };
  const keepsArguments = (stored: CallAndResult, ended: CallAndResult) => ({
    ...ended,
    call: {
      ...ended.call,
      arguments: stored.call.arguments,
      input: stored.call.input,
    },
  });
  switch (shape.stands) {
    case "unfinished":
      return tell(
        (called) => ({
          call: cutOff(
            callOf({ id, name: called, state: "input-streaming", tool }),
          ),
        }),
        ({ call }) =>
          shape.run === "read on"
            ? { call: { ...call, arguments: `${call.arguments}, amen` } }
            : {
                call: withOutput(
                  callOf({ id, name: wrote, state: "complete", tool }),
                  wrote,
                ),
                result: resultOf(id, wrote),
              },
      );
    case "unread":
      return tell(
        (called) => ({
          call: unread(
            callOf({ id, name: called, state: "input-streaming", tool }),
          ),
        }),
        () => ({
          call: withOutput(
            callOf({ id, name: handedName, state: "complete", tool }),
            wrote,
          ),
          result: resultOf(id, wrote),
        }),
      );
    case "open":
      return tell(
        (called) => ({
          call: callOf({ id, name: called, state: "input-complete", tool }),
        }),
        ({ call }) => ({
          call: withOutput(call, wrote),
          result: resultOf(id, wrote),
        }),
        keepsArguments,
      );
    case "answered":
      return tell(
        (called) => ({
          call: withOutput(
            callOf({ id, name: called, state: "complete", tool }),
            called,
          ),
          result: resultOf(id, called),
        }),
        ({ call }) => ({
          call: withOutput(call, wrote),
          result: resultOf(id, wrote),
        }),
        keepsArguments,
      );
    default:
      shape satisfies never;
      return panic("Unhandled call shape");
  }
};

const tellPart = (index: number, part: HandedPart): Told => {
  if (part.type === "call") {
    return tellCall(`call-${index}`, part);
  }
  const stored = { type: "text", content: part.name } as const;
  const handed = {
    type: "text",
    content: prepare(part.name, part.prepared),
  } as const;
  const ended = part.changed
    ? ({ type: "text", content: written(handed.content) } as const)
    : handed;
  return {
    stored: [stored],
    handed: [handed],
    ended: [ended],
    expected: [part.changed ? ended : stored],
  };
};

/** `part` as an executor of `ownership` leaves it. */
const ranBy =
  (ownership: "cloud" | "harness") =>
  (part: ChatPart): ChatPart =>
    part.type === "tool-call" && ownership === "harness"
      ? { ...part, metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "harness" } }
      : part;

describe("an answer its run went on with", () => {
  test("is stored as it was, but for what the run did itself", () => {
    assertProperty(
      "is stored as it was, but for what the run did itself",
      fc.property(
        fc.array(handedPart, { maxLength: 6 }),
        fc.array(partName, { maxLength: 2 }),
        fc.boolean(),
        fc.constantFrom("cloud" as const, "harness" as const),
        (handedParts, added, showsActivity, ownership) => {
          const told = handedParts.map((part, index) => tellPart(index, part));
          const ran = ranBy(ownership);
          const sideOf = (side: keyof Told) =>
            told.flatMap((entry) => entry[side]).map(ran);
          // The run's own parts: what it said last, what it showed at work.
          const said = added.flatMap((name, index): ChatPart[] => [
            { type: "text", content: name },
            ran(
              withOutput(
                callOf({
                  id: `added-${index}`,
                  name,
                  state: "complete",
                  tool: OFFERED_TOOL_NAME,
                }),
                name,
              ),
            ),
            resultOf(`added-${index}`, name),
          ]);
          const shown: ChatPart[] = showsActivity
            ? [
                {
                  type: "activity",
                  activityType: "plan",
                  content: { step: "Reading" },
                },
              ]
            : [];
          const stored = answerToStore({
            context: {
              refs: {
                accessibleWorkspaceIds: new Set(),
                observedBeforeRun: new Set(),
                opaqueReadWorkspaceIds: [],
                registry: createChatRefRegistry(),
              },
              toolCalls:
                ownership === "cloud" ? { ownership, offer } : { ownership },
              turn: { owningAssistantMessage: answerOf(sideOf("stored")) },
            },
            event: {
              handedAnswer: answerOf(sideOf("handed")),
              outcome: STOPPED,
              responseMessage: {
                ...answerOf([...shown, ...sideOf("ended"), ...said]),
                metadata: { turnOutcome: STOPPED },
                role: "assistant",
              },
            },
          }).unwrap();

          expect(stored.refused).toEqual([]);
          expect(stored.message.parts).toEqual([
            ...shown,
            ...sideOf("expected"),
            ...said,
          ]);
        },
      ),
    );
  });

  test("keeps the ids of an earlier call, and what they name for the next turn", () => {
    const matterId = toSafeId<"workspace">(Bun.randomUUIDv7());
    const entityId = toSafeId<"entity">(Bun.randomUUIDv7());
    const deleted = {
      arguments: JSON.stringify({ document_id: entityId }),
      id: "call-delete",
      input: { document_id: entityId },
      name: "delete_document",
      state: "complete",
      type: "tool-call",
    } satisfies ChatPart;
    const entities = [
      {
        entity: resourceRef({ id: entityId, type: RESOURCE_TYPE.ENTITY }),
        toolCallId: deleted.id,
        workspace: resourceRef({ id: matterId, type: RESOURCE_TYPE.WORKSPACE }),
      },
    ];
    const stored = {
      ...answerOf([deleted]),
      metadata: {
        refContext: {
          version: 2,
          refs: [],
          entities,
          unresolvedInputs: [],
          workspaceScope: [],
        },
        refEncoding: CHAT_REF_ENCODING.PERSISTED_RESOURCE_REFS_V2,
      },
    } satisfies PersistableChatMessage;
    const registry = createChatRefRegistry();
    const input = hydrateRegistryToolInputRefs({
      entityContexts: entities,
      input: deleted.input,
      inputState: CHAT_REF_INPUT_STATE.PERSISTED_RESOURCE_REFS_V2,
      refRegistry: registry,
      toolName: deleted.name,
    });
    const handed = answerOf([
      { ...deleted, arguments: JSON.stringify(input), input },
    ]);
    const context = {
      refs: {
        accessibleWorkspaceIds: new Set([matterId]),
        observedBeforeRun: new Set([matterId]),
        opaqueReadWorkspaceIds: [],
        registry,
      },
      toolCalls: { ownership: "cloud" as const, offer },
      turn: { owningAssistantMessage: stored },
    };
    // The run says something, or loses its admission before it begins and
    // ends with the stored answer itself.
    for (const parts of [
      [...handed.parts, { type: "text", content: "Hotovo." } as const],
      stored.parts,
    ]) {
      const { message } = answerToStore({
        context,
        event: {
          handedAnswer: handed,
          outcome: STOPPED,
          responseMessage: {
            ...answerOf(parts),
            metadata: { turnOutcome: STOPPED },
            role: "assistant",
          },
        },
      }).unwrap();

      expect(input).not.toEqual(deleted.input);
      expect(message.parts.at(0)).toEqual(deleted);
      expect(message.metadata?.refContext).toMatchObject({
        entities,
        unresolvedInputs: [],
      });
    }
  });
});

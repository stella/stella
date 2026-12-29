import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import type { ChatSendMode } from "@stll/anonymize-chat";
import {
  RESOURCE_TYPE,
  resourceRef,
  toChatResourceHref,
} from "@stll/api-contract";
import { CHAT_TOOL_EXECUTOR_METADATA_KEY } from "@stll/api-contract/chat";
import { engineApprovalId } from "@stll/api-contract/tests/engine-approval-id";
import { assertProperty } from "@stll/property-testing";

import {
  chatMessageContentFromMessage,
  chatMessageFromPersisted,
  toPersistableChatMessage,
} from "@/api/handlers/chat/chat-message-parts";
import { hydrateAssistantMessageRefs } from "@/api/handlers/chat/send-message";
import { createChatThirdPartyBoundary } from "@/api/handlers/chat/third-party-boundary";
import { ChatTurnOffer } from "@/api/handlers/chat/tools/chat-turn-offer";
import { hydrateRegistryToolInputRefs } from "@/api/handlers/chat/tools/registry-adapter/input-ref-hydration";
import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import { answerToStore } from "@/api/handlers/chat/turns/settle";
import { prepareTurnHistory } from "@/api/handlers/chat/turns/turn-history";
import type {
  ChatPart,
  PersistableChatMessage,
} from "@/api/handlers/chat/types";
import { toSafeId } from "@/api/lib/branded-types";
import {
  CHAT_WORKSPACE_REF_PREFIX,
  createChatRefRegistry,
} from "@/api/lib/chat/ref-registry";
import {
  CHAT_REF_ENCODING,
  CHAT_REF_INPUT_STATE,
} from "@/api/lib/chat/ref-token";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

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

/** The matters whose ids no provider sees: both read alike once prepared, so
 *  parts that name them differ by place alone. */
const WITHHELD_MATTER_IDS = [
  toSafeId<"workspace">("4b0f7c52-9d3e-4a61-8f27-1c5e90ab3d74"),
  toSafeId<"workspace">("d86a2e19-57c4-4f0b-b3d8-62f1c7094ea5"),
] as const;
/** The names an anonymized provider reads as placeholders. */
const PLACEHOLDER_OF = new Map([
  ["Novák", "[PERSON_1]"],
  ["Dvořák", "[PERSON_2]"],
]);
const PERSON_NAMES = [...PLACEHOLDER_OF.keys()];
const anonymizeNames = (text: string) =>
  text.replaceAll(
    new RegExp(PERSON_NAMES.join("|"), "gu"),
    (name) => PLACEHOLDER_OF.get(name) ?? name,
  );

/** The answer as a send hands it to its run, prepared on the send's path. */
const handedOf = async (
  stored: PersistableChatMessage,
  sendMode: ChatSendMode,
) => {
  const { forProvider, forRun } = (
    await prepareTurnHistory({
      tools: {},
      boundary: createChatThirdPartyBoundary({
        anonymizationScopeId: "continued-answer",
        anonymizeFields: async ({ fields }) =>
          await Promise.resolve(
            Result.ok({
              entityCount: 1,
              fields: fields.map(anonymizeNames),
              redactionMap: new Map(
                [...PLACEHOLDER_OF].map(([name, placeholder]) => [
                  placeholder,
                  name,
                ]),
              ),
            }),
          ),
        organizationId: toSafeId<"organization">(
          "7e1d94b6-20fa-4c83-95be-a8d3f06c1b57",
        ),
        scopedDb: createScopedDbMock({}).scopedDb,
        sendMode,
        placeholderStore: { type: "none" },
        threadRestorations: [],
      }),
      continuedMessageId: stored.id,
      messages: hydrateAssistantMessageRefs({
        messages: [
          {
            id: "msg_question",
            parts: [{ type: "text", content: "Pokračuj." }],
            role: "user",
          },
          stored,
        ],
        refRegistry: createChatRefRegistry(),
        workspaceId: null,
      }),
      withheldMatterIds: WITHHELD_MATTER_IDS,
    })
  ).unwrap();
  if (sendMode === CHAT_SEND_MODE.anonymized) {
    const sent = JSON.stringify(forProvider);
    expect(PERSON_NAMES.filter((name) => sent.includes(name))).toEqual([]);
  }
  return (
    forRun.find(({ id }) => id === stored.id) ??
    panic("The run was not handed the answer it goes on with")
  );
};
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
/** A result whose text says more than its call's output does. */
const inOwnWords = (result: ToolResultPart, name: string): ToolResultPart => ({
  ...result,
  content: `One entry found: ${name}`,
});

/** What a run did with a call it was handed, by how the call stood. */
const callShape = fc.oneof(
  // No provider reads it, so only a computer that adopts the turn takes it on.
  fc.record({
    stands: fc.constant("unfinished" as const),
    run: fc.constantFrom("left", "read on", "finished"),
  }),
  // Its arguments arrived whole and were never read.
  fc.record({
    stands: fc.constant("unread" as const),
    run: fc.constantFrom("left", "finished"),
  }),
  // An approval the continuation did not answer.
  fc.record({
    stands: fc.constant("asked" as const),
    run: fc.constant("left"),
  }),
  fc.record({
    stands: fc.constant("open" as const),
    run: fc.constantFrom("left", "answered"),
  }),
  fc.record({
    stands: fc.constant("answered" as const),
    result: fc.constantFrom("says the output", "in its own words"),
    run: fc.constantFrom("left", "answered", "noted in the call alone"),
  }),
);
const partName = fc.constantFrom(...PERSON_NAMES, ...WITHHELD_MATTER_IDS);
const handedPart = fc.oneof(
  fc.record({
    type: fc.constant("text" as const),
    name: partName,
    changed: fc.boolean(),
  }),
  fc.record({
    type: fc.constant("call" as const),
    name: partName,
    shape: callShape,
  }),
);

type HandedPart =
  typeof handedPart extends fc.Arbitrary<infer Part> ? Part : never;

/** One part of the answer as stored, and what became of the copy a run was
 *  handed: as the run ended with it, and as the thread is to hold it then. */
type Told = {
  stored: ChatPart[];
  goOn: (handed: readonly ChatPart[]) => {
    ended: ChatPart[];
    expected: ChatPart[];
  };
};
const partsOf = ({ call, result }: CallAndResult): ChatPart[] =>
  result === undefined ? [call] : [call, result];

const isConnectorCall = (part: ChatPart | undefined): part is ToolCallPart =>
  part?.type === "tool-call" && part.name.startsWith("mcp__");

const callAndResultOf = ([call, result]: readonly ChatPart[]): CallAndResult =>
  isConnectorCall(call)
    ? { call, ...(result?.type === "tool-result" ? { result } : {}) }
    : panic("The run was handed another part in a call's place");

/** How a run comes to its answer: a send hands it a prepared copy; a computer
 *  that adopts a running turn goes on from the stored answer itself. */
const runKind = fc.constantFrom(
  {
    handed: "prepared",
    ownership: "cloud",
    sendMode: CHAT_SEND_MODE.rawOverride,
  } as const,
  {
    handed: "prepared",
    ownership: "cloud",
    sendMode: CHAT_SEND_MODE.anonymized,
  } as const,
  {
    handed: "prepared",
    ownership: "harness",
    sendMode: CHAT_SEND_MODE.rawOverride,
  } as const,
  { handed: "stored", ownership: "harness" } as const,
);
type RunKind = typeof runKind extends fc.Arbitrary<infer Kind> ? Kind : never;

const tellCall = (
  id: string,
  { name, shape }: Extract<HandedPart, { type: "call" }>,
  { handed: handedAs }: RunKind,
): Told => {
  const isLeft =
    shape.run === "left" ||
    (handedAs === "prepared" &&
      (shape.stands === "unfinished" || shape.stands === "unread"));
  // A call the run left may name a tool this turn does not offer.
  const tool = isLeft ? EARLIER_TOOL_NAME : OFFERED_TOOL_NAME;
  const wrote = written(name);
  const tell = (
    stored: CallAndResult,
    ran: (handed: CallAndResult) => CallAndResult,
    keeps: (ended: CallAndResult) => CallAndResult = (ended) => ended,
  ): Told => ({
    stored: partsOf(stored),
    goOn: (handed) => {
      if (isLeft) {
        return { ended: [...handed], expected: partsOf(stored) };
      }
      const ended = ran(callAndResultOf(handed));
      return { ended: partsOf(ended), expected: partsOf(keeps(ended)) };
    },
  });
  const answered = ({ call }: CallAndResult): CallAndResult => ({
    call: withOutput(call, wrote),
    result: resultOf(id, wrote),
  });
  const keepsArgumentsOf =
    ({ arguments: storedArguments, input }: ToolCallPart) =>
    (ended: CallAndResult): CallAndResult => ({
      ...ended,
      call: { ...ended.call, arguments: storedArguments, input },
    });
  switch (shape.stands) {
    case "unfinished":
      return tell(
        { call: cutOff(callOf({ id, name, state: "input-streaming", tool })) },
        ({ call }) =>
          shape.run === "read on"
            ? { call: { ...call, arguments: `${call.arguments}, amen` } }
            : answered({
                call: callOf({ id, name: wrote, state: "complete", tool }),
              }),
      );
    case "unread":
      return tell(
        { call: unread(callOf({ id, name, state: "input-streaming", tool })) },
        () => answered({ call: callOf({ id, name, state: "complete", tool }) }),
      );
    case "asked": {
      const call = callOf({ id, name, state: "approval-requested", tool });
      return tell(
        {
          call: {
            ...call,
            approval: { id: engineApprovalId(call.id), needsApproval: true },
          },
        },
        () => panic("No run answers an approval"),
      );
    }
    case "open": {
      const call = callOf({ id, name, state: "input-complete", tool });
      return tell({ call }, answered, keepsArgumentsOf(call));
    }
    case "answered": {
      const call = withOutput(
        callOf({ id, name, state: "complete", tool }),
        name,
      );
      const result = resultOf(id, name);
      const stored = {
        call,
        result:
          shape.result === "in its own words"
            ? inOwnWords(result, name)
            : result,
      };
      if (shape.run !== "noted in the call alone") {
        return tell(stored, answered, keepsArgumentsOf(call));
      }
      return tell(
        stored,
        (handed) => ({
          ...handed,
          call: { ...handed.call, resultMetadata: { reviewed: true } },
        }),
        // The result it left still says what this call returned, so it says
        // the output as the run read it, and not with its earlier wording.
        (ended) => ({
          call: keepsArgumentsOf(call)(ended).call,
          result: { ...result, content: JSON.stringify(ended.call.output) },
        }),
      );
    }
    default:
      shape satisfies never;
      return panic("Unhandled call shape");
  }
};

const tellPart = (index: number, part: HandedPart, kind: RunKind): Told => {
  if (part.type === "call") {
    return tellCall(`call-${index}`, part, kind);
  }
  const stored = { type: "text", content: part.name } as const;
  const changed = { type: "text", content: written(part.name) } as const;
  return {
    stored: [stored],
    goOn: (handed) =>
      part.changed
        ? { ended: [changed], expected: [changed] }
        : { ended: [...handed], expected: [stored] },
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
  test("is stored as it was, but for what the run did itself", async () => {
    await assertProperty(
      "is stored as it was, but for what the run did itself",
      fc.asyncProperty(
        fc.array(handedPart, { maxLength: 6 }),
        fc.array(partName, { maxLength: 2 }),
        fc.boolean(),
        runKind,
        async (handedParts, added, showsActivity, kind) => {
          const { ownership } = kind;
          const ran = ranBy(ownership);
          const told = handedParts.map((part, index) =>
            tellPart(index, part, kind),
          );
          const answer = answerOf(
            told.flatMap(({ stored: parts }) => parts).map(ran),
          );
          const handedAnswer =
            kind.handed === "prepared"
              ? await handedOf(answer, kind.sendMode)
              : answer;
          const copies = [...handedAnswer.parts];
          const after = told.map(({ goOn, stored: parts }) =>
            goOn(copies.splice(0, parts.length)),
          );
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
              turn: { owningAssistantMessage: answer },
            },
            event: {
              handedAnswer,
              outcome: STOPPED,
              responseMessage: {
                ...answerOf([
                  ...shown,
                  ...after.flatMap(({ ended }) => ended).map(ran),
                  ...said,
                ]),
                metadata: { turnOutcome: STOPPED },
                role: "assistant",
              },
            },
          }).unwrap();

          expect(stored.refused).toEqual([]);
          expect(stored.message.parts).toEqual([
            ...shown,
            ...after.flatMap(({ expected }) => expected).map(ran),
            ...said,
          ]);
        },
      ),
    );
  });

  test("keeps a result it left with every field its row holds", async () => {
    const [matterId] = WITHHELD_MATTER_IDS;
    const call = {
      ...callOf({
        id: "call-look-up",
        name: matterId,
        state: "complete",
        tool: EARLIER_TOOL_NAME,
      }),
      metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "server" },
    } as const satisfies ToolCallPart;
    const { data, ...content } = chatMessageContentFromMessage(
      answerOf([withOutput(call, matterId), resultOf(call.id, matterId)]),
    );
    // A field this release does not know, as a later one may store it.
    const row = data.map((part) => ({ ...part, checkedOn: "2026-12-24" }));
    const stored = chatMessageFromPersisted({
      content: { ...content, data: row },
      id: ANSWER_ID,
      role: "assistant",
    });
    const handedAnswer = await handedOf(stored, CHAT_SEND_MODE.rawOverride);
    const { message } = answerToStore({
      context: {
        refs: {
          accessibleWorkspaceIds: new Set(),
          observedBeforeRun: new Set(),
          opaqueReadWorkspaceIds: [],
          registry: createChatRefRegistry(),
        },
        toolCalls: { ownership: "cloud", offer },
        turn: { owningAssistantMessage: stored },
      },
      event: {
        handedAnswer,
        outcome: STOPPED,
        responseMessage: {
          ...answerOf([
            ...handedAnswer.parts,
            { type: "text", content: "Hotovo." },
          ]),
          metadata: { turnOutcome: STOPPED },
          role: "assistant",
        },
      },
    }).unwrap();

    expect(handedAnswer.parts).not.toEqual(stored.parts);
    expect(chatMessageContentFromMessage(message).data.slice(0, 2)).toEqual(
      row,
    );
  });

  test("restates a released result in its own words from what its refs name", () => {
    const matterId = toSafeId<"workspace">(Bun.randomUUIDv7());
    const registry = createChatRefRegistry();
    const linkTo = (href: string) => `[Nájem](${href})`;
    const refLink = linkTo(
      `${CHAT_WORKSPACE_REF_PREFIX}${registry.toMatterRef(matterId)}`,
    );
    const matterLink = linkTo(
      toChatResourceHref({
        resource: resourceRef({ id: matterId, type: RESOURCE_TYPE.WORKSPACE }),
        type: RESOURCE_TYPE.WORKSPACE,
      }),
    );
    const call = callOf({
      id: "call-look-up",
      name: "Nájem",
      state: "complete",
      tool: EARLIER_TOOL_NAME,
    });
    // The task that adopts the turn is handed the released answer itself.
    const released = answerOf(
      [
        withOutput(call, refLink),
        inOwnWords(resultOf(call.id, refLink), refLink),
      ].map(ranBy("harness")),
    );
    const { message } = answerToStore({
      context: {
        refs: {
          accessibleWorkspaceIds: new Set([matterId]),
          observedBeforeRun: new Set([matterId]),
          opaqueReadWorkspaceIds: [],
          registry,
        },
        toolCalls: { ownership: "harness" },
        turn: { owningAssistantMessage: released },
      },
      event: {
        handedAnswer: released,
        outcome: STOPPED,
        responseMessage: {
          ...released,
          metadata: { turnOutcome: STOPPED },
          role: "assistant",
        },
      },
    }).unwrap();

    expect(message.parts).toEqual(
      [withOutput(call, matterLink), resultOf(call.id, matterLink)].map(
        ranBy("harness"),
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

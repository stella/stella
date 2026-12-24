import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import * as v from "valibot";

import { CHAT_TOOL_EXECUTOR_METADATA_KEY } from "@stll/api-contract/chat";
import { assertProperty } from "@stll/property-testing";

import {
  settleGeneratedToolCallParts,
  validateToolCallParts,
} from "@/api/handlers/chat/chat-schema";
import { REFUSED_CALL_ERROR } from "@/api/handlers/chat/chat-turn-settlement";
import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import type { ChatPart } from "@/api/handlers/chat/types";
import { toSafeId } from "@/api/lib/branded-types";
import type { ChatToolMap } from "@/api/lib/chat/chat-tool-types";

// A registered chat tool name, since the map's keys are that union; the
// contract under test is the one declared below, not that tool's.
const TOOL_NAME = "suggest_changes";
/** A chat tool this turn did not offer. */
const UNOFFERED_TOOL_NAME = "list_templates";
const tools = {
  [TOOL_NAME]: {
    name: TOOL_NAME,
    description: "A tool with one required field",
    inputSchema: toTanStackToolSchema(v.strictObject({ name: v.string() })),
    outputSchema: toTanStackToolSchema(v.strictObject({ saved: v.boolean() })),
  },
} satisfies ChatToolMap;

const messageOf = (parts: ChatPart[]) => ({
  id: toSafeId<"chatMessage">("msg_generated_calls"),
  role: "assistant" as const,
  parts,
});

const callId = fc.constantFrom("call-1", "call-2", "call-3");
const payload = fc.constantFrom<unknown>(
  undefined,
  { name: "NDA" },
  { name: "Lease" },
  { name: 3 },
  { saved: true },
  { saved: "yes" },
  { error: "It failed" },
  "text",
);
const text = fc.constantFrom(
  '{"name":"NDA"}',
  '{"name":"ND',
  '{"name":3}',
  "",
  "null",
);

/** Calls and results as a run could leave them, sound or not. */
const part = fc.oneof(
  fc.record({
    type: fc.constant("text" as const),
    content: fc.string({ maxLength: 6 }),
  }),
  fc
    .record({
      arguments: text,
      id: callId,
      input: payload,
      name: fc.constantFrom(TOOL_NAME, UNOFFERED_TOOL_NAME),
      output: payload,
      state: fc.constantFrom(
        "approval-requested" as const,
        "approval-responded" as const,
        "awaiting-input" as const,
        "complete" as const,
        "error" as const,
        "input-complete" as const,
        "input-streaming" as const,
      ),
    })
    .map(({ input, output, ...call }) => ({
      ...call,
      type: "tool-call" as const,
      ...(input === undefined ? {} : { input }),
      ...(output === undefined ? {} : { output }),
    })),
  fc.record({
    type: fc.constant("tool-result" as const),
    content: fc.constantFrom('{"saved":true}', '{"saved":', "null"),
    state: fc.constantFrom(
      "complete" as const,
      "error" as const,
      "streaming" as const,
    ),
    toolCallId: callId,
  }),
) satisfies fc.Arbitrary<ChatPart>;

/** `part` as a run of `ownership` leaves it: a harness marks its calls. */
const ranBy = (entry: ChatPart, ownership: "cloud" | "harness"): ChatPart =>
  entry.type === "tool-call" && ownership === "harness"
    ? {
        ...entry,
        metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "harness" },
      }
    : entry;

/** The states a run may add to without leaving them. */
const UNFINISHED_STATES: ReadonlySet<string> = new Set([
  "awaiting-input",
  "input-streaming",
  "streaming",
]);

/** The call `entry` is, or answers. */
const callIdOf = (entry: ChatPart): string | undefined => {
  if (entry.type === "tool-call") {
    return entry.id;
  }
  return entry.type === "tool-result" ? entry.toolCallId : undefined;
};

/** Each call's arguments, the first call under an id for all of them. */
const argumentsById = (parts: readonly ChatPart[]) => {
  const byId = new Map<string, string>();
  for (const entry of parts) {
    if (entry.type === "tool-call" && !byId.has(entry.id)) {
      byId.set(entry.id, entry.arguments);
    }
  }
  return byId;
};

/** `part` as the run holds it: the same state, other contents. */
const asTheRunHolds = (entry: ChatPart): ChatPart => {
  if (entry.type === "tool-call") {
    return { ...entry, arguments: '{"name":"[PERSON_1]"}' };
  }
  return entry.type === "tool-result"
    ? { ...entry, content: '{"name":"[PERSON_1]"}' }
    : entry;
};

const textsOf = (parts: readonly ChatPart[]) =>
  parts.filter(({ type }) => type === "text");

describe("the parts a run produced, as stored", () => {
  test("a run's answer is stored whatever its tool calls are", () => {
    assertProperty(
      "a run's answer is stored whatever its tool calls are",
      fc.property(
        fc.array(part, { maxLength: 8 }),
        fc.boolean(),
        fc.constantFrom("cloud" as const, "harness" as const),
        (produced, allowPartialInput, ownership) => {
          const parts = produced.map((entry) => ranBy(entry, ownership));
          const check = { allowPartialInput, ownership, tools };
          const settled = settleGeneratedToolCallParts({
            ...check,
            message: messageOf(parts),
          }).unwrap();

          expect(textsOf(settled.parts)).toEqual(textsOf(parts));
          // Every call is still there once, sound ones unchanged by the rest.
          expect(
            settled.parts.flatMap((stored) =>
              stored.type === "tool-call" ? [stored.id] : [],
            ),
          ).toEqual([
            ...new Set(
              parts.flatMap((entry) =>
                entry.type === "tool-call" ? [entry.id] : [],
              ),
            ),
          ]);
          // What is stored meets the checks a request's message meets.
          expect(
            validateToolCallParts({
              ...check,
              message: messageOf(settled.parts),
            }).unwrap(),
          ).toEqual(settled.parts);
          // A sound message is stored as it was checked, with nothing refused.
          const sound = validateToolCallParts({
            ...check,
            message: messageOf(parts),
          });
          expect(settled.refused.length === 0).toBe(Result.isOk(sound));
        },
      ),
    );
  });

  test("a stored call its run left at rest is stored as it was, any other as the run holds it", () => {
    assertProperty(
      "a stored call its run left at rest is stored as it was, any other as the run holds it",
      fc.property(
        fc.uniqueArray(part, {
          maxLength: 6,
          selector: (entry) =>
            entry.type === "tool-call" ? entry.id : Bun.randomUUIDv7(),
        }),
        fc.array(part, { maxLength: 4 }),
        fc.boolean(),
        (stored, added, allowPartialInput) => {
          const callIds = new Set<string>();
          // A result ahead of its call answers none and is left out.
          const sound = stored.filter((entry) => {
            if (entry.type === "tool-call") {
              callIds.add(entry.id);
            }
            return (
              entry.type !== "tool-result" || callIds.has(entry.toolCallId)
            );
          });
          // A run adds to a call or result it is not through with, and leaves
          // the state as it was; a new result moves the call it answers.
          const movedIds = new Set<string | undefined>([
            ...sound.flatMap((entry) =>
              "state" in entry && UNFINISHED_STATES.has(entry.state)
                ? [callIdOf(entry)]
                : [],
            ),
            ...added.flatMap((entry) =>
              entry.type === "tool-result" ? [entry.toolCallId] : [],
            ),
          ]);
          const isLeftAtRest = (entry: ChatPart) => {
            const id = callIdOf(entry);
            return id !== undefined && callIds.has(id) && !movedIds.has(id);
          };
          const produced = [...sound.map(asTheRunHolds), ...added];
          const settled = settleGeneratedToolCallParts({
            allowPartialInput,
            message: messageOf(produced),
            ownership: "cloud",
            stored: messageOf(sound),
            // The run offers none of the tools the stored calls ran.
            tools: {},
          }).unwrap();

          expect(settled.parts.filter(isLeftAtRest)).toEqual(
            sound.filter(isLeftAtRest),
          );
          expect(
            argumentsById(
              settled.parts.filter((entry) => !isLeftAtRest(entry)),
            ),
          ).toEqual(
            argumentsById(produced.filter((entry) => !isLeftAtRest(entry))),
          );
        },
      ),
    );
  });

  test("a refused call keeps its arguments and is answered by one error", () => {
    const { parts, refused } = settleGeneratedToolCallParts({
      message: messageOf([
        { content: "Saved.", type: "text" },
        {
          // The run's text and its parsed input disagree.
          arguments: '{"name":"ND"}',
          id: "call-1",
          input: { name: "NDA" },
          name: TOOL_NAME,
          output: { saved: true },
          state: "complete",
          type: "tool-call",
        },
        {
          content: '{"saved":true}',
          state: "complete",
          toolCallId: "call-1",
          type: "tool-result",
        },
      ]),
      ownership: "cloud",
      tools,
    }).unwrap();

    expect(
      refused.map(({ type, toolCallId }) => ({ type, toolCallId })),
    ).toEqual([{ type: "invalid-call", toolCallId: "call-1" }]);
    expect(parts).toEqual([
      { content: "Saved.", type: "text" },
      {
        arguments: '{"name":"ND"}',
        id: "call-1",
        input: { name: "ND" },
        name: TOOL_NAME,
        output: { error: REFUSED_CALL_ERROR },
        state: "error",
        type: "tool-call",
      },
      {
        content: JSON.stringify({ error: REFUSED_CALL_ERROR }),
        error: REFUSED_CALL_ERROR,
        state: "error",
        toolCallId: "call-1",
        type: "tool-result",
      },
    ]);
  });

  test("another owner's call refuses the message, moved by the run or not", () => {
    const message = messageOf([
      {
        arguments: "{}",
        id: "call-1",
        metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "harness" },
        name: UNOFFERED_TOOL_NAME,
        state: "input-complete",
        type: "tool-call",
      },
    ]);
    for (const stored of [undefined, message]) {
      const settled = settleGeneratedToolCallParts({
        message,
        ownership: "cloud",
        stored,
        tools,
      });

      expect(Result.isError(settled)).toBe(true);
    }
  });
});

import { convertSchemaToJsonSchema } from "@tanstack/ai";
import { panic } from "better-result";
import { expect, test } from "bun:test";

import { BUILT_IN_CHAT_TOOL_POLICY_KINDS } from "@stll/api-contract";
import { generatedVisualInputSchema } from "@stll/api-contract/generated-visual";
import { showAppInputSchema } from "@stll/api-contract/stella-mcp-app";
import { getFolioToolDefinitions } from "@stll/folio-agents";

import type { ActiveChatSkillContext } from "@/api/handlers/chat/active-skill-context";
import { createBrowserControlTool } from "@/api/handlers/chat/tools/browser-control-tool";
import { createCalendarTools } from "@/api/handlers/chat/tools/calendar-tools";
import { getChatValidationTools } from "@/api/handlers/chat/tools/chat-tools";
import { PAST_CHAT_SCOPE_TYPE } from "@/api/handlers/chat/tools/past-chat-tools";
import { createSubagentParentQuestion } from "@/api/handlers/chat/tools/subagent-ask-parent-tool";
import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import { UNBOUND } from "@/api/lib/agent-skills/binding";
import { toSafeId } from "@/api/lib/branded-types";
import { isRecord } from "@/api/lib/type-guards";
import { SKILL_TOOL_INPUT } from "@/api/mcp/gateway/dynamic-tool-policy";
import { ALL_MCP_TOOL_DEFINITIONS } from "@/api/mcp/static-tool-definitions";
import { chatToolsProps } from "@/api/tests/helpers/chat-tools-props";

// An expression in a tool's schema is run on whatever text a call carries. Its
// work must grow as the text does, or the text must be short.

/** The longest text any other expression may be run on. */
const LONGEST_TEXT = 1000;
/** A repetition that may go on longer than this counts as one without end. */
const LONGEST_COUNTED_REPETITION = 100;

/** One character: itself, a set, or an escape that is no back reference. */
const ONE = String.raw`(?:[^\\[\](){}|*+?^$]|\[(?:\\.|[^\\\]])*\]|\\[^1-9k])`;
const TIMES = String.raw`(?:[*+?]|\{\d+(?:,\d*)?\})?`;
const PLAIN_SEQUENCE = new RegExp(`^\\^?(?:${ONE}${TIMES})*\\$?$`, "u");
const STEP = new RegExp(`${ONE}(?<times>${TIMES})`, "gu");

const isEndless = (times: string) => {
  if (times === "*" || times === "+") {
    return true;
  }
  const most = /^\{(?:\d+,)?(?<most>\d*)\}$/u.exec(times)?.groups?.["most"];
  return (
    most === "" ||
    (most !== undefined && Number(most) > LONGEST_COUNTED_REPETITION)
  );
};

/**
 * Whether an expression's work can only grow as its text does: a plain
 * sequence of characters, without groups, branches or back references, that
 * starts where the text starts if it repeats without end, and does so once.
 * Another expression may still grow evenly; it needs a length limit.
 */
const growsAsItsText = (pattern: string) => {
  if (!PLAIN_SEQUENCE.test(pattern)) {
    return false;
  }
  const endless = [...pattern.matchAll(STEP)].filter(({ groups }) =>
    isEndless(groups?.["times"] ?? ""),
  ).length;
  return endless === 0 || (endless === 1 && pattern.startsWith("^"));
};

const EDITABLE_SKILL: ActiveChatSkillContext = {
  binding: UNBOUND,
  body: "# Instructions",
  description: "Review closing files.",
  displayName: "Closing Review",
  editable: true,
  copyVersion: "working-1.0",
  documentedChatReads: [],
  excludedChatTools: [],
  id: toSafeId<"agentSkill">("66666666-6666-4666-8666-666666666666"),
  origin: "authored",
  requiredTools: [],
  resources: [],
  source: "installed",
  state: "published",
  unpublishedChanges: false,
  toolName: "closing-review",
  version: null,
};

type Expression = { pattern: string; longestText: number };

const expressionsOf = (value: unknown): Expression[] => {
  if (Array.isArray(value)) {
    return value.flatMap(expressionsOf);
  }
  if (!isRecord(value)) {
    return [];
  }
  const { maxLength, pattern, patternProperties } = value;
  return [
    ...(typeof pattern === "string"
      ? [
          {
            pattern,
            longestText: typeof maxLength === "number" ? maxLength : Infinity,
          },
        ]
      : []),
    // A key has no length limit of its own.
    ...(isRecord(patternProperties)
      ? Object.keys(patternProperties).map((key) => ({
          pattern: key,
          longestText: Infinity,
        }))
      : []),
    ...Object.values(value).flatMap(expressionsOf),
  ];
};

const needsShorterText = ({ longestText, pattern }: Expression) =>
  longestText > LONGEST_TEXT && !growsAsItsText(pattern);

test("a published expression grows as its text does or has a length limit", () => {
  const props = chatToolsProps({
    activeSkillContext: EDITABLE_SKILL,
    memoryEnabled: true,
    pastChatScope: { type: PAST_CHAT_SCOPE_TYPE.matters, workspaceIds: [] },
    userEmail: "member@example.test",
    webSearchEnabled: true,
    webSearchProviders: {
      webSearchProvider: {
        name: "tavily",
        search: async () => ({ results: [] }),
      },
      urlFetcher: {
        name: "jina",
        fetch: async () => panic("This tool is only built, never run"),
      },
    },
  });
  const recordAuditEvent = async () => undefined;
  const chatTools = {
    ...createBrowserControlTool(),
    ...createCalendarTools({
      ...props,
      recordAuditEvent,
      createAbortSignal: () => new AbortController().signal,
    }),
    ...createSubagentParentQuestion().tools,
    ...getChatValidationTools({
      featureAccessSnapshot: undefined,
      ...props,
      recordAuditEvent,
    }),
    // Their turn builds these two.
    show_app: { inputSchema: toTanStackToolSchema(showAppInputSchema) },
    show_visual: {
      inputSchema: toTanStackToolSchema(generatedVisualInputSchema, {
        omitValidationActions: ["check", "brand"],
      }),
    },
  };
  const elsewhere = [
    ...ALL_MCP_TOOL_DEFINITIONS.map(({ name }) => name),
    ...getFolioToolDefinitions().map(({ name }) => name),
  ];
  const looked = new Set([...Object.keys(chatTools), ...elsewhere]);
  expect(
    Object.keys(BUILT_IN_CHAT_TOOL_POLICY_KINDS).filter(
      (name) => !looked.has(name),
    ),
  ).toEqual([]);

  const expressions = [
    ...Object.values(chatTools).map((tool) =>
      convertSchemaToJsonSchema(tool.inputSchema, { io: "input" }),
    ),
    ...ALL_MCP_TOOL_DEFINITIONS.map(({ inputSchema }) => inputSchema),
    ...getFolioToolDefinitions().map(({ inputSchema }) => inputSchema),
    SKILL_TOOL_INPUT.inputSchema,
  ].flatMap(expressionsOf);

  expect(expressions.some(({ longestText }) => longestText === 64)).toBe(true);
  expect(expressions.filter(needsShorterText)).toEqual([]);
});

test.each([
  ["^[a-f0-9]{64}$", true],
  ["^BOE-[A-Z]-\\d{4}-\\d+$", true],
  ["^\\[\\^e?[1-9][0-9]*\\]$", true],
  ["^[\\]+*]{1,8}$", true],
  ["\\S", true],
  ["\\s+$", false],
  ["^\\s*(?:/\\s*|\\s+)$", false],
  ["^(?:a|a)*$", false],
  ["^(?:a|a){0,50}$", false],
  ["^(a+){2}$", false],
  ["^(.+)\\1$", false],
  ["^a{0,5000}b$", true],
  ["^a{0,5000}b*$", false],
  ["^a{2,}b{2,}$", false],
])("%s grows as its text does: %p", (pattern, grows) => {
  expect(growsAsItsText(pattern)).toBe(grows);
});

test("an expression is found in a property, a branch and a key", () => {
  expect(
    expressionsOf({
      properties: { a: { pattern: "a", maxLength: 3 } },
      anyOf: [{ pattern: "b" }],
      patternProperties: { c: {} },
    }),
  ).toEqual([
    { pattern: "c", longestText: Infinity },
    { pattern: "a", longestText: 3 },
    { pattern: "b", longestText: Infinity },
  ]);
});

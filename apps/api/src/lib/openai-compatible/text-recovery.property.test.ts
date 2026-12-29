import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  createTextRecovery,
  recoverText,
  TEXT_RECOVERY_MODE,
  TEXT_TOOL_CALL_FORMAT,
  WHITESPACE_RUN_MAX_CHARS,
} from "@/api/lib/openai-compatible/text-recovery";
import type {
  OfferedTool,
  RecoveredSegment,
  TextRecoveryMode,
  TextToolCallFormat,
} from "@/api/lib/openai-compatible/text-recovery";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";

type JsonType =
  "string" | "integer" | "number" | "boolean" | "null" | "object" | "array";

type PropertySpec = { type: JsonType | readonly JsonType[] };

type FlatSchema = {
  type: "object";
  properties: Readonly<Record<string, PropertySpec>>;
  required: readonly string[];
  additionalProperties: false;
};

const hasJsonType = (value: unknown, jsonType: JsonType): boolean => {
  switch (jsonType) {
    case "string":
      return typeof value === "string";
    case "integer":
      return Number.isSafeInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    case "object":
      return isRecord(value);
    case "array":
      return isUnknownArray(value);
    default:
      jsonType satisfies never;
      return false;
  }
};

/** A validator for the flat schemas below, standing in for the tool's schema check. */
const acceptsFlat =
  (schema: FlatSchema) =>
  (args: Readonly<Record<string, unknown>>): boolean =>
    schema.required.every((key) => Object.hasOwn(args, key)) &&
    Object.entries(args).every(([key, value]) => {
      const spec = Object.hasOwn(schema.properties, key)
        ? schema.properties[key]
        : undefined;
      if (spec === undefined) {
        return false;
      }
      const types = typeof spec.type === "string" ? [spec.type] : spec.type;
      return types.some((type) => hasJsonType(value, type));
    });

const toolOf = (name: string, schema: FlatSchema): OfferedTool => ({
  name,
  inputJsonSchema: schema,
  accepts: acceptsFlat(schema),
});

const CASE_LAW_SCHEMA: FlatSchema = {
  type: "object",
  properties: {
    query: { type: "string" },
    limit: { type: "integer" },
    court: { type: ["string", "null"] },
  },
  required: ["query"],
  additionalProperties: false,
};

const FEE_SCHEMA: FlatSchema = {
  type: "object",
  properties: {
    amount: { type: "number" },
    currency: { type: "string" },
    billable: { type: "boolean" },
  },
  required: ["amount", "billable"],
  additionalProperties: false,
};

const MATTER_SCHEMA: FlatSchema = {
  type: "object",
  properties: {
    parties: { type: "array" },
    metadata: { type: "object" },
    closedAt: { type: "null" },
  },
  required: [],
  additionalProperties: false,
};

const SCHEMA_BY_TOOL = {
  search_case_law: CASE_LAW_SCHEMA,
  record_fee: FEE_SCHEMA,
  update_matter: MATTER_SCHEMA,
} as const;

type ToolName = keyof typeof SCHEMA_BY_TOOL;

const isToolName = (name: string): name is ToolName =>
  Object.hasOwn(SCHEMA_BY_TOOL, name);

const TOOL_NAMES = Object.keys(SCHEMA_BY_TOOL).filter(isToolName);

const TOOLS = TOOL_NAMES.map((name) => toolOf(name, SCHEMA_BY_TOOL[name]));

const UNOFFERED_TOOL_NAMES = ["delete_matter", "send.email"] as const;

/** The literals the processor recognises outside a block. */
const TAG_LITERALS = ["<think>", "</think>", "<tool_call>", "<function="];

/** Closing tags a Qwen3-Coder parameter value cannot contain. */
const PARAMETER_TERMINATORS = ["</parameter>", "</function>", "</tool_call>"];

const MARKUP_ALPHABET = [
  ...[
    "a",
    "b",
    " ",
    ",",
    ".",
    "\n",
    "\t",
    ">",
    "{",
    "}",
    "=",
    "/",
    '"',
    "_",
    ":",
    "č",
  ],
  "<",
  "<th",
  "ink>",
  "</",
  "tool_call>",
  "function=",
  "parameter=",
  "</parameter>",
];

const markupString = fc.string({
  unit: fc.constantFrom(...MARKUP_ALPHABET),
  maxLength: 12,
});

/**
 * A string argument the Qwen3-Coder format can carry: no closing tag the
 * value would end at, and not a spelling of null (a `["string", "null"]`
 * property reads those as null).
 */
const stringArgument = fc
  .oneof(fc.string({ maxLength: 10 }), markupString)
  .filter(
    (value) =>
      !PARAMETER_TERMINATORS.some((tag) => value.includes(tag)) &&
      !["null", "None"].includes(value.trim()),
  );

const jsonValue = fc.letrec<{ value: unknown }>((tie) => ({
  value: fc.oneof(
    { maxDepth: 2, depthSize: "small" },
    fc.oneof(
      fc.string({ maxLength: 6 }),
      markupString,
      fc.integer(),
      fc.boolean(),
      fc.constant(null),
    ),
    fc.array(tie("value"), { maxLength: 3 }),
    fc.dictionary(
      fc.string({ maxLength: 5 }).filter((key) => key !== "__proto__"),
      tie("value"),
      { maxKeys: 3 },
    ),
  ),
})).value;

const finiteNumber = fc
  .double({ noNaN: true, noDefaultInfinity: true })
  .map((value) => (Object.is(value, -0) ? 0 : value));

const ARGUMENTS_BY_TOOL = {
  search_case_law: fc.record(
    {
      query: stringArgument,
      limit: fc.integer(),
      court: fc.option(stringArgument, { nil: null }),
    },
    { requiredKeys: ["query"] },
  ),
  record_fee: fc.record(
    { amount: finiteNumber, currency: stringArgument, billable: fc.boolean() },
    { requiredKeys: ["amount", "billable"] },
  ),
  update_matter: fc.record(
    {
      parties: fc.array(jsonValue, { maxLength: 3 }),
      metadata: fc.dictionary(
        fc.string({ maxLength: 5 }).filter((key) => key !== "__proto__"),
        jsonValue,
        { maxKeys: 3 },
      ),
      closedAt: fc.constant(null),
    },
    { requiredKeys: [] },
  ),
} as const satisfies Record<ToolName, fc.Arbitrary<Record<string, unknown>>>;

const RENDER_VARIANTS = [
  "hermes-json",
  "llama-function-json",
  "qwen3-coder-xml-wrapped",
  "qwen3-coder-xml",
] as const;

type RenderVariant = (typeof RENDER_VARIANTS)[number];

const FORMAT_OF_VARIANT = {
  "hermes-json": TEXT_TOOL_CALL_FORMAT.hermesJson,
  "llama-function-json": TEXT_TOOL_CALL_FORMAT.llamaFunctionJson,
  "qwen3-coder-xml-wrapped": TEXT_TOOL_CALL_FORMAT.qwen3CoderXml,
  "qwen3-coder-xml": TEXT_TOOL_CALL_FORMAT.qwen3CoderXml,
} as const satisfies Record<RenderVariant, TextToolCallFormat>;

/** JSON that cannot contain a closing tag: `</` is written `<\/`. */
const tagSafeJson = (value: unknown): string =>
  JSON.stringify(value).replaceAll("</", "<\\/");

/** Booleans and null as the Qwen3-Coder template's Jinja `string` filter writes them. */
type ScalarSpelling = "json" | "jinja";

const parameterText = (value: unknown, spelling: ScalarSpelling): string => {
  if (typeof value === "string") {
    return value;
  }
  if (spelling === "jinja" && value === null) {
    return "None";
  }
  if (spelling === "jinja" && typeof value === "boolean") {
    return value ? "True" : "False";
  }
  return tagSafeJson(value);
};

type RenderCallOptions = {
  variant: RenderVariant;
  name: string;
  args: Readonly<Record<string, unknown>>;
  spelling: ScalarSpelling;
};

/** Writes a call the way the format's documentation or chat template does. */
const renderCall = ({
  variant,
  name,
  args,
  spelling,
}: RenderCallOptions): string => {
  const qwen = `<function=${name}>\n${Object.entries(args)
    .map(
      ([key, value]) =>
        `<parameter=${key}>\n${parameterText(value, spelling)}\n</parameter>\n`,
    )
    .join("")}</function>`;
  switch (variant) {
    case "hermes-json":
      return `<tool_call>\n{"name": ${tagSafeJson(name)}, "arguments": ${tagSafeJson(args)}}\n</tool_call>`;
    case "llama-function-json":
      return `<function=${name}>${tagSafeJson(args)}</function>`;
    case "qwen3-coder-xml-wrapped":
      return `<tool_call>\n${qwen}\n</tool_call>`;
    case "qwen3-coder-xml":
      return qwen;
    default:
      variant satisfies never;
      return "";
  }
};

type GeneratedCall = {
  name: ToolName;
  args: Record<string, unknown>;
  variant: RenderVariant;
  spelling: ScalarSpelling;
};

const generatedCall: fc.Arbitrary<GeneratedCall> = fc
  .constantFrom(...TOOL_NAMES)
  .chain((name) =>
    fc.record({
      name: fc.constant(name),
      args: ARGUMENTS_BY_TOOL[name],
      variant: fc.constantFrom(...RENDER_VARIANTS),
      spelling: fc.constantFrom<ScalarSpelling>("json", "jinja"),
    }),
  );

const renderedUnofferedCall = fc
  .record({
    call: generatedCall,
    name: fc.constantFrom(...UNOFFERED_TOOL_NAMES),
  })
  .map(({ call, name }) => renderCall({ ...call, name }));

/** Offered tool, but an argument outside its schema, so `accepts` rejects it. */
const renderedRejectedCall = generatedCall.map((call) =>
  renderCall({ ...call, args: { ...call.args, unexpected: 1 } }),
);

const MALFORMED_CALLS = [
  '<tool_call>{"name": "search_case_law", "arguments": {</tool_call>',
  '<tool_call>{"name": "search_case_law", "arguments": "{}"}</tool_call>',
  '<tool_call>{"name": "search_case_law"}</tool_call>',
  "<tool_call></tool_call>",
  '<function=search_case_law>{"query": </function>',
  '<function=search_case_law>["query"]</function>',
  "<function=search_case_law>\n<parameter=limit>\nfive\n</parameter>\n</function>",
  "<function=record_fee><parameter=amount>1</parameter><parameter=amount>2</parameter></function>",
];

const UNCLOSED_CALLS = [
  '<tool_call>{"name": "search_case_law", "arguments": {}}',
  '<function=search_case_law>{"query": "nájemné"}',
];

const MARKUP_FRAGMENTS = [
  ...TAG_LITERALS,
  "</tool_call>",
  "</function>",
  "<parameter=",
  "</parameter>",
  "<",
  ">",
  "<th",
  "ink>",
  "</thi",
  "{",
  "}",
  "\n",
  " ",
  '"name": ',
  '"arguments": ',
  "<function=search_case_law>",
  "<function=delete_matter>",
  "<parameter=limit>",
  "5",
  "True",
  "Nájemce",
];

const validCallText = generatedCall.map(renderCall);

const tagHeavyText = fc
  .array(
    fc.oneof(
      fc.constantFrom(...MARKUP_FRAGMENTS),
      validCallText,
      renderedUnofferedCall,
      renderedRejectedCall,
      fc.constantFrom(...MALFORMED_CALLS, ...UNCLOSED_CALLS),
      fc.string({ maxLength: 8 }),
    ),
    { maxLength: 16 },
  )
  .map((parts) => parts.join(""));

const offeredTools = fc.subarray([...TOOLS]);

const initialMode = fc.constantFrom<TextRecoveryMode>(
  TEXT_RECOVERY_MODE.text,
  TEXT_RECOVERY_MODE.reasoning,
);

const WHITESPACE_CHARS = new Set([" ", "\t", "\n", "\r"]);

const isWhitespaceOnly = (text: string): boolean =>
  Array.from(text, (char) => WHITESPACE_CHARS.has(char)).every(Boolean);

/** Ordinary text with no `<` at all. */
const plainText = fc.oneof(
  fc.constantFrom(" ", "\n", "\n\n", " \t", ""),
  fc.string({
    unit: fc.constantFrom(
      "a",
      "b",
      " ",
      ",",
      ".",
      "\n",
      ">",
      "{",
      "}",
      "=",
      "/",
      '"',
      "č",
      "ř",
      "§",
    ),
    maxLength: 10,
  }),
  fc.string({ maxLength: 8 }).filter((text) => !text.includes("<")),
);

/** Text that may hold `<` but no tag the processor recognises. */
const tagFreeText = fc
  .oneof(plainText, markupString)
  .filter((text) => !TAG_LITERALS.some((tag) => text.includes(tag)));

const mergeSegments = (
  segments: readonly RecoveredSegment[],
): RecoveredSegment[] => {
  const merged: RecoveredSegment[] = [];
  for (const segment of segments) {
    const last = merged.at(-1);
    if (segment.type === "text" && last?.type === "text") {
      merged[merged.length - 1] = {
        type: "text",
        text: last.text + segment.text,
      };
    } else if (segment.type === "reasoning" && last?.type === "reasoning") {
      merged[merged.length - 1] = {
        type: "reasoning",
        text: last.text + segment.text,
      };
    } else {
      merged.push(segment);
    }
  }
  return merged;
};

const splitAt = (text: string, cuts: readonly number[]): string[] => {
  const points = [
    ...new Set(cuts.map((cut) => cut % (text.length + 1))),
  ].toSorted((left, right) => left - right);
  const chunks: string[] = [];
  let start = 0;
  for (const point of points) {
    chunks.push(text.slice(start, point));
    start = point;
  }
  chunks.push(text.slice(start));
  return chunks;
};

type DocPart =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "stray-close" }
  | { type: "call"; call: GeneratedCall }
  | { type: "verbatim"; text: string };

const docPart: fc.Arbitrary<DocPart> = fc.oneof(
  plainText.map((text) => ({ type: "text" as const, text })),
  fc
    .array(fc.oneof(plainText, markupString, validCallText), { maxLength: 3 })
    .map((parts) => parts.join(""))
    .filter((text) => !text.includes("</think>"))
    .map((text) => ({ type: "reasoning" as const, text })),
  fc.constant({ type: "stray-close" as const }),
  generatedCall.map((call) => ({ type: "call" as const, call })),
  fc
    .oneof(
      renderedUnofferedCall,
      renderedRejectedCall,
      fc.constantFrom(...MALFORMED_CALLS),
    )
    .map((text) => ({ type: "verbatim" as const, text })),
);

type Doc = {
  mode: TextRecoveryMode;
  /** Reasoning before the first `</think>` when the prompt opened the block. */
  leading: { opener: "implicit" | "explicit"; text: string };
  parts: DocPart[];
  unclosed: string | undefined;
};

const doc: fc.Arbitrary<Doc> = fc.record({
  mode: initialMode,
  leading: fc.record({
    opener: fc.constantFrom<"implicit" | "explicit">("implicit", "explicit"),
    text: fc
      .oneof(plainText, markupString)
      .filter(
        (text) =>
          !text.includes("</think>") && !text.trimStart().startsWith("<th"),
      ),
  }),
  parts: fc.array(docPart, { maxLength: 8 }),
  unclosed: fc.option(fc.constantFrom(...UNCLOSED_CALLS), { nil: undefined }),
});

const renderDocPart = (part: DocPart): string => {
  switch (part.type) {
    case "text":
    case "verbatim":
      return part.text;
    case "reasoning":
      return `<think>${part.text}</think>`;
    case "stray-close":
      return "</think>";
    case "call":
      return renderCall(part.call);
    default:
      part satisfies never;
      return "";
  }
};

const renderDoc = ({ mode, leading, parts, unclosed }: Doc): string => {
  const prefix =
    mode === TEXT_RECOVERY_MODE.reasoning
      ? `${leading.opener === "explicit" ? "<think>" : ""}${leading.text}</think>`
      : "";
  return prefix + parts.map(renderDocPart).join("") + (unclosed ?? "");
};

type OracleItem =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | {
      type: "tool-call";
      name: string;
      arguments: Record<string, unknown>;
      format: TextToolCallFormat;
    };

/**
 * The documented output, written from the document's structure: recognised
 * blocks become reasoning or calls, the rest stays text, and a whitespace-only
 * text run next to a recovered call is dropped.
 */
const expectedSegments = ({
  mode,
  leading,
  parts,
  unclosed,
}: Doc): RecoveredSegment[] => {
  const items: OracleItem[] = [];
  if (mode === TEXT_RECOVERY_MODE.reasoning) {
    items.push({ type: "reasoning", text: leading.text });
  }
  for (const part of parts) {
    switch (part.type) {
      case "text":
      case "verbatim":
        items.push({ type: "text", text: part.text });
        break;
      case "reasoning":
        items.push({ type: "reasoning", text: part.text });
        break;
      case "stray-close":
        // Removed only where the template opened the reasoning block.
        if (mode === TEXT_RECOVERY_MODE.text) {
          items.push({ type: "text", text: "</think>" });
        }
        break;
      case "call":
        items.push({
          type: "tool-call",
          name: part.call.name,
          arguments: part.call.args,
          format: FORMAT_OF_VARIANT[part.call.variant],
        });
        break;
      default:
        part satisfies never;
    }
  }
  if (unclosed !== undefined) {
    items.push({ type: "text", text: unclosed });
  }
  const segments: RecoveredSegment[] = [];
  let index = 0;
  while (index < items.length) {
    const item = items[index];
    if (item === undefined) {
      break;
    }
    if (item.type !== "text") {
      if (item.type === "tool-call" || item.text !== "") {
        segments.push(item);
      }
      index += 1;
      continue;
    }
    let end = index;
    let run = "";
    for (let next = items[end]; next?.type === "text"; next = items[end]) {
      run += next.text;
      end += 1;
    }
    const adjacentToCall =
      items[index - 1]?.type === "tool-call" ||
      items[end]?.type === "tool-call";
    const droppable =
      isWhitespaceOnly(run) &&
      adjacentToCall &&
      run.length <= WHITESPACE_RUN_MAX_CHARS;
    if (run !== "" && !droppable) {
      segments.push({ type: "text", text: run });
    }
    index = end;
  }
  return mergeSegments(segments);
};

const textOnly = (segments: readonly RecoveredSegment[]): string =>
  segments
    .map((segment) => (segment.type === "text" ? segment.text : ""))
    .join("");

describe("text recovery (properties)", () => {
  test("splitting the input into chunks never changes the result", async () => {
    await assertProperty(
      "splitting the input into chunks never changes the result",
      fc.property(
        fc.oneof(tagHeavyText, doc.map(renderDoc)),
        fc.array(fc.nat(), { maxLength: 12 }),
        initialMode,
        offeredTools,
        (input, cuts, mode, tools) => {
          const options = { initialMode: mode, offeredTools: tools };
          const recovery = createTextRecovery(options);
          const streamed = splitAt(input, cuts).flatMap((chunk) =>
            recovery.push(chunk),
          );
          streamed.push(...recovery.end());
          expect(mergeSegments(streamed)).toEqual(recoverText(input, options));
        },
      ),
      { numRuns: 400 },
    );
  });

  test("a rendered call parses back to the same call in every format", async () => {
    await assertProperty(
      "a rendered call parses back to the same call in every format",
      fc.property(
        generatedCall,
        tagFreeText,
        tagFreeText,
        (call, before, after) => {
          const segments = recoverText(before + renderCall(call) + after, {
            initialMode: TEXT_RECOVERY_MODE.text,
            offeredTools: TOOLS,
          });
          expect(
            segments.filter((segment) => segment.type === "tool-call"),
          ).toEqual([
            {
              type: "tool-call",
              format: FORMAT_OF_VARIANT[call.variant],
              name: call.name,
              arguments: call.args,
            },
          ]);
          const kept = (text: string): string =>
            isWhitespaceOnly(text) ? "" : text;
          expect(textOnly(segments)).toBe(kept(before) + kept(after));
        },
      ),
      { numRuns: 300 },
    );
  });

  test("recovered calls only name offered tools with accepted arguments", async () => {
    await assertProperty(
      "recovered calls only name offered tools with accepted arguments",
      fc.property(
        tagHeavyText,
        initialMode,
        offeredTools,
        (input, mode, tools) => {
          for (const segment of recoverText(input, {
            initialMode: mode,
            offeredTools: tools,
          })) {
            if (segment.type !== "tool-call") {
              continue;
            }
            const tool = tools.find(({ name }) => name === segment.name);
            expect(tool).toBeDefined();
            expect(tool?.accepts(segment.arguments)).toBe(true);
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  test("a call to a tool that was not offered stays its exact text", async () => {
    await assertProperty(
      "a call to a tool that was not offered stays its exact text",
      fc.property(
        renderedUnofferedCall,
        tagFreeText,
        tagFreeText,
        // With none, no call is recognised and a tag inside one is a tag.
        fc.subarray([...TOOLS], { minLength: 1 }),
        (call, before, after, tools) => {
          const input = before + call + after;
          expect(
            recoverText(input, {
              initialMode: TEXT_RECOVERY_MODE.text,
              offeredTools: tools,
            }),
          ).toEqual([{ type: "text", text: input }]);
        },
      ),
      { numRuns: 200 },
    );
  });

  test("with no tools offered a reasoning tag inside a call is read as one", () => {
    expect(
      recoverText(
        '<function=send.email>{"subject": "<think>which</think>"}</function>',
        { initialMode: TEXT_RECOVERY_MODE.text, offeredTools: [] },
      ),
    ).toEqual([
      { type: "text", text: '<function=send.email>{"subject": "' },
      { type: "reasoning", text: "which" },
      { type: "text", text: '"}</function>' },
    ]);
  });

  test("text without recognised tags comes back unchanged", async () => {
    await assertProperty(
      "text without recognised tags comes back unchanged",
      fc.property(
        fc.oneof(
          tagFreeText,
          fc
            .array(tagFreeText, { maxLength: 6 })
            .map((parts) => parts.join("")),
        ),
        offeredTools,
        (input, tools) => {
          fc.pre(!TAG_LITERALS.some((tag) => input.includes(tag)));
          expect(
            recoverText(input, {
              initialMode: TEXT_RECOVERY_MODE.text,
              offeredTools: tools,
            }),
          ).toEqual(input === "" ? [] : [{ type: "text", text: input }]);
        },
      ),
      { numRuns: 300 },
    );
  });

  test("with no tools offered only reasoning tags change the text", async () => {
    await assertProperty(
      "with no tools offered only reasoning tags change the text",
      fc.property(tagHeavyText, (input) => {
        // A closing tag that nothing opened is text.
        fc.pre(!input.includes("<think>"));
        expect(
          recoverText(input, {
            initialMode: TEXT_RECOVERY_MODE.text,
            offeredTools: [],
          }),
        ).toEqual(input === "" ? [] : [{ type: "text", text: input }]);
      }),
      { numRuns: 300 },
    );
  });

  test("only recognised blocks are removed from the text", async () => {
    await assertProperty(
      "only recognised blocks are removed from the text",
      fc.property(doc, (generated) => {
        expect(
          recoverText(renderDoc(generated), {
            initialMode: generated.mode,
            offeredTools: TOOLS,
          }),
        ).toEqual(expectedSegments(generated));
      }),
      { numRuns: 400 },
    );
  });
});

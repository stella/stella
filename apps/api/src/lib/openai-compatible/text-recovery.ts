import { panic, Result } from "better-result";

import { includes, isRecord, isUnknownArray } from "@/api/lib/type-guards";

/**
 * Repairs assistant text from OpenAI-compatible servers that run local models.
 *
 * Reasoning: `<think>…</think>` blocks left inline in `delta.content` become
 * reasoning segments. A `</think>` with no open block is removed when the
 * model starts its reply in reasoning (its template opened `<think>`, so the
 * model writes the closing tag), and stays text otherwise. Inside
 * reasoning only `</think>` is recognised, so tool-call markup there stays
 * reasoning. Reasoning still open at the end of the stream stays reasoning.
 *
 * Tool calls written as text are recovered in the formats of
 * `TEXT_TOOL_CALL_FORMAT`, only for tools offered in the request and only when
 * the arguments pass the tool's `accepts`. `<tool_call>` and `<function=NAME>`
 * open a block that ends at the first closing tag of its kind; its content is
 * never scanned for other tags. When the body's first characters already rule
 * out every format, the opening tag is plain text and scanning resumes right
 * after it. Any other block that does not yield a call (malformed body, unknown
 * tool, rejected arguments, no closing tag before the end of the stream) stays
 * its exact original text. A block whose body runs past
 * `TOOL_CALL_BLOCK_MAX_CHARS` without closing is not a call: its opener and
 * the first `TOOL_CALL_BLOCK_MAX_CHARS` body characters are text, and scanning
 * resumes after them. With no tools offered, tool-call tags are plain text.
 *
 * Whitespace: a text run is the text between two of stream start, stream end,
 * a reasoning block and a recovered call. A run of only whitespace is dropped
 * when a recovered call directly precedes or follows it, unless it is longer
 * than `WHITESPACE_RUN_MAX_CHARS`. A removed stray `</think>` does not end a
 * run.
 *
 * Text is emitted as soon as it is decided: the processor holds back only a
 * possible tag prefix, the leading whitespace of a text run (at most
 * `WHITESPACE_RUN_MAX_CHARS`), and an open tool-call block (at most
 * `TOOL_CALL_BLOCK_MAX_CHARS`).
 */

/**
 * The longest tool-call body held back while it may still close. Above the
 * arguments a model plausibly writes inline; a longer text-written call stays
 * text, so a stray opening tag never holds back more than this.
 */
export const TOOL_CALL_BLOCK_MAX_CHARS = 32_768;

/** The longest whitespace-only run held back in case a call follows it. */
export const WHITESPACE_RUN_MAX_CHARS = 1024;

export const TEXT_TOOL_CALL_FORMAT = {
  /**
   * `<tool_call>{"name": …, "arguments": {…}}</tool_call>`, the format the
   * Qwen2.5 chat template prescribes:
   * https://huggingface.co/Qwen/Qwen2.5-7B-Instruct/blob/main/tokenizer_config.json
   */
  hermesJson: "hermes-json",
  /**
   * `<function=NAME>{…}</function>`, Llama 3.1 user-defined custom tool calling:
   * https://www.llama.com/docs/model-cards-and-prompt-formats/llama3_1/
   */
  llamaFunctionJson: "llama-function-json",
  /**
   * `<function=NAME><parameter=KEY>\nvalue\n</parameter></function>`,
   * optionally inside `<tool_call>…</tool_call>`, the Qwen3-Coder chat template:
   * https://huggingface.co/Qwen/Qwen3-Coder-30B-A3B-Instruct/blob/main/chat_template.jinja
   */
  qwen3CoderXml: "qwen3-coder-xml",
} as const;

export type TextToolCallFormat =
  (typeof TEXT_TOOL_CALL_FORMAT)[keyof typeof TEXT_TOOL_CALL_FORMAT];

export const TEXT_TOOL_CALL_FORMATS = Object.values(TEXT_TOOL_CALL_FORMAT);

export const TEXT_RECOVERY_MODE = {
  text: "text",
  /** The chat template opened `<think>` in the prompt. */
  reasoning: "reasoning",
} as const;

export type TextRecoveryMode =
  (typeof TEXT_RECOVERY_MODE)[keyof typeof TEXT_RECOVERY_MODE];

export type OfferedTool = {
  name: string;
  /** JSON Schema of the tool input, used to type `<parameter=...>` values. */
  inputJsonSchema: Readonly<Record<string, unknown>>;
  /** Whether arguments satisfy the tool's input schema. */
  accepts: (args: Readonly<Record<string, unknown>>) => boolean;
};

type RecoveredToolCall = {
  type: "tool-call";
  format: TextToolCallFormat;
  name: string;
  arguments: Record<string, unknown>;
};

export type RecoveredSegment =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | RecoveredToolCall;

export type TextRecoveryOptions = {
  initialMode: TextRecoveryMode;
  offeredTools: readonly OfferedTool[];
};

const THINK_OPEN = "<think>";
const THINK_CLOSE = "</think>";
const TOOL_CALL_OPEN = "<tool_call>";
const TOOL_CALL_CLOSE = "</tool_call>";
const FUNCTION_OPEN_PREFIX = "<function=";
const FUNCTION_CLOSE = "</function>";
const PARAMETER_OPEN_PREFIX = "<parameter=";
const PARAMETER_CLOSE = "</parameter>";
const TAG_START = "<";
const TAG_END = ">";
/** The Chat Completions limit on function names. */
const MAX_TOOL_NAME_LENGTH = 64;
/** How much of a block body the early rejection check looks at. */
const BLOCK_HEAD_LENGTH = 32;
const TEMPLATE_VALUE_NEWLINE = "\n";

const WHITESPACE: ReadonlySet<string> = new Set([" ", "\t", "\n", "\r"]);
const TOOL_NAME_CHAR = /^[\w.-]$/u;
const JSON_INTEGER = /^-?(?:0|[1-9]\d*)$/u;
const JSON_NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/u;

/**
 * Value types a `<parameter=...>` text can be coerced to, in the order they
 * are tried when a property declares several. `string` accepts anything, so
 * it comes last.
 */
const JSON_SCHEMA_TYPES = [
  "null",
  "boolean",
  "integer",
  "number",
  "object",
  "array",
  "string",
] as const;

type JsonSchemaType = (typeof JSON_SCHEMA_TYPES)[number];

const isWhitespace = (char: string | undefined): boolean =>
  char !== undefined && WHITESPACE.has(char);

const skipWhitespace = (text: string, from: number): number => {
  let index = from;
  while (isWhitespace(text[index])) {
    index += 1;
  }
  return index;
};

const trimWhitespace = (text: string): string => {
  const start = skipWhitespace(text, 0);
  let end = text.length;
  while (end > start && isWhitespace(text[end - 1])) {
    end -= 1;
  }
  return text.slice(start, end);
};

type Parsed<T> = { type: "parsed"; value: T } | { type: "malformed" };

const MALFORMED = { type: "malformed" } as const;

const parsed = <T>(value: T): Parsed<T> => ({ type: "parsed", value });

const parseJsonObject = (text: string): Parsed<Record<string, unknown>> => {
  const result = Result.try((): unknown => JSON.parse(text));
  return result.isOk() && isRecord(result.value)
    ? parsed(result.value)
    : MALFORMED;
};

const declaredTypesOf = (schema: unknown): ReadonlySet<JsonSchemaType> => {
  const types = new Set<JsonSchemaType>();
  const addFrom = (node: unknown): void => {
    if (!isRecord(node)) {
      return;
    }
    const type = node["type"];
    for (const candidate of isUnknownArray(type) ? type : [type]) {
      if (
        typeof candidate === "string" &&
        includes(JSON_SCHEMA_TYPES, candidate)
      ) {
        types.add(candidate);
      }
    }
  };
  addFrom(schema);
  if (isRecord(schema)) {
    for (const variants of [schema["anyOf"], schema["oneOf"]]) {
      for (const variant of isUnknownArray(variants) ? variants : []) {
        addFrom(variant);
      }
    }
  }
  return types;
};

const propertySchemaOf = (tool: OfferedTool, key: string): unknown => {
  const properties = tool.inputJsonSchema["properties"];
  return isRecord(properties) && Object.hasOwn(properties, key)
    ? properties[key]
    : undefined;
};

/** A token already matched against the JSON number grammar, read as JSON. */
const jsonNumber = (token: string): number | undefined => {
  const result = Result.try((): unknown => JSON.parse(token));
  return result.isOk() && typeof result.value === "number"
    ? result.value
    : undefined;
};

/**
 * Parameter values are text. The Qwen3-Coder template renders booleans and
 * null through Jinja's `string` filter (`True`, `False`, `None`), so those
 * spellings are accepted beside the JSON ones.
 */
const coerceAs = (schemaType: JsonSchemaType, raw: string): Parsed<unknown> => {
  if (schemaType === "string") {
    return parsed(raw);
  }
  const value = trimWhitespace(raw);
  switch (schemaType) {
    case "null":
      return value === "null" || value === "None" ? parsed(null) : MALFORMED;
    case "boolean":
      if (value === "true" || value === "True") {
        return parsed(true);
      }
      return value === "false" || value === "False" ? parsed(false) : MALFORMED;
    case "integer": {
      const number = JSON_INTEGER.test(value) ? jsonNumber(value) : undefined;
      return number !== undefined && Number.isSafeInteger(number)
        ? parsed(number)
        : MALFORMED;
    }
    case "number": {
      const number = JSON_NUMBER.test(value) ? jsonNumber(value) : undefined;
      return number !== undefined && Number.isFinite(number)
        ? parsed(number)
        : MALFORMED;
    }
    case "object":
      return parseJsonObject(value);
    case "array": {
      const result = Result.try((): unknown => JSON.parse(value));
      return result.isOk() && isUnknownArray(result.value)
        ? parsed(result.value)
        : MALFORMED;
    }
    default:
      schemaType satisfies never;
      return panic("Unhandled JSON schema type");
  }
};

/** A property without a declared type keeps its text; `accepts` decides. */
const coerceParameter = (raw: string, schema: unknown): Parsed<unknown> => {
  const types = declaredTypesOf(schema);
  if (types.size === 0) {
    return parsed(raw);
  }
  for (const type of JSON_SCHEMA_TYPES) {
    if (!types.has(type)) {
      continue;
    }
    const coerced = coerceAs(type, raw);
    if (coerced.type === "parsed") {
      return coerced;
    }
  }
  return MALFORMED;
};

/** The template writes each value on its own line between the tags. */
const stripTemplateNewlines = (raw: string): string => {
  const withoutLeading = raw.startsWith(TEMPLATE_VALUE_NEWLINE)
    ? raw.slice(TEMPLATE_VALUE_NEWLINE.length)
    : raw;
  return withoutLeading.endsWith(TEMPLATE_VALUE_NEWLINE)
    ? withoutLeading.slice(0, -TEMPLATE_VALUE_NEWLINE.length)
    : withoutLeading;
};

const parseParameters = (
  tool: OfferedTool,
  inner: string,
): Parsed<Record<string, unknown>> => {
  const entries: [string, unknown][] = [];
  const seen = new Set<string>();
  let index = skipWhitespace(inner, 0);
  while (index < inner.length) {
    if (!inner.startsWith(PARAMETER_OPEN_PREFIX, index)) {
      return MALFORMED;
    }
    const keyStart = index + PARAMETER_OPEN_PREFIX.length;
    const keyEnd = inner.indexOf(TAG_END, keyStart);
    if (keyEnd === -1) {
      return MALFORMED;
    }
    const key = inner.slice(keyStart, keyEnd);
    if (
      key === "" ||
      key.includes(TAG_START) ||
      key.includes(TEMPLATE_VALUE_NEWLINE) ||
      seen.has(key)
    ) {
      return MALFORMED;
    }
    const valueStart = keyEnd + TAG_END.length;
    const valueEnd = inner.indexOf(PARAMETER_CLOSE, valueStart);
    if (valueEnd === -1) {
      return MALFORMED;
    }
    const value = coerceParameter(
      stripTemplateNewlines(inner.slice(valueStart, valueEnd)),
      propertySchemaOf(tool, key),
    );
    if (value.type === "malformed") {
      return MALFORMED;
    }
    seen.add(key);
    entries.push([key, value.value]);
    index = skipWhitespace(inner, valueEnd + PARAMETER_CLOSE.length);
  }
  // fromEntries defines own properties, so a `__proto__` key stays data.
  return parsed(Object.fromEntries(entries));
};

type CallParse =
  { type: "recovered"; call: RecoveredToolCall } | { type: "malformed" };

type FinishCallArgs = {
  tool: OfferedTool;
  format: TextToolCallFormat;
  args: Parsed<Record<string, unknown>>;
};

const finishCall = ({ tool, format, args }: FinishCallArgs): CallParse =>
  args.type === "parsed" && tool.accepts(args.value)
    ? {
        type: "recovered",
        call: {
          type: "tool-call",
          format,
          name: tool.name,
          arguments: args.value,
        },
      }
    : MALFORMED;

type BlockOpener =
  { type: "tool-call-tag" } | { type: "function-tag"; name: string };

type OpenBlock = {
  opener: BlockOpener;
  openerText: string;
  closeTag: string;
  /** Body chunks received so far; joined only when the block resolves. */
  body: string[];
  bodyLength: number;
  /** The last `closeTag.length - 1` body characters, for a split closing tag. */
  tail: string;
  /** The first `BLOCK_HEAD_LENGTH` body characters received. */
  head: string;
};

type BlockAdvance =
  | { type: "waiting" }
  /** The body ran past the cap: the opener and `text` are text, `rescan` is scanned again. */
  | { type: "overflowed"; text: string; rescan: string }
  | { type: "recovered"; call: RecoveredToolCall; rest: string }
  /** The block stays text: `text` is its exact source, `rest` follows it. */
  | { type: "kept-as-text"; text: string; rest: string }
  /** Not a block after all: the opener is text and `rescan` is scanned again. */
  | { type: "not-a-block"; rescan: string };

type TagMatch =
  | { type: "think-open" }
  | { type: "think-close" }
  | { type: "tool-call-open" }
  | { type: "function-open"; name: string; length: number }
  | { type: "incomplete" }
  | { type: "none" };

const LITERAL_TAGS = [
  { tag: THINK_OPEN, match: { type: "think-open" } },
  { tag: THINK_CLOSE, match: { type: "think-close" } },
  { tag: TOOL_CALL_OPEN, match: { type: "tool-call-open" } },
] as const satisfies readonly { tag: string; match: TagMatch }[];

/**
 * The tags a scan recognises: tool-call tags only when tools were offered,
 * so a reply with no tools to call never holds text back for one.
 */
type TagSet = {
  literals: readonly (typeof LITERAL_TAGS)[number][];
  functionTags: "recognised" | "ignored";
  prefixCandidates: readonly string[];
};

const tagSet = (toolTags: "recognised" | "ignored"): TagSet => {
  const literals = LITERAL_TAGS.filter(
    ({ match }) => toolTags === "recognised" || match.type !== "tool-call-open",
  );
  const tags = literals.map(({ tag }) => tag);
  return {
    literals,
    functionTags: toolTags,
    prefixCandidates:
      toolTags === "recognised" ? [...tags, FUNCTION_OPEN_PREFIX] : tags,
  };
};

/** Classifies the text at `position`, which holds a `<`. */
const classifyTag = (
  tags: TagSet,
  text: string,
  position: number,
): TagMatch => {
  for (const { tag, match } of tags.literals) {
    if (text.startsWith(tag, position)) {
      return match;
    }
  }
  if (
    tags.functionTags === "recognised" &&
    text.startsWith(FUNCTION_OPEN_PREFIX, position)
  ) {
    const nameStart = position + FUNCTION_OPEN_PREFIX.length;
    let nameEnd = nameStart;
    while (
      nameEnd < text.length &&
      nameEnd - nameStart <= MAX_TOOL_NAME_LENGTH &&
      TOOL_NAME_CHAR.test(text.charAt(nameEnd))
    ) {
      nameEnd += 1;
    }
    const nameLength = nameEnd - nameStart;
    if (nameLength > MAX_TOOL_NAME_LENGTH) {
      return { type: "none" };
    }
    if (nameEnd === text.length) {
      return { type: "incomplete" };
    }
    if (text.charAt(nameEnd) !== TAG_END || nameLength === 0) {
      return { type: "none" };
    }
    return {
      type: "function-open",
      name: text.slice(nameStart, nameEnd),
      length: nameEnd + TAG_END.length - position,
    };
  }
  const remaining = text.length - position;
  const couldBecomeTag = tags.prefixCandidates.some(
    (tag) => remaining < tag.length && tag.startsWith(text.slice(position)),
  );
  return couldBecomeTag ? { type: "incomplete" } : { type: "none" };
};

/** Length of the longest proper prefix of `tag` that ends `text`. */
const partialTagSuffixLength = (
  text: string,
  from: number,
  tag: string,
): number => {
  for (
    let length = Math.min(tag.length - 1, text.length - from);
    length > 0;
    length -= 1
  ) {
    if (text.endsWith(tag.slice(0, length))) {
      return length;
    }
  }
  return 0;
};

/**
 * Whether a body starting with `bodyStart` cannot begin any supported format.
 * A longer body start keeps this verdict, so a block can release its opener
 * before the closing tag arrives. A partial closing tag in `bodyStart` can
 * flip the verdict only for a body that is a strict prefix of a format opener;
 * such a body holds no tag, so both outcomes yield the same text.
 */
const isImpossibleBodyStart = (
  opener: BlockOpener,
  bodyStart: string,
): boolean => {
  const start = skipWhitespace(bodyStart, 0);
  if (start === bodyStart.length) {
    return false;
  }
  const content = bodyStart.slice(start);
  if (content.startsWith("{")) {
    return false;
  }
  const prefix =
    opener.type === "tool-call-tag"
      ? FUNCTION_OPEN_PREFIX
      : PARAMETER_OPEN_PREFIX;
  return content.length >= prefix.length
    ? !content.startsWith(prefix)
    : !prefix.startsWith(content);
};

/** Appends, merging into a preceding text or reasoning segment of the same type. */
const appendMerged = (
  segments: RecoveredSegment[],
  segment: RecoveredSegment,
): void => {
  const last = segments.at(-1);
  if (segment.type === "text" && last?.type === "text") {
    segments[segments.length - 1] = {
      type: "text",
      text: last.text + segment.text,
    };
    return;
  }
  if (segment.type === "reasoning" && last?.type === "reasoning") {
    segments[segments.length - 1] = {
      type: "reasoning",
      text: last.text + segment.text,
    };
    return;
  }
  segments.push(segment);
};

type SegmentBoundary = "start" | "reasoning" | "tool-call";

type TextRun = { type: "whitespace-only"; held: string } | { type: "content" };

const createSegmentSink = () => {
  let segments: RecoveredSegment[] = [];
  let previous: SegmentBoundary = "start";
  let run: TextRun = { type: "whitespace-only", held: "" };

  const append = (segment: RecoveredSegment): void => {
    appendMerged(segments, segment);
  };

  const closeRun = (next: "reasoning" | "tool-call" | "end"): void => {
    if (
      run.type === "whitespace-only" &&
      run.held !== "" &&
      previous !== "tool-call" &&
      next !== "tool-call"
    ) {
      append({ type: "text", text: run.held });
    }
    run = { type: "whitespace-only", held: "" };
  };

  return {
    text: (text: string): void => {
      if (text === "") {
        return;
      }
      switch (run.type) {
        case "content":
          append({ type: "text", text });
          return;
        case "whitespace-only": {
          const held = run.held + text;
          if (
            skipWhitespace(text, 0) === text.length &&
            held.length <= WHITESPACE_RUN_MAX_CHARS
          ) {
            run = { type: "whitespace-only", held };
            return;
          }
          append({ type: "text", text: held });
          run = { type: "content" };
          return;
        }
        default:
          run satisfies never;
          panic("Unhandled text run");
      }
    },
    openReasoning: (): void => {
      closeRun("reasoning");
      previous = "reasoning";
    },
    reasoning: (text: string): void => {
      if (text !== "") {
        append({ type: "reasoning", text });
      }
    },
    call: (call: RecoveredToolCall): void => {
      closeRun("tool-call");
      append(call);
      previous = "tool-call";
    },
    end: (): void => {
      closeRun("end");
    },
    take: (): RecoveredSegment[] => {
      const taken = segments;
      segments = [];
      return taken;
    },
  };
};

type OfferedToolsByName = ReadonlyMap<string, OfferedTool>;

type FeedStage = "streaming" | "final";

const parseToolCallBody = (
  tools: OfferedToolsByName,
  body: string,
): CallParse => {
  const content = trimWhitespace(body);
  if (content.startsWith("{")) {
    const object = parseJsonObject(content);
    if (object.type === "malformed") {
      return MALFORMED;
    }
    const name = object.value["name"];
    const args = object.value["arguments"];
    const tool = typeof name === "string" ? tools.get(name) : undefined;
    if (
      tool === undefined ||
      Object.keys(object.value).length !== 2 ||
      !isRecord(args)
    ) {
      return MALFORMED;
    }
    return finishCall({
      tool,
      format: TEXT_TOOL_CALL_FORMAT.hermesJson,
      args: parsed(args),
    });
  }
  if (!content.startsWith(FUNCTION_OPEN_PREFIX)) {
    return MALFORMED;
  }
  const nameStart = FUNCTION_OPEN_PREFIX.length;
  const nameEnd = content.indexOf(TAG_END, nameStart);
  const tool =
    nameEnd === -1 ? undefined : tools.get(content.slice(nameStart, nameEnd));
  if (tool === undefined) {
    return MALFORMED;
  }
  const innerStart = nameEnd + TAG_END.length;
  const closeAt = content.indexOf(FUNCTION_CLOSE, innerStart);
  if (closeAt === -1 || closeAt + FUNCTION_CLOSE.length !== content.length) {
    return MALFORMED;
  }
  return finishCall({
    tool,
    format: TEXT_TOOL_CALL_FORMAT.qwen3CoderXml,
    args: parseParameters(tool, content.slice(innerStart, closeAt)),
  });
};

type ParseBlockArgs = {
  tools: OfferedToolsByName;
  opener: BlockOpener;
  body: string;
};

const parseBlock = ({ tools, opener, body }: ParseBlockArgs): CallParse => {
  switch (opener.type) {
    case "tool-call-tag":
      return parseToolCallBody(tools, body);
    case "function-tag": {
      const tool = tools.get(opener.name);
      if (tool === undefined) {
        return MALFORMED;
      }
      const content = trimWhitespace(body);
      return content.startsWith("{")
        ? finishCall({
            tool,
            format: TEXT_TOOL_CALL_FORMAT.llamaFunctionJson,
            args: parseJsonObject(content),
          })
        : finishCall({
            tool,
            format: TEXT_TOOL_CALL_FORMAT.qwen3CoderXml,
            args: parseParameters(tool, body),
          });
    }
    default:
      opener satisfies never;
      return panic("Unhandled block opener");
  }
};

const openBlock = (
  match: Extract<TagMatch, { type: "tool-call-open" | "function-open" }>,
  openerText: string,
): OpenBlock => {
  const base = { openerText, body: [], bodyLength: 0, tail: "", head: "" };
  switch (match.type) {
    case "tool-call-open":
      return {
        ...base,
        opener: { type: "tool-call-tag" },
        closeTag: TOOL_CALL_CLOSE,
      };
    case "function-open":
      return {
        ...base,
        opener: { type: "function-tag", name: match.name },
        closeTag: FUNCTION_CLOSE,
      };
    default:
      match satisfies never;
      return panic("Unhandled block opener tag");
  }
};

type AdvanceBlockArgs = {
  tools: OfferedToolsByName;
  block: OpenBlock;
  /** Input received after what the block already holds. */
  data: string;
  stage: FeedStage;
};

const overflowed = (body: string): BlockAdvance => ({
  type: "overflowed",
  text: body.slice(0, TOOL_CALL_BLOCK_MAX_CHARS),
  rescan: body.slice(TOOL_CALL_BLOCK_MAX_CHARS),
});

/** Feeds a block; it waits, yields a call, stays text, or turns out not to be a block. */
const advanceBlock = ({
  tools,
  block,
  data,
  stage,
}: AdvanceBlockArgs): BlockAdvance => {
  const window = block.tail + data;
  const found = window.indexOf(block.closeTag);
  if (found !== -1) {
    const all = block.body.join("") + data;
    const bodyEnd = block.bodyLength - block.tail.length + found;
    const body = all.slice(0, bodyEnd);
    if (isImpossibleBodyStart(block.opener, body.slice(0, BLOCK_HEAD_LENGTH))) {
      return { type: "not-a-block", rescan: all };
    }
    if (bodyEnd > TOOL_CALL_BLOCK_MAX_CHARS) {
      return overflowed(all);
    }
    const blockEnd = bodyEnd + block.closeTag.length;
    const outcome = parseBlock({ tools, opener: block.opener, body });
    switch (outcome.type) {
      case "recovered":
        return {
          type: "recovered",
          call: outcome.call,
          rest: all.slice(blockEnd),
        };
      case "malformed":
        return {
          type: "kept-as-text",
          text: block.openerText + all.slice(0, blockEnd),
          rest: all.slice(blockEnd),
        };
      default:
        outcome satisfies never;
        return panic("Unhandled block parse outcome");
    }
  }
  block.body.push(data);
  block.bodyLength += data.length;
  block.tail = window.slice(-(block.closeTag.length - 1));
  if (block.head.length < BLOCK_HEAD_LENGTH) {
    block.head += data.slice(0, BLOCK_HEAD_LENGTH - block.head.length);
  }
  if (isImpossibleBodyStart(block.opener, block.head)) {
    return { type: "not-a-block", rescan: block.body.join("") };
  }
  // A closing tag can no longer start within the cap: any later close
  // starts at or after the held partial tail.
  if (
    block.bodyLength - (block.closeTag.length - 1) >
    TOOL_CALL_BLOCK_MAX_CHARS
  ) {
    return overflowed(block.body.join(""));
  }
  if (stage === "final") {
    return {
      type: "kept-as-text",
      text: block.openerText + block.body.join(""),
      rest: "",
    };
  }
  return { type: "waiting" };
};

type ScanMode =
  | { type: "text" }
  /** `leadingOpener`: whether an explicit `<think>` may still open the block. */
  | { type: "reasoning"; leadingOpener: "allowed" | "settled" }
  | { type: "block"; block: OpenBlock };

export type TextRecovery = {
  /** Feeds a chunk; returns the segments it decided. */
  push: (chunk: string) => RecoveredSegment[];
  /** Ends the stream; returns the remaining segments. */
  end: () => RecoveredSegment[];
};

/** Streaming processor: push chunks, then end. */
export const createTextRecovery = ({
  initialMode,
  offeredTools,
}: TextRecoveryOptions): TextRecovery => {
  const tools = new Map(offeredTools.map((tool) => [tool.name, tool]));
  const tags = tagSet(tools.size === 0 ? "ignored" : "recognised");
  // A model whose template opens `<think>` writes the closing tag itself; one
  // that answers directly may be writing about the tag.
  const strayThinkClose =
    initialMode === TEXT_RECOVERY_MODE.reasoning ? "removed" : "kept";
  const sink = createSegmentSink();
  let pending = "";
  let lifecycle: "open" | "ended" = "open";
  let mode: ScanMode;
  switch (initialMode) {
    case TEXT_RECOVERY_MODE.text:
      mode = { type: "text" };
      break;
    case TEXT_RECOVERY_MODE.reasoning:
      sink.openReasoning();
      mode = { type: "reasoning", leadingOpener: "allowed" };
      break;
    default:
      initialMode satisfies never;
      return panic("Unhandled text recovery mode");
  }

  const feed = (input: string, stage: FeedStage): void => {
    let text = input;
    let position = 0;
    pending = "";
    for (;;) {
      switch (mode.type) {
        case "text": {
          const tagStart = text.indexOf(TAG_START, position);
          if (tagStart === -1) {
            sink.text(text.slice(position));
            return;
          }
          sink.text(text.slice(position, tagStart));
          position = tagStart;
          const match = classifyTag(tags, text, position);
          switch (match.type) {
            case "incomplete":
              if (stage === "streaming") {
                pending = text.slice(position);
                return;
              }
              sink.text(TAG_START);
              position += TAG_START.length;
              break;
            case "none":
              sink.text(TAG_START);
              position += TAG_START.length;
              break;
            case "think-open":
              sink.openReasoning();
              mode = { type: "reasoning", leadingOpener: "settled" };
              position += THINK_OPEN.length;
              break;
            case "think-close":
              if (strayThinkClose === "kept") {
                sink.text(THINK_CLOSE);
              }
              position += THINK_CLOSE.length;
              break;
            case "tool-call-open":
            case "function-open": {
              const length =
                match.type === "tool-call-open"
                  ? TOOL_CALL_OPEN.length
                  : match.length;
              const openerText = text.slice(position, position + length);
              position += length;
              mode = { type: "block", block: openBlock(match, openerText) };
              break;
            }
            default:
              match satisfies never;
              panic("Unhandled tag match");
          }
          break;
        }
        case "reasoning": {
          if (mode.leadingOpener === "allowed") {
            const contentStart = skipWhitespace(text, position);
            sink.reasoning(text.slice(position, contentStart));
            position = contentStart;
            if (position === text.length && stage === "streaming") {
              return;
            }
            if (text.startsWith(THINK_OPEN, position)) {
              position += THINK_OPEN.length;
            } else if (
              stage === "streaming" &&
              THINK_OPEN.startsWith(text.slice(position))
            ) {
              pending = text.slice(position);
              return;
            }
            mode = { type: "reasoning", leadingOpener: "settled" };
            break;
          }
          const closeAt = text.indexOf(THINK_CLOSE, position);
          if (closeAt !== -1) {
            sink.reasoning(text.slice(position, closeAt));
            position = closeAt + THINK_CLOSE.length;
            mode = { type: "text" };
            break;
          }
          const held =
            stage === "streaming"
              ? partialTagSuffixLength(text, position, THINK_CLOSE)
              : 0;
          sink.reasoning(text.slice(position, text.length - held));
          pending = text.slice(text.length - held);
          return;
        }
        case "block": {
          const { block } = mode;
          const advance = advanceBlock({
            tools,
            block,
            data: text.slice(position),
            stage,
          });
          switch (advance.type) {
            case "waiting":
              return;
            case "recovered":
              sink.call(advance.call);
              text = advance.rest;
              break;
            case "kept-as-text":
              sink.text(advance.text);
              text = advance.rest;
              break;
            case "not-a-block":
              sink.text(block.openerText);
              text = advance.rescan;
              break;
            case "overflowed":
              sink.text(block.openerText + advance.text);
              text = advance.rescan;
              break;
            default:
              advance satisfies never;
              panic("Unhandled block advance");
          }
          mode = { type: "text" };
          position = 0;
          break;
        }
        default:
          mode satisfies never;
          panic("Unhandled scan mode");
      }
    }
  };

  const assertOpen = (): void => {
    if (lifecycle === "ended") {
      panic("Text recovery already ended");
    }
  };

  return {
    push: (chunk) => {
      assertOpen();
      feed(pending + chunk, "streaming");
      return sink.take();
    },
    end: () => {
      assertOpen();
      lifecycle = "ended";
      feed(pending, "final");
      sink.end();
      return sink.take();
    },
  };
};

/** The whole-text result: `push(text)` then `end()`, adjacent segments merged. */
export const recoverText = (
  text: string,
  options: TextRecoveryOptions,
): RecoveredSegment[] => {
  const recovery = createTextRecovery(options);
  const segments: RecoveredSegment[] = [];
  for (const segment of [...recovery.push(text), ...recovery.end()]) {
    appendMerged(segments, segment);
  }
  return segments;
};

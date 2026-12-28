import { panic, Result } from "better-result";
import { readFileSync } from "node:fs";
import path from "node:path";
import * as v from "valibot";

import { type Deferred, deferred, withFakeServer } from "@stll/test-kit";

/**
 * A model provider on 127.0.0.1 for a real agent CLI: it speaks the
 * Responses API and answers each request with the next reply of a test's
 * script. Its replies are the recorded ones in `provider-wire`, retold with
 * the script's words, tool and arguments, so the protocol is described only
 * by what was recorded. A request the script does not expect fails the test
 * by name, and so does a reply nobody asked for.
 */

const RECORDINGS = path.join(
  import.meta.dir,
  "../../../apps/api/src/tests/fixtures/provider-wire/openai",
);

const RecordingSchema = v.looseObject({
  exchanges: v.tuple([
    v.looseObject({
      response: v.looseObject({
        status: v.number(),
        headers: v.record(v.string(), v.string()),
        body: v.looseObject({ encoding: v.literal("text"), text: v.string() }),
      }),
    }),
  ]),
});

const recordedResponse = (scenario: "text" | "tool-call" | "rate-limit") =>
  v.parse(
    RecordingSchema,
    JSON.parse(
      readFileSync(path.join(RECORDINGS, `${scenario}.json`), "utf-8"),
    ),
  ).exchanges[0].response;

const StreamEventSchema = v.looseObject({
  type: v.string(),
  sequence_number: v.number(),
});
export type StreamEvent = v.InferOutput<typeof StreamEventSchema>;

const DATA_LINE = "data: ";

/** The events of a server-sent stream, in order. */
export const streamEvents = (body: string): StreamEvent[] =>
  body
    .split("\n")
    .filter((line) => line.startsWith(DATA_LINE))
    .map((line) =>
      v.parse(StreamEventSchema, JSON.parse(line.slice(DATA_LINE.length))),
    );

const frame = (event: StreamEvent) =>
  `event: ${event.type}\n${DATA_LINE}${JSON.stringify(event)}\n\n`;

/** What a recorded reply said, in the item its last event completes with. */
const CompletedSchema = v.looseObject({
  response: v.looseObject({
    id: v.string(),
    output: v.tuple([
      v.variant("type", [
        v.looseObject({
          type: v.literal("message"),
          id: v.string(),
          content: v.tuple([v.looseObject({ text: v.string() })]),
        }),
        v.looseObject({
          type: v.literal("function_call"),
          id: v.string(),
          call_id: v.string(),
          name: v.string(),
          arguments: v.string(),
        }),
      ]),
    ]),
  }),
});

const isDelta = ({ type }: StreamEvent) => type.endsWith(".delta");

type Edit = (value: unknown) => unknown;

/** `value` with `edit` applied to it and to everything inside it. */
const edited = (value: unknown, edit: Edit): unknown => {
  if (Array.isArray(value)) {
    return edit(value.map((entry) => edited(entry, edit)));
  }
  if (typeof value === "object" && value !== null) {
    return edit(
      Object.fromEntries(
        Object.entries(value).map(([key, entry]) => [key, edited(entry, edit)]),
      ),
    );
  }
  return edit(value);
};

/** Puts each of the recording's own strings in the script's words. */
const inWords =
  (words: ReadonlyMap<string, string>): Edit =>
  (value) =>
    typeof value === "string" ? (words.get(value) ?? value) : value;

/** A word and the space after it, as a model streams its text. */
const wordsOf = (text: string): readonly string[] =>
  text.match(/\S+\s*|\s+/gu) ?? [];

/** A recorded stream after `edit`, streaming `content` word by word. */
const retold = (
  recorded: readonly StreamEvent[],
  edit: Edit,
  content: string,
): StreamEvent[] => {
  const told = recorded.map((event) =>
    v.parse(StreamEventSchema, edited(event, edit)),
  );
  const first = told.findIndex(isDelta);
  const template = told[first] ?? panic("The recorded reply streams nothing");
  return [
    ...told.slice(0, first),
    ...wordsOf(content).map((delta) => ({ ...template, delta })),
    ...told.slice(first).filter((event) => !isDelta(event)),
  ].map((event, index) => ({ ...event, sequence_number: index }));
};

/** The ids a reply carries: its own, its item's and its call's. */
type ReplyIds = { response: string; item: string; call: string };

/** The recorded text answer, saying `text`. */
export const answerEvents = (text: string, ids: ReplyIds): StreamEvent[] => {
  const recorded = streamEvents(recordedResponse("text").body.text);
  const { id, output } = v.parse(CompletedSchema, recorded.at(-1)).response;
  const [item] = output;
  if (item.type !== "message") {
    return panic("The recorded text reply holds no message");
  }
  return retold(
    recorded,
    inWords(
      new Map([
        [id, ids.response],
        [item.id, ids.item],
        [item.content[0].text, text],
      ]),
    ),
    text,
  );
};

/** A tool as a model request offers it, and as a call names it. */
type ProviderTool = { namespace: string | null; name: string };

type CallEventsOptions = {
  tool: ProviderTool;
  input: Readonly<Record<string, unknown>>;
  ids: ReplyIds;
};

const FunctionCallSchema = v.looseObject({ type: v.literal("function_call") });

/**
 * The recorded tool call, calling `tool` with `input`. The recorded request
 * offered no namespaces; a call of a namespaced tool names it in the field
 * the provider's own schema has for that (`local-provider.test.ts`).
 */
export const callEvents = ({
  tool: { namespace, name },
  input,
  ids,
}: CallEventsOptions): StreamEvent[] => {
  const recorded = streamEvents(recordedResponse("tool-call").body.text);
  const { id, output } = v.parse(CompletedSchema, recorded.at(-1)).response;
  const [item] = output;
  if (item.type !== "function_call") {
    return panic("The recorded tool call reply holds no call");
  }
  const sent = JSON.stringify(input);
  const words = inWords(
    new Map([
      [id, ids.response],
      [item.id, ids.item],
      [item.call_id, ids.call],
      [item.name, name],
      [item.arguments, sent],
    ]),
  );
  return retold(
    recorded,
    namespace === null
      ? words
      : (value) => {
          const call = v.safeParse(FunctionCallSchema, value);
          return call.success ? { ...call.output, namespace } : words(value);
        },
    sent,
  );
};

const isItem = ({ type }: StreamEvent) =>
  type.startsWith("response.output_item.");

/**
 * The recorded answer's opening, then the failure of a model at capacity. No
 * recording holds one: the code is the one Codex itself reads, and a Codex
 * that stops reading it fails the capacity tests.
 */
const overloadedEvents = (ids: ReplyIds): StreamEvent[] => {
  const events = answerEvents("", ids);
  const opening = events.slice(0, events.findIndex(isItem));
  const { response } = v.parse(
    v.looseObject({ response: v.looseObject({}) }),
    opening.at(-1),
  );
  return [
    ...opening,
    {
      type: "response.failed",
      sequence_number: opening.length,
      response: {
        ...response,
        status: "failed",
        error: {
          code: "server_is_overloaded",
          message: "The model is at capacity.",
        },
      },
    },
  ];
};

/** One reply of the model. */
export type ProviderReply = {
  /**
   * The reply is for a request whose input holds this text, whenever that
   * request comes: agents at work side by side ask in any order. A reply
   * without it answers the next request no such reply is for.
   */
  answering?: string;
} & (
  | {
      type: "answer";
      text: string;
      /** The reply stops after its first word until this settles. */
      heldUntil?: Promise<void>;
    }
  | {
      type: "call";
      tool: ProviderTool;
      input: Readonly<Record<string, unknown>>;
    }
  /** The stream ends inside the answer, without its closing events. */
  | { type: "cut_off"; text: string }
  /** The model is at capacity; it says so once `heldUntil` settles. */
  | { type: "overloaded"; heldUntil?: Promise<void> }
  /** The plan's allowance is used up until `resetsAt`, in Unix seconds. */
  | { type: "usage_limit"; resetsAt: number }
);

type Reply = {
  response: Response;
  /** Settles once nothing more is written, and rejects if a write failed. */
  written: Promise<void>;
};

type Hold = {
  /** The reply stops after its first word until this settles. */
  until: Promise<void> | undefined;
  /** The provider is closing: a held reply ends where it stands. */
  closing: Deferred<void>;
};

export const streamed = (
  events: readonly StreamEvent[],
  { until, closing }: Hold,
): Reply => {
  const encoder = new TextEncoder();
  const held =
    until === undefined ? events.length : events.findIndex(isDelta) + 1;
  const left = deferred();
  let written = Promise.resolve();
  const body = new ReadableStream<Uint8Array>({
    start: (controller) => {
      const write = (some: readonly StreamEvent[]) => {
        for (const event of some) {
          controller.enqueue(encoder.encode(frame(event)));
        }
      };
      write(events.slice(0, held));
      const finish = async () => {
        await Promise.race([until, left.promise, closing.promise]);
        // A stream its reader left takes neither another event nor an end.
        if (left.settled()) {
          return;
        }
        if (!closing.settled()) {
          write(events.slice(held));
        }
        controller.close();
      };
      written = finish();
    },
    cancel: () => {
      left.resolve();
    },
  });
  return {
    response: new Response(body, { headers: recordedResponse("text").headers }),
    written,
  };
};

const ErrorBodySchema = v.looseObject({ error: v.looseObject({}) });

/**
 * The recorded limit reply, said about a plan instead of an API key. No
 * recording holds a plan's limit: the error type, its reset and the
 * `x-codex-primary-*` headers are what Codex itself reads, and a Codex that
 * stops reading them fails the usage limit test.
 */
const usageLimit = (resetsAt: number) => {
  const recorded = recordedResponse("rate-limit");
  const { error } = v.parse(ErrorBodySchema, JSON.parse(recorded.body.text));
  return Response.json(
    { error: { ...error, type: "usage_limit_reached", resets_at: resetsAt } },
    {
      status: recorded.status,
      headers: {
        ...recorded.headers,
        "x-codex-primary-used-percent": "100",
        "x-codex-primary-window-minutes": "300",
        "x-codex-primary-reset-at": String(resetsAt),
      },
    },
  );
};

const respond = (
  reply: ProviderReply,
  position: number,
  closing: Deferred<void>,
): Reply => {
  const ids = {
    response: `resp_local_${String(position)}`,
    item: `item_local_${String(position)}`,
    call: `call_local_${String(position)}`,
  };
  switch (reply.type) {
    case "answer":
      return streamed(answerEvents(reply.text, ids), {
        until: reply.heldUntil,
        closing,
      });
    case "call":
      return streamed(
        callEvents({ tool: reply.tool, input: reply.input, ids }),
        { until: undefined, closing },
      );
    case "cut_off": {
      const events = answerEvents(reply.text, ids);
      return streamed(events.slice(0, events.findLastIndex(isDelta) + 1), {
        until: undefined,
        closing,
      });
    }
    case "overloaded":
      return streamed(overloadedEvents(ids), {
        until: reply.heldUntil,
        closing,
      });
    case "usage_limit":
      return {
        response: usageLimit(reply.resetsAt),
        written: Promise.resolve(),
      };
    default:
      reply satisfies never;
      return panic("Unknown provider reply");
  }
};

const ToolSchema = v.looseObject({
  type: v.string(),
  name: v.optional(v.string()),
  tools: v.optional(v.array(v.looseObject({ name: v.string() }))),
});

const ResponsesRequestSchema = v.looseObject({
  model: v.string(),
  stream: v.literal(true),
  input: v.array(v.looseObject({ type: v.string() })),
  tools: v.array(ToolSchema),
});
/** A model request as the CLI sent it. */
export type ProviderRequest = v.InferOutput<typeof ResponsesRequestSchema>;

const offeredTools = ({ tools }: ProviderRequest): ProviderTool[] =>
  tools.flatMap(({ name, tools: nested }): ProviderTool[] => {
    if (name === undefined) {
      return [];
    }
    return nested === undefined
      ? [{ namespace: null, name }]
      : nested.map((tool) => ({ namespace: name, name: tool.name }));
  });

const spelledTool = ({ namespace, name }: ProviderTool) =>
  namespace === null ? name : `${namespace}.${name}`;

const parsedRequest = (body: string): ProviderRequest | null => {
  const json = Result.try((): unknown => JSON.parse(body));
  const parsed = Result.isOk(json)
    ? v.safeParse(ResponsesRequestSchema, json.value)
    : null;
  return parsed?.success === true ? parsed.output : null;
};

export type LocalProvider = {
  /** What the CLI's provider configuration names as its `base_url`. */
  baseUrl: string;
  /** Every model request so far, in order. */
  requests: readonly ProviderRequest[];
};

/** Takes the reply for `request` out of `left`. */
const takeReply = (
  left: ProviderReply[],
  request: ProviderRequest,
): ProviderReply | undefined => {
  const input = JSON.stringify(request.input);
  const named = left.findIndex(
    ({ answering }) => answering !== undefined && input.includes(answering),
  );
  const index =
    named === -1
      ? left.findIndex(({ answering }) => answering === undefined)
      : named;
  return index === -1 ? undefined : left.splice(index, 1).at(0);
};

/**
 * Runs `body` beside a provider that plays `script`, one reply a request.
 * Throws when the CLI asked for something else, or for less than the script.
 */
export const withLocalProvider = async <T>(
  script: readonly ProviderReply[],
  body: (provider: LocalProvider) => Promise<T>,
): Promise<T> => {
  const requests: ProviderRequest[] = [];
  const left = [...script];
  const unexpected: string[] = [];
  const closing = deferred();
  const replies: Promise<void>[] = [];
  const refuse = (what: string) => {
    unexpected.push(what);
    return Response.json({ error: { message: what } }, { status: 400 });
  };
  const outcome = await withFakeServer(
    async (request) => {
      const name = `${request.method} ${new URL(request.url).pathname}`;
      if (name !== "POST /v1/responses") {
        return refuse(name);
      }
      const parsed = parsedRequest(await request.text());
      if (parsed === null) {
        return refuse(`${name} with a body that is no streaming model request`);
      }
      const position = requests.push(parsed);
      const reply = takeReply(left, parsed);
      if (reply === undefined) {
        return refuse(
          `${name} number ${String(position)}, after a script of ${String(script.length)}; it ends with ${JSON.stringify(parsed.input.at(-1))}`,
        );
      }
      const offered = offeredTools(parsed).map(spelledTool);
      if (reply.type === "call" && !offered.includes(spelledTool(reply.tool))) {
        return refuse(
          `${name} number ${String(position)}, which offers no ${spelledTool(reply.tool)}, only ${offered.join(", ")}`,
        );
      }
      const { response, written } = respond(reply, position, closing);
      replies.push(written);
      return response;
    },
    async ({ baseUrl }) => {
      const ended = await Result.tryPromise(
        async () => await body({ baseUrl: `${baseUrl}/v1`, requests }),
      );
      closing.resolve();
      await Promise.all(replies);
      return ended;
    },
  );
  // First: whatever failed in `body` may only follow from it.
  if (unexpected.length > 0) {
    panic(
      `The local provider did not expect ${unexpected.join("; ")}`,
      Result.isError(outcome) ? outcome.error.cause : undefined,
    );
  }
  if (Result.isError(outcome)) {
    throw outcome.error.cause;
  }
  if (left.length > 0) {
    panic(
      `The local provider was asked for ${String(script.length - left.length)} of its ${String(script.length)} replies`,
    );
  }
  return outcome.value;
};

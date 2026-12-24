import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import path from "node:path";
import * as v from "valibot";

import { fetchWithTimeout } from "@stll/fetch";
import { deferred, rejectionOf, settledWithin } from "@stll/test-kit";

import {
  answerEvents,
  callEvents,
  type ProviderReply,
  streamed,
  type StreamEvent,
  streamEvents,
  withLocalProvider,
} from "./local-provider";

const RECORDINGS = path.join(
  import.meta.dir,
  "../../../apps/api/src/tests/fixtures/provider-wire/openai",
);
/** What the provider publishes of its requests, which carry earlier calls. */
const PUBLISHED_SCHEMA = path.join(
  import.meta.dir,
  "../../../apps/api/src/tests/fixtures/provider-request-schemas/openai.responses.schema.json",
);

const recordedBody = async (scenario: string) =>
  v.parse(
    v.object({
      exchanges: v.tuple([
        v.object({
          response: v.object({ body: v.object({ text: v.string() }) }),
        }),
      ]),
    }),
    await Bun.file(path.join(RECORDINGS, `${scenario}.json`)).json(),
  ).exchanges[0].response.body.text;

/**
 * A stream as its reader puts it together: where the content was split, the
 * padding beside each piece and the count of the events do not matter.
 */
const assembled = (events: readonly StreamEvent[]) => {
  const whole: Record<string, unknown>[] = [];
  for (const {
    sequence_number: _,
    obfuscation: _padding,
    ...event
  } of events) {
    const last = whole.at(-1);
    if (last?.["type"] === event.type && "delta" in event) {
      last["delta"] = `${String(last["delta"])}${String(event["delta"])}`;
    } else {
      whole.push({ ...event });
    }
  }
  return whole;
};

const REQUEST = {
  model: "stella-local",
  stream: true,
  input: [{ type: "message", role: "user", content: "Find the leases." }],
  tools: [
    { type: "function", name: "exec_command" },
    {
      type: "namespace",
      name: "mcp__stella",
      tools: [{ type: "function", name: "list_matters" }],
    },
  ],
};

const ask = async (url: string, body: object | null = REQUEST) =>
  await fetchWithTimeout(url, {
    ...(body === null
      ? { method: "GET" }
      : { method: "POST", body: JSON.stringify(body) }),
    timeout: { type: "total", ms: 5000 },
  });

/** Plays `script` to as many requests as it has replies. */
const played = async (script: readonly ProviderReply[]) =>
  await withLocalProvider(script, async ({ baseUrl }) => {
    const replies: { status: number; body: string }[] = [];
    for (const _ of script) {
      const response = await ask(`${baseUrl}/responses`);
      replies.push({ status: response.status, body: await response.text() });
    }
    return replies;
  });

describe("the local provider's replies", () => {
  test("an answer with the recording's own words and ids is the recording", async () => {
    const recorded = streamEvents(await recordedBody("text"));
    expect(
      assembled(
        answerEvents("The cassette plays.", {
          response: "[id_1]",
          item: "[id_2]",
          call: "",
        }),
      ),
    ).toEqual(assembled(recorded));
  });

  test("a tool call with the recording's own tool, input and ids is the recording", async () => {
    const recorded = streamEvents(await recordedBody("tool-call"));
    const { item } = v.parse(
      v.object({ item: v.object({ id: v.string(), call_id: v.string() }) }),
      recorded.find(({ type }) => type === "response.output_item.done"),
    );
    expect(
      assembled(
        callEvents({
          tool: { namespace: null, name: "mcp__external__delete" },
          input: { name: "draft", note: null },
          ids: { response: "[id_1]", item: item.id, call: item.call_id },
        }),
      ),
    ).toEqual(assembled(recorded));
  });

  test("a namespaced call has no field the provider does not publish", async () => {
    const { $defs } = v.parse(
      v.object({
        $defs: v.object({
          FunctionToolCall: v.object({
            properties: v.record(v.string(), v.unknown()),
          }),
        }),
      }),
      await Bun.file(PUBLISHED_SCHEMA).json(),
    );
    const { item } = v.parse(
      v.object({ item: v.record(v.string(), v.unknown()) }),
      callEvents({
        tool: { namespace: "mcp__stella", name: "list_matters" },
        input: {},
        ids: { response: "resp", item: "item", call: "call" },
      }).find(({ type }) => type === "response.output_item.done"),
    );
    expect(item["namespace"]).toBe("mcp__stella");
    expect(Object.keys($defs.FunctionToolCall.properties)).toEqual(
      expect.arrayContaining(Object.keys(item)),
    );
  });

  test("a cut-off answer ends in the event the recorded broken stream ends in", async () => {
    const [reply] = await played([
      { type: "cut_off", text: "The first lease ends" },
    ]);
    const kinds = (body: string) =>
      assembled(streamEvents(body)).map(({ type }) => type);
    expect(kinds(reply?.body ?? "")).toEqual(
      kinds(await recordedBody("early-eof")),
    );
  });

  test("a usage limit keeps every field of the recorded limit", async () => {
    const recorded: unknown = JSON.parse(await recordedBody("rate-limit"));
    const [reply] = await played([{ type: "usage_limit", resetsAt: 1 }]);
    expect(reply?.status).toBe(429);
    const { error } = v.parse(v.object({ error: v.looseObject({}) }), recorded);
    expect(JSON.parse(reply?.body ?? "")).toEqual({
      error: { ...error, type: "usage_limit_reached", resets_at: 1 },
    });
  });
});

const ANSWER = { type: "answer", text: "Two leases." } as const;

describe("a held reply of the local provider", () => {
  const held = () => {
    const until = deferred();
    const closing = deferred();
    const events = answerEvents(ANSWER.text, {
      response: "resp",
      item: "item",
      call: "",
    });
    const { response, written } = streamed(events, {
      until: until.promise,
      closing,
    });
    return { until, closing, events, response, written };
  };

  test("goes on once it is released", async () => {
    const { until, events, response, written } = held();
    until.resolve();
    await written;
    expect(streamEvents(await response.text())).toEqual([...events]);
  });

  test("writes nothing more once its reader left", async () => {
    const { until, response, written } = held();
    await response.body?.cancel();
    until.resolve();
    // A write to the stream left behind would reject it.
    expect(await Promise.allSettled([written])).toEqual([
      { status: "fulfilled", value: undefined },
    ]);
  });

  test("ends where it stands when the provider closes", async () => {
    const { closing, response, written } = held();
    closing.resolve();
    await written;
    const kinds = streamEvents(await response.text()).map(({ type }) => type);
    expect(kinds.at(-1)).toBe("response.output_text.delta");
  });

  test.each(["reading", "gone"])(
    "does not keep the provider open while its reader is %s",
    async (state) => {
      const reader = await settledWithin(
        withLocalProvider(
          [{ ...ANSWER, heldUntil: deferred().promise }],
          async ({ baseUrl }) => {
            const { body } = await ask(`${baseUrl}/responses`);
            const opened = body?.getReader() ?? panic("The reply has no body");
            await opened.read();
            if (state === "gone") {
              await opened.cancel();
            }
            return opened;
          },
        ),
        { description: "the provider to close", timeoutMs: 3000 },
      );
      // Kept until here: a reader nobody holds leaves the reply by itself.
      await Promise.allSettled([reader.cancel()]);
    },
  );
});

describe("the local provider refuses, naming the request", () => {
  test.each([
    {
      name: "another endpoint",
      script: [ANSWER],
      path: "/models",
      body: null,
      message: "did not expect GET /v1/models",
    },
    {
      name: "a body that is no model request",
      script: [ANSWER],
      path: "/responses",
      body: { model: "stella-local" },
      message:
        "did not expect POST /v1/responses with a body that is no streaming model request",
    },
    {
      name: "a request after the script's last reply",
      script: [],
      path: "/responses",
      body: REQUEST,
      message:
        'did not expect POST /v1/responses number 1, after a script of 0; it ends with {"type":"message","role":"user","content":"Find the leases."}',
    },
    {
      name: "a request without the tool the script calls",
      script: [
        {
          type: "call",
          tool: { namespace: "mcp__stella", name: "save_matter" },
          input: {},
        },
      ] satisfies ProviderReply[],
      path: "/responses",
      body: REQUEST,
      message:
        "did not expect POST /v1/responses number 1, which offers no mcp__stella.save_matter, only exec_command, mcp__stella.list_matters",
    },
  ])("$name", async ({ script, path: endpoint, body, message }) => {
    const failure = await rejectionOf(
      withLocalProvider(script, async ({ baseUrl }) => {
        const response = await ask(`${baseUrl}${endpoint}`, body);
        // What the caller makes of the refusal must not hide the request.
        expect(response.status).toBe(200);
      }),
    );
    expect(failure).toHaveProperty("message", expect.stringContaining(message));
  });

  test("a script that was not played to its end", async () => {
    const failure = await rejectionOf(
      withLocalProvider([ANSWER, ANSWER], async ({ baseUrl }) => {
        await (await ask(`${baseUrl}/responses`)).text();
      }),
    );
    expect(failure).toHaveProperty(
      "message",
      expect.stringContaining("was asked for 1 of its 2 replies"),
    );
  });
});

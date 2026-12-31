import { EventType } from "@tanstack/ai";
import type { StreamChunk } from "@tanstack/ai";
import { resolveDebugOption } from "@tanstack/ai/adapter-internals";
import { panic } from "better-result";
import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";
import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import {
  probeProvider,
  PROVIDER_PROBE_UNAVAILABLE,
} from "@/api/lib/ai-provider-probe";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { toSafeId } from "@/api/lib/branded-types";
import type { OpenAICompatibleModel } from "@/api/lib/openai-compatible/config";
import { createOpenAICompatibleFetch } from "@/api/lib/openai-compatible/transport";
import { MANAGED_MODEL_TIER } from "@/api/lib/usage/managed-model-tier";
import { HAPPY_PATH_TIMEOUT_MS } from "@/api/tests/test-timeouts";

const testState = createTestState({ file: import.meta.path, config: env });
testState.setConfig("USE_MOCK_AI", false);

// An OpenAI-compatible server on loopback, answering the two requests stella
// sends: `GET /v1/models` and a streamed `POST /v1/chat/completions` whose
// reply depends on the model the request names.

type RecordedRequest = {
  method: string;
  path: string;
  authorization: string | null;
  headerNames: string[];
  body: unknown;
};

const recorded: RecordedRequest[] = [];

const SERVED_MODELS = [
  "plain-model",
  "local-reasoner",
  "filtered-model",
  "failing-model",
] as const;

const SERVER_KEY = "org-server-key-0123456789";

// A server whose list echoes the key back as a model id, lists ids too long
// to enter, and lists many more ids than a message should carry.
const NOISY_MODEL_IDS = [
  SERVER_KEY,
  "x".repeat(100_000),
  `model-${"y".repeat(250)}`,
  ...Array.from({ length: 200 }, (_, index) => `served-${String(index)}`),
];

// A gateway's list past the 64 KiB metadata cap but under the probe's 1 MB
// cap, and one past the probe's cap.
const modelsList = (count: number): string =>
  JSON.stringify({
    object: "list",
    data: [
      ...SERVED_MODELS,
      ...Array.from(
        { length: count },
        (_, index) => `gateway-vendor/gateway-model-${String(index)}`,
      ),
    ].map((id) => ({ id, object: "model", owned_by: "gateway" })),
  });
const LARGE_MODELS_LIST = modelsList(2000);
const OVERSIZED_MODELS_LIST = modelsList(20_000);

const sse = (chunks: readonly unknown[]): Response =>
  new Response(
    [
      ...chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`),
      "data: [DONE]\n\n",
    ].join(""),
    { headers: { "content-type": "text/event-stream" } },
  );

const delta = (model: string, content: string) => ({
  id: "chatcmpl-fixture",
  object: "chat.completion.chunk",
  created: 0,
  model,
  choices: [{ index: 0, delta: { content }, finish_reason: null }],
});

const finish = (model: string, reason = "stop") => ({
  id: "chatcmpl-fixture",
  object: "chat.completion.chunk",
  created: 0,
  model,
  choices: [{ index: 0, delta: {}, finish_reason: reason }],
  usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
});

// The reply starts inside reasoning the chat template opened, splits its
// closing tag across chunks, and writes its tool call into the text: one
// to an offered tool, one to a tool the request never offered.
const REASONER_CONTENT = [
  "Planning the ",
  "lookup.</th",
  "ink>Let me check.",
  '<tool_call>{"name": "delete_all", "arguments": {}}</tool_call>',
  '<tool_call>{"name": "lookup", "argu',
  'ments": {"query": "notice period"}}</tool_call>',
];

const chatReply = (model: string): Response => {
  switch (model) {
    case "plain-model":
      return sse([
        delta(model, "Hello "),
        delta(model, "world."),
        finish(model),
      ]);
    case "local-reasoner":
      return sse([
        ...REASONER_CONTENT.map((content) => delta(model, content)),
        finish(model),
      ]);
    case "failing-model":
      return Response.json(
        { error: { message: "The model is overloaded." } },
        { status: 503 },
      );
    case "filtered-model":
      return sse([
        delta(model, "The first part "),
        finish(model, "content_filter"),
      ]);
    default:
      return Response.json(
        { error: { message: "unknown model" } },
        { status: 404 },
      );
  }
};

const modelOf = (body: unknown): string =>
  typeof body === "object" &&
  body !== null &&
  "model" in body &&
  typeof body.model === "string"
    ? body.model
    : "";

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: async (request) => {
    const url = new URL(request.url);
    const body: unknown =
      request.method === "POST" ? await request.json() : undefined;
    recorded.push({
      method: request.method,
      path: url.pathname,
      authorization: request.headers.get("authorization"),
      headerNames: [...request.headers.keys()],
      body,
    });
    switch (url.pathname) {
      case "/v1/models":
        return Response.json({
          object: "list",
          data: SERVED_MODELS.map((id) => ({ id, object: "model" })),
        });
      case "/v1/chat/completions":
        return chatReply(modelOf(body));
      case "/moved/v1/models":
        return new Response(null, {
          status: 302,
          headers: { location: new URL("/v1/models", url).href },
        });
      case "/noisy/v1/models":
        return Response.json({
          object: "list",
          data: NOISY_MODEL_IDS.map((id) => ({ id, object: "model" })),
        });
      case "/large/v1/models":
        return new Response(LARGE_MODELS_LIST, {
          headers: { "content-type": "application/json" },
        });
      case "/oversized/v1/models":
        return new Response(OVERSIZED_MODELS_LIST, {
          headers: { "content-type": "application/json" },
        });
      case "/slow/v1/models":
        // Never answers: the caller's timeout must end the request.
        return await new Promise<Response>(() => {
          // Left pending.
        });
      default:
        return new Response("not found", { status: 404 });
    }
  },
});

afterAll(async () => {
  await server.stop(true);
});

const ORIGIN = `http://127.0.0.1:${String(server.port)}`;
const LISTED = {
  type: "operator-private-origins",
  origins: [ORIGIN],
} as const;
const PUBLIC = { type: "public" } as const;

const { clearByokAdapterCache, getTanStackTextModelForTask } =
  await import("@/api/lib/tanstack-ai-models");

beforeEach(() => {
  recorded.length = 0;
  clearByokAdapterCache();
});

const MODELS = [
  {
    id: "plain-model",
    toolCalling: "unsupported",
    replyStart: "answer",
    contextWindowTokens: 8192,
  },
  {
    id: "local-reasoner",
    toolCalling: "supported",
    replyStart: "reasoning",
    contextWindowTokens: 32_768,
  },
  {
    id: "failing-model",
    toolCalling: "unsupported",
    replyStart: "answer",
    contextWindowTokens: 8192,
  },
  {
    id: "filtered-model",
    toolCalling: "unsupported",
    replyStart: "answer",
    contextWindowTokens: 8192,
  },
] as const satisfies readonly OpenAICompatibleModel[];

const orgConfig = ({
  apiKey,
  chatModel,
}: {
  apiKey?: string;
  chatModel: (typeof SERVED_MODELS)[number];
}): OrgAIConfig => ({
  providers: [
    {
      provider: "openai_compatible",
      ...(apiKey === undefined ? {} : { apiKey }),
      baseURL: `${ORIGIN}/v1`,
      models: [...MODELS],
    },
  ],
  overrideModels: {
    chat: { provider: "openai_compatible", modelId: chatModel },
  },
  decision: null,
});

const MODEL_OPTIONS = {
  organizationId: toSafeId<"organization">("org_test_openai_compatible"),
  dataClass: "customer",
  managedAIResidency: "eu",
  modelTier: MANAGED_MODEL_TIER.standard,
} as const;

const LOOKUP_TOOL = {
  name: "lookup",
  description: "Look a term up.",
  inputSchema: {
    type: "object",
    properties: { query: { type: "string" } },
    required: ["query"],
    additionalProperties: false,
  },
} as const;

const runChat = async (
  config: OrgAIConfig,
  tools: readonly (typeof LOOKUP_TOOL)[] = [],
): Promise<StreamChunk[]> => {
  const model = getTanStackTextModelForTask("chat", config, MODEL_OPTIONS);
  const chunks: StreamChunk[] = [];
  for await (const chunk of model.adapter.chatStream({
    threadId: "openai-compatible-thread",
    logger: resolveDebugOption(false),
    messages: [{ role: "user", content: "Fixture" }],
    model: model.modelId,
    tools: [...tools],
  })) {
    chunks.push(chunk);
  }
  return chunks;
};

const textOf = (chunks: readonly StreamChunk[]): string =>
  chunks
    .flatMap((chunk) =>
      chunk.type === EventType.TEXT_MESSAGE_CONTENT ? [chunk.delta] : [],
    )
    .join("");

const reasoningOf = (chunks: readonly StreamChunk[]): string =>
  chunks
    .flatMap((chunk) =>
      chunk.type === EventType.REASONING_MESSAGE_CONTENT ? [chunk.delta] : [],
    )
    .join("");

describe("an organization's OpenAI-compatible server", () => {
  test("a listed origin streams the model's answer, sending no key it does not have", async () => {
    testState.setConfig("OPENAI_COMPATIBLE_PRIVATE_ORIGINS", [ORIGIN]);
    const chunks = await runChat(orgConfig({ chatModel: "plain-model" }));

    expect(textOf(chunks)).toBe("Hello world.");
    expect(chunks.at(-1)).toMatchObject({ type: EventType.RUN_FINISHED });
    expect(recorded).toHaveLength(1);
    expect(recorded.at(0)).toMatchObject({
      method: "POST",
      path: "/v1/chat/completions",
      authorization: null,
      body: { model: "plain-model", stream: true },
    });
  });

  test("the process environment's OpenAI settings change nothing", async () => {
    testState.setConfig("OPENAI_COMPATIBLE_PRIVATE_ORIGINS", [ORIGIN]);
    testState.setEnv("OPENAI_API_KEY", "deployment-openai-key");
    testState.setEnv("OPENAI_BASE_URL", "http://127.0.0.1:9/v1");
    testState.setEnv("OPENAI_ORG_ID", "org-deployment");
    testState.setEnv("OPENAI_PROJECT_ID", "proj-deployment");
    testState.setEnv("OPENAI_CUSTOM_HEADERS", "x-deployment-secret: value");
    testState.setEnv("OPENAI_LOG", "debug");
    const logged = spyOn(console, "info");
    try {
      for (const apiKey of [undefined, "org-server-key"]) {
        recorded.length = 0;
        clearByokAdapterCache();
        const chunks = await runChat(
          orgConfig({
            ...(apiKey === undefined ? {} : { apiKey }),
            chatModel: "plain-model",
          }),
        );
        expect(textOf(chunks)).toBe("Hello world.");
        const request = recorded.at(0) ?? panic("Expected a model request");
        expect(request.path).toBe("/v1/chat/completions");
        expect(request.authorization).toBe(
          apiKey === undefined ? null : `Bearer ${apiKey}`,
        );
        for (const name of [
          "openai-organization",
          "openai-project",
          "x-deployment-secret",
        ]) {
          expect(request.headerNames).not.toContain(name);
        }
      }
      expect(logged).not.toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  });

  test("the organization's key goes to its server as a bearer token", async () => {
    testState.setConfig("OPENAI_COMPATIBLE_PRIVATE_ORIGINS", [ORIGIN]);
    await runChat(
      orgConfig({ apiKey: "org-server-key", chatModel: "plain-model" }),
    );

    expect(recorded.at(0)?.authorization).toBe("Bearer org-server-key");
  });

  test("reasoning and a text tool call to an offered tool are recovered; any other call stays text", async () => {
    testState.setConfig("OPENAI_COMPATIBLE_PRIVATE_ORIGINS", [ORIGIN]);
    const chunks = await runChat(orgConfig({ chatModel: "local-reasoner" }), [
      LOOKUP_TOOL,
    ]);

    expect(reasoningOf(chunks)).toBe("Planning the lookup.");
    expect(textOf(chunks)).toBe(
      'Let me check.<tool_call>{"name": "delete_all", "arguments": {}}</tool_call>',
    );
    const calls = chunks.flatMap((chunk) =>
      chunk.type === EventType.TOOL_CALL_END ? [chunk] : [],
    );
    expect(calls).toHaveLength(1);
    expect(calls.at(0)).toMatchObject({
      toolCallName: "lookup",
      input: { query: "notice period" },
    });
    expect(chunks.at(-1)).toMatchObject({
      type: EventType.RUN_FINISHED,
      finishReason: "tool_calls",
    });
  });

  test("a failed request is sent once: retries belong to the generation layer", async () => {
    testState.setConfig("OPENAI_COMPATIBLE_PRIVATE_ORIGINS", [ORIGIN]);
    const chunks = await runChat(orgConfig({ chatModel: "failing-model" }));

    expect(chunks.at(-1)).toMatchObject({ type: EventType.RUN_ERROR });
    expect(
      recorded.filter(({ path }) => path === "/v1/chat/completions"),
    ).toHaveLength(1);
  });

  test("a server's content filter ends the run as filtered", async () => {
    testState.setConfig("OPENAI_COMPATIBLE_PRIVATE_ORIGINS", [ORIGIN]);
    const chunks = await runChat(orgConfig({ chatModel: "filtered-model" }));

    expect(textOf(chunks)).toBe("The first part ");
    expect(chunks.at(-1)).toMatchObject({
      type: EventType.RUN_FINISHED,
      finishReason: "content_filter",
      metadata: { stopReason: "content_filter" },
    });
  });

  test("an origin the operator did not list is refused before any request", async () => {
    testState.setConfig("OPENAI_COMPATIBLE_PRIVATE_ORIGINS", []);
    expect(() =>
      getTanStackTextModelForTask(
        "chat",
        orgConfig({ chatModel: "plain-model" }),
        MODEL_OPTIONS,
      ),
    ).toThrow("not allowed on this deployment");
    expect(recorded).toHaveLength(0);
  });
});

describe("the OpenAI-compatible transport", () => {
  test("refuses a loopback server under the public policy, by scheme and by address", async () => {
    const fetch = createOpenAICompatibleFetch({
      apiKey: undefined,
      network: PUBLIC,
    });
    for (const { url, refusal } of [
      { url: `${ORIGIN}/v1/models`, refusal: "URL must use HTTPS" },
      {
        url: `https://localhost:${String(server.port)}/v1/models`,
        refusal: "URL host is not allowed",
      },
    ]) {
      expect(await rejectionOf(fetch(url))).toMatchObject({ message: refusal });
    }
    expect(recorded).toHaveLength(0);
  });

  test("follows no redirect, even to a listed origin", async () => {
    const fetch = createOpenAICompatibleFetch({
      apiKey: undefined,
      network: LISTED,
    });
    expect(await rejectionOf(fetch(`${ORIGIN}/moved/v1/models`))).toMatchObject(
      { message: "Redirects are not allowed" },
    );
    expect(recorded.map(({ path }) => path)).toEqual(["/moved/v1/models"]);
  });
});

describe("validating an OpenAI-compatible server on save", () => {
  const probe = async ({
    apiKey,
    endpoint,
    models,
    network = LISTED,
    timeoutMs = HAPPY_PATH_TIMEOUT_MS,
  }: {
    apiKey?: string;
    endpoint: string;
    models: readonly string[];
    network?: typeof LISTED | typeof PUBLIC;
    timeoutMs?: number;
  }) =>
    await probeProvider({
      provider: "openai_compatible",
      apiKey,
      endpoint,
      openAICompatibleModels: models.map((id) => ({ id })),
      network,
      permit: grantThirdPartyOutboundPermit(),
      timeoutMs, // timeout: HAPPY_PATH_TIMEOUT_MS unless a test sets the deadline under test
    });

  test("passes when the server lists every model, with one GET of /models", async () => {
    expect(
      await probe({
        endpoint: `${ORIGIN}/v1/`,
        models: ["plain-model", "local-reasoner"],
      }),
    ).toEqual({ valid: true });
    expect(recorded).toMatchObject([
      {
        method: "GET",
        path: "/v1/models",
        authorization: null,
        body: undefined,
      },
    ]);
  });

  test("reads a gateway's models list past 64 KiB, within the probe's cap", async () => {
    expect(Buffer.byteLength(LARGE_MODELS_LIST)).toBeGreaterThan(65_536);
    expect(Buffer.byteLength(LARGE_MODELS_LIST)).toBeLessThan(1_000_000);
    expect(
      await probe({
        endpoint: `${ORIGIN}/large/v1`,
        models: ["plain-model", "local-reasoner"],
      }),
    ).toEqual({ valid: true });
  });

  test("refuses a models list past the probe's cap as a failed check, not an outage", async () => {
    expect(Buffer.byteLength(OVERSIZED_MODELS_LIST)).toBeGreaterThan(1_000_000);
    const result = await probe({
      endpoint: `${ORIGIN}/oversized/v1`,
      models: ["plain-model"],
    });
    expect(result).toMatchObject({ valid: false });
    expect(result).not.toMatchObject({
      code: PROVIDER_PROBE_UNAVAILABLE.code,
    });
  });

  test("names a model the server does not serve, and what it does serve", async () => {
    const result = await probe({
      endpoint: `${ORIGIN}/v1`,
      models: ["missing-model"],
    });
    expect(result).toMatchObject({ valid: false });
    expect(JSON.stringify(result)).toContain("missing-model");
    expect(JSON.stringify(result)).toContain("plain-model");
  });

  test("quotes what the server lists without the key, and within a bound", async () => {
    const result = await probe({
      apiKey: SERVER_KEY,
      endpoint: `${ORIGIN}/noisy/v1`,
      models: ["missing-model"],
    });
    const error = result.valid
      ? panic("Expected the missing model to fail the check")
      : result.error;
    expect(error).toContain("missing-model");
    expect(error).toContain("served-0");
    expect(error).not.toContain(SERVER_KEY);
    expect(error).not.toContain("x".repeat(300));
    expect(Buffer.byteLength(error)).toBeLessThan(2048);
    expect(recorded.at(0)?.authorization).toBe(`Bearer ${SERVER_KEY}`);
  });

  test("refuses a private server the operator did not list, without contacting it", async () => {
    expect(
      await probe({
        endpoint: `${ORIGIN}/v1`,
        models: ["plain-model"],
        network: PUBLIC,
      }),
    ).toMatchObject({ valid: false });
    expect(recorded).toHaveLength(0);
  });

  test("ends at its timeout when the server never answers", async () => {
    const pending = probe({
      endpoint: `${ORIGIN}/slow/v1`,
      models: ["plain-model"],
      timeoutMs: 200, // timeout under test
    });
    expect(await pending).toMatchObject({
      valid: false,
      code: PROVIDER_PROBE_UNAVAILABLE.code,
    });
  });
});

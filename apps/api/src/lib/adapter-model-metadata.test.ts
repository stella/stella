import { createModel, extendAdapter, REASONING_LEVELS } from "@tanstack/ai";
import type { AnyTextAdapter, ReasoningLevel } from "@tanstack/ai";
import {
  ANTHROPIC_COMBINED_TOOLS_AND_SCHEMA_MODELS,
  ANTHROPIC_MODELS,
  createAnthropicChat,
} from "@tanstack/ai-anthropic";
import { createGeminiChat, GEMINI_MODELS } from "@tanstack/ai-gemini";
import { createOpenaiChat, OPENAI_CHAT_MODELS } from "@tanstack/ai-openai";
import {
  createOpenRouterText,
  OPENROUTER_COMBINED_TOOLS_AND_SCHEMA_MODELS,
} from "@tanstack/ai-openrouter";
import {
  OPENROUTER_CHAT_MODELS,
  OPENROUTER_JSON_OBJECT_ONLY_MODELS,
  OPENROUTER_MODEL_REASONING,
} from "@tanstack/ai-openrouter/model-meta";
import { resolveDebugOption } from "@tanstack/ai/adapter-internals";
import { describe, expect, spyOn, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  ADAPTER_REASONING_PROVIDERS,
  BYOK_MODEL_OPTIONS,
  getCombinedToolsAndSchema,
  getModelReasoningEfforts,
  getOpenAIMidConversationChannels,
  getOpenRouterJsonObjectOnly,
  shouldEmitTemperature,
} from "@stll/ai-catalog";
import type {
  AdapterReasoningProvider,
  ReasoningEffort,
} from "@stll/ai-catalog";
import { createTestState } from "@stll/test-state";

import { createStellaOpenRouterText } from "@/api/lib/stella-openrouter-text-adapter";
import {
  createStellaAnthropicChat,
  createStellaGeminiChat,
  createStellaOpenAIChat,
  tanStackModelOptionsForTask,
} from "@/api/lib/tanstack-ai-models";
import { isRecord } from "@/api/lib/type-guards";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";

/**
 * The adapters read a few per-model facts from their own tables. stella
 * supplies them from `packages/ai-catalog` (adapter-model-metadata.ts)
 * through the adapters' hooks, so an offered model upstream does not list yet
 * needs no row patched into the adapter:
 *
 * - OpenAI: `midConversationChannels`. Reasoning effort, the encrypted
 *   reasoning include and sampling go out explicitly in `modelOptions`.
 * - OpenRouter and Anthropic: `supportsCombinedToolsAndSchema`. Reasoning
 *   goes out explicitly in `modelOptions`; image input defaults to allowed.
 * - OpenAI, OpenRouter and Gemini: the levels `chat({ reasoning })` resolves
 *   (`getAdapterReasoning`), from each model's reviewed efforts.
 */

const KEY = "adapter-metadata-test-key";

const testFetchState = createTestFetch();
const testState = createTestState({ file: import.meta.path, config: {} });

const listed = (list: readonly string[], modelId: string) =>
  list.includes(modelId);

/**
 * Offered models the adapter lists without `mid_conversation_channels`. For
 * them the catalog follows pi's model table (`@earendil-works/pi-ai` 1.12.0:
 * `compat.supportsAdditionalTools` and `compat.supportsMidConvoSystemMessages`).
 * Remove an entry when the adapter gains the flag.
 */
const LISTED_WITHOUT_CHANNELS = [
  "gpt-6.2-astra",
  "gpt-6.3-astra",
] as const satisfies readonly (typeof BYOK_MODEL_OPTIONS.openai)[number][];

describe("OpenAI mid-conversation channels", () => {
  /** The adapter's own table entry, the gate forced open as stella's is;
   *  built the way the adapter admits an id it does not list. */
  const upstream = (modelId: string) =>
    extendAdapter(createOpenaiChat, [createModel(modelId, ["text"] as const)])(
      modelId,
      KEY,
      { midConversationChannels: true },
    ).midConversationChannels ?? null;

  const sent = (modelId: Parameters<typeof createStellaOpenAIChat>[0]) =>
    createStellaOpenAIChat(modelId, KEY).midConversationChannels ?? null;

  test("every offered model sends the channels the catalog declares", () => {
    expect(
      BYOK_MODEL_OPTIONS.openai.map((modelId) => ({
        modelId,
        channels: sent(modelId),
      })),
    ).toEqual(
      BYOK_MODEL_OPTIONS.openai.map((modelId) => ({
        modelId,
        channels: getOpenAIMidConversationChannels(modelId) ?? null,
      })),
    );
  });

  test("the catalog agrees with the adapter on every model the adapter lists", () => {
    const disagreements = BYOK_MODEL_OPTIONS.openai
      .filter((modelId) => listed(OPENAI_CHAT_MODELS, modelId))
      .filter(
        (modelId) =>
          !Bun.deepEquals(
            getOpenAIMidConversationChannels(modelId),
            upstream(modelId),
          ),
      );
    expect(disagreements.toSorted()).toEqual([...LISTED_WITHOUT_CHANNELS]);
  });

  test("the adapter lists no channels for the models recorded without them", () => {
    expect(
      LISTED_WITHOUT_CHANNELS.map((modelId) => ({
        modelId,
        listed: listed(OPENAI_CHAT_MODELS, modelId),
        upstream: upstream(modelId),
      })),
    ).toEqual(
      LISTED_WITHOUT_CHANNELS.map((modelId) => ({
        modelId,
        listed: true,
        upstream: null,
      })),
    );
  });

  test("a model the catalog does not offer keeps the adapter's table", () => {
    const notOffered = OPENAI_CHAT_MODELS.filter(
      (modelId) => getOpenAIMidConversationChannels(modelId) === undefined,
    );
    expect(notOffered.length).toBeGreaterThan(0);
    expect(
      notOffered.filter(
        (modelId) => !Bun.deepEquals(sent(modelId), upstream(modelId)),
      ),
    ).toEqual([]);
  });

  // OpenAI refuses sampling on a request that reasons. The adapter strips it
  // only for a model its tables or its name rules know; a model that always
  // reasons (no "none" effort) is kept clear of it by the catalog alone.
  test("no offered model that always reasons is sent a temperature", () => {
    const alwaysReasons = BYOK_MODEL_OPTIONS.openai.filter((modelId) => {
      const efforts = getModelReasoningEfforts(modelId) ?? [];
      return efforts.length > 0 && !efforts.includes("none");
    });
    expect(alwaysReasons.length).toBeGreaterThan(0);
    expect(
      alwaysReasons.filter((modelId) => shouldEmitTemperature(modelId)),
    ).toEqual([]);
  });
});

describe("Anthropic tools and schema in one request", () => {
  const sent = (modelId: Parameters<typeof createStellaAnthropicChat>[0]) =>
    createStellaAnthropicChat(modelId, KEY).supportsCombinedToolsAndSchema();

  test("every offered model follows the catalog, which agrees with every model the adapter lists", () => {
    const rows = BYOK_MODEL_OPTIONS.anthropic.map((modelId) => ({
      modelId,
      sent: sent(modelId),
      declared: getCombinedToolsAndSchema({ provider: "anthropic", modelId }),
      upstream: listed(ANTHROPIC_MODELS, modelId)
        ? ANTHROPIC_COMBINED_TOOLS_AND_SCHEMA_MODELS.has(modelId)
        : "unlisted",
    }));
    expect(rows.filter((row) => row.sent !== row.declared)).toEqual([]);
    expect(
      rows.filter(
        (row) => row.upstream !== "unlisted" && row.upstream !== row.declared,
      ),
    ).toEqual([]);
  });

  test("a model the catalog does not offer keeps the adapter's table", () => {
    const notOffered = ANTHROPIC_MODELS.filter(
      (modelId) =>
        getCombinedToolsAndSchema({ provider: "anthropic", modelId }) ===
        undefined,
    );
    expect(notOffered.length).toBeGreaterThan(0);
    expect(
      notOffered.filter(
        (modelId) =>
          sent(modelId) !==
          createAnthropicChat(modelId, KEY).supportsCombinedToolsAndSchema(),
      ),
    ).toEqual([]);
  });
});

describe("OpenRouter tools and schema in one request", () => {
  const [jsonOnly] = OPENROUTER_JSON_OBJECT_ONLY_MODELS;
  const listedFallback = OPENROUTER_CHAT_MODELS.find(
    (modelId) =>
      getCombinedToolsAndSchema({ provider: "openrouter", modelId }) ===
      undefined,
  );
  if (jsonOnly === undefined || listedFallback === undefined) {
    throw new Error("The adapter's model tables are empty");
  }
  /** Every input the adapter's rule reads besides the model. */
  const OPTION_SHAPES: readonly unknown[] = [
    undefined,
    {},
    { responseFormat: { type: "json_object" } },
    { text: { format: { type: "json_object" } } },
    { variant: "nitro" },
    { variant: "free" },
    { models: [listedFallback] },
    { models: [`${listedFallback}:nitro`] },
    { models: [`${listedFallback}:free`] },
    { models: [jsonOnly] },
  ];

  /** The adapter's answer for each shape; `Reflect` because the shapes
   *  reach past the declared option type, as the engine's calls may. */
  const answers = (adapter: { supportsCombinedToolsAndSchema: unknown }) =>
    OPTION_SHAPES.map((shape): unknown =>
      typeof adapter.supportsCombinedToolsAndSchema === "function"
        ? Reflect.apply(adapter.supportsCombinedToolsAndSchema, adapter, [
            shape,
          ])
        : "no rule",
    );

  test("every offered model follows the catalog", () => {
    const disagreements = BYOK_MODEL_OPTIONS.openrouter.filter(
      (modelId) =>
        createStellaOpenRouterText(modelId, KEY).supportsCombinedToolsAndSchema(
          {},
        ) !== getCombinedToolsAndSchema({ provider: "openrouter", modelId }),
    );
    expect(disagreements).toEqual([]);
  });

  test("JSON mode follows the adapter's table for every offered model and its variants", () => {
    const offered: readonly string[] = BYOK_MODEL_OPTIONS.openrouter;
    expect(
      offered.filter(
        (modelId) =>
          getOpenRouterJsonObjectOnly(modelId) !==
          OPENROUTER_JSON_OBJECT_ONLY_MODELS.has(modelId),
      ),
    ).toEqual([]);
    // The adapter judges an offered model's `:variant` by the catalog's entry
    // for the model, so no variant may take JSON mode on its own.
    expect(
      [...OPENROUTER_JSON_OBJECT_ONLY_MODELS].filter((modelId) => {
        const variantIndex = modelId.indexOf(":");
        return (
          variantIndex !== -1 &&
          offered.includes(modelId.slice(0, variantIndex))
        );
      }),
    ).toEqual([]);
  });

  test("a model only the catalog offers combines with a fallback the adapter's table names", () => {
    const [offered] = BYOK_MODEL_OPTIONS.openrouter;
    const listedJsonOnly = OPENROUTER_CHAT_MODELS.find((modelId) =>
      OPENROUTER_JSON_OBJECT_ONLY_MODELS.has(modelId),
    );
    const combinedFallback = OPENROUTER_CHAT_MODELS.find(
      (modelId) =>
        getCombinedToolsAndSchema({ provider: "openrouter", modelId }) ===
          undefined &&
        createOpenRouterText(modelId, KEY).supportsCombinedToolsAndSchema({}),
    );
    if (combinedFallback === undefined || listedJsonOnly === undefined) {
      throw new Error("The adapter's table names no fallback");
    }
    // The adapter may list every offered model. Without its row, the model is
    // the catalog's alone, as a new one is until the adapter's next release.
    const table = new Set(OPENROUTER_COMBINED_TOOLS_AND_SCHEMA_MODELS);
    table.delete(offered);
    const lookup = spyOn(
      OPENROUTER_COMBINED_TOOLS_AND_SCHEMA_MODELS,
      "has",
    ).mockImplementation((modelId) => table.has(modelId));
    try {
      const adapter = createStellaOpenRouterText(offered, KEY);
      expect(
        createOpenRouterText(offered, KEY).supportsCombinedToolsAndSchema({}),
      ).toBe(false);
      expect(
        adapter.supportsCombinedToolsAndSchema({ models: [combinedFallback] }),
      ).toBe(true);
      expect(
        adapter.supportsCombinedToolsAndSchema({ models: [listedJsonOnly] }),
      ).toBe(false);
    } finally {
      lookup.mockRestore();
    }
  });

  test("every model the adapter lists gets the adapter's answer for every option shape", () => {
    const disagreements = OPENROUTER_CHAT_MODELS.filter(
      (modelId) =>
        !Bun.deepEquals(
          answers(createStellaOpenRouterText(modelId, KEY)),
          answers(createOpenRouterText(modelId, KEY)),
        ),
    );
    expect(disagreements).toEqual([]);
  });
});

describe("chat({ reasoning }) levels", () => {
  const bodies: unknown[] = [];
  const urls: string[] = [];
  testFetchState.set(
    Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const request =
          input instanceof Request
            ? input
            : new Request(input.toString(), init);
        urls.push(request.url);
        bodies.push(await request.clone().json());
        return Response.json(
          {
            error: { message: "stop", type: "invalid_request_error" },
            message: "stop",
          },
          { status: 400 },
        );
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );

  test("the OpenAI adapter speaks to OpenAI whatever OPENAI_BASE_URL says", async () => {
    testState.setEnv("OPENAI_BASE_URL", "https://gateway.example.test/v1");
    urls.length = 0;
    const adapter = createStellaOpenAIChat(BYOK_MODEL_OPTIONS.openai[0], KEY);
    await sent("openai", adapter, "medium");
    expect(urls.map((url) => new URL(url).origin)).toEqual([
      "https://api.openai.com",
    ]);
  });

  /** The reasoning one turn at `level` puts on the wire (with OpenAI's
   *  encrypted reasoning include). */
  const sent = async (
    provider: AdapterReasoningProvider,
    adapter: AnyTextAdapter,
    level: ReasoningLevel,
  ): Promise<unknown> => {
    bodies.length = 0;
    for await (const _chunk of adapter.chatStream({
      threadId: "adapter-metadata-thread",
      logger: resolveDebugOption(false),
      model: adapter.model,
      messages: [{ role: "user", content: "Answer" }],
      reasoning: { level, summary: false },
    })) {
      // The fixture refuses the request once the adapter has sent it.
    }
    expect(bodies).toHaveLength(1);
    const [body] = bodies;
    if (!isRecord(body)) {
      throw new TypeError("Expected a provider request");
    }
    if (provider === "openai") {
      return { reasoning: body["reasoning"], include: body["include"] };
    }
    if (provider === "openrouter") {
      return body["reasoning"];
    }
    const config = body["generationConfig"];
    return isRecord(config) ? config["thinkingConfig"] : undefined;
  };

  const levelOf = (effort: ReasoningEffort): ReasoningLevel =>
    effort === "none" ? "off" : effort;

  /**
   * What the catalog's efforts give `level`, clamped the adapters' way (the
   * level itself, else the nearest supported above, else below), sent as
   * stella's own requests send that effort through `modelOptions`.
   */
  const fromCatalog = (
    provider: AdapterReasoningProvider,
    modelId: string,
    level: ReasoningLevel,
  ): unknown => {
    const efforts = getModelReasoningEfforts(modelId) ?? [];
    const supported = REASONING_LEVELS.filter((candidate) =>
      efforts.some((effort) => levelOf(effort) === candidate),
    );
    const index = REASONING_LEVELS.indexOf(level);
    const clamped = supported.includes(level)
      ? level
      : (REASONING_LEVELS.slice(index + 1).find((candidate) =>
          supported.includes(candidate),
        ) ??
        REASONING_LEVELS.slice(0, index).findLast((candidate) =>
          supported.includes(candidate),
        ));
    const effort = efforts.find((candidate) => levelOf(candidate) === clamped);
    if (effort === undefined) {
      return undefined;
    }
    const input = {
      modelId,
      task: "chat",
      organizationId: null,
      reasoningEffort: effort,
    } as const;
    if (provider === "google") {
      return tanStackModelOptionsForTask({ ...input, provider }).thinkingConfig;
    }
    if (provider === "openrouter") {
      return tanStackModelOptionsForTask({ ...input, provider }).reasoning;
    }
    const options = tanStackModelOptionsForTask({ ...input, provider });
    return { reasoning: options.reasoning, include: options.include };
  };

  type Route = {
    modelId: string;
    stella: () => AnyTextAdapter;
    /** The adapter's own answer, for a model its table lists. */
    upstream: (() => AnyTextAdapter) | undefined;
  };

  const ROUTES: Record<AdapterReasoningProvider, readonly Route[]> = {
    openai: BYOK_MODEL_OPTIONS.openai.map((modelId) => ({
      modelId,
      stella: () => createStellaOpenAIChat(modelId, KEY),
      upstream: listed(OPENAI_CHAT_MODELS, modelId)
        ? () =>
            extendAdapter(createOpenaiChat, [
              createModel(modelId, ["text"] as const),
            ])(modelId, KEY)
        : undefined,
    })),
    openrouter: BYOK_MODEL_OPTIONS.openrouter.map((modelId) => ({
      modelId,
      stella: () => createStellaOpenRouterText(modelId, KEY),
      upstream: Object.hasOwn(OPENROUTER_MODEL_REASONING, modelId)
        ? () =>
            extendAdapter(createOpenRouterText, [
              createModel(modelId, ["text"] as const),
            ])(modelId, KEY)
        : undefined,
    })),
    google: BYOK_MODEL_OPTIONS.google.map((modelId) => ({
      modelId,
      stella: () => createStellaGeminiChat(modelId, KEY),
      upstream: listed(GEMINI_MODELS, modelId)
        ? () =>
            extendAdapter(createGeminiChat, [
              createModel(modelId, ["text"] as const),
            ])(modelId, KEY)
        : undefined,
    })),
  };

  // An offered model's levels come from the catalog. Where the adapter
  // lists the model too, its own table must agree; a model it does not
  // list sends what the catalog's efforts send through `modelOptions`.
  for (const provider of ADAPTER_REASONING_PROVIDERS) {
    test(`${provider}: every offered model sends the reasoning its levels ask for`, async () => {
      const mismatches: unknown[] = [];
      for (const { modelId, stella, upstream } of ROUTES[provider]) {
        for (const level of REASONING_LEVELS) {
          const actual = await sent(provider, stella(), level);
          const expected =
            upstream === undefined
              ? fromCatalog(provider, modelId, level)
              : await sent(provider, upstream(), level);
          if (!Bun.deepEquals(actual, expected)) {
            mismatches.push({ modelId, level, actual, expected });
          }
        }
      }
      expect(mismatches).toEqual([]);
    });
  }
});

// Model data lives in the catalog above. A model row patched into an
// adapter's model table churns with every release and hides from the
// catalog's totality checks.
describe("TanStack patches", () => {
  const PATCHES = path.resolve(import.meta.dir, "../../../../patches");
  const MODEL_TABLE = /(?:^|\/)model-meta\.(?:[cm]?js|d\.[cm]?ts|[cm]?ts)$/u;

  test("no patch edits an adapter's model table", () => {
    const patches = readdirSync(PATCHES).filter((name) =>
      name.startsWith("@tanstack%2F"),
    );
    expect(patches.length).toBeGreaterThan(0);
    const edits = patches.flatMap((name) =>
      [
        ...readFileSync(path.join(PATCHES, name), "utf-8").matchAll(
          /^diff --git a\/(\S+) b\//gmu,
        ),
      ]
        .map(([, file]) => file ?? "")
        .filter((file) => MODEL_TABLE.test(file))
        .map((file) => `${name}: ${file}`),
    );
    expect(edits).toEqual([]);
  });
});

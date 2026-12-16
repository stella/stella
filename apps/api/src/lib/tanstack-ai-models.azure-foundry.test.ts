import { EventType } from "@tanstack/ai";
import { resolveDebugOption } from "@tanstack/ai/adapter-internals";
import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  getContextWindowTokens,
  MODEL_TASKS,
} from "@stll/ai-catalog";
import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { toSafeId } from "@/api/lib/branded-types";
import { providerFailureKind } from "@/api/lib/errors/provider-call-failure";
import { MANAGED_MODEL_TIER } from "@/api/lib/usage/managed-model-tier";
import {
  cassetteFor,
  loadProviderWireCassettes,
} from "@/api/tests/helpers/provider-wire-cassette";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";

const testFetchState = createTestFetch();

const testState = createTestState({ file: import.meta.path, config: env });

testState.setConfig("USE_MOCK_AI", false);

const {
  AZURE_FOUNDRY_NEEDS_VALIDATION_MESSAGE,
  clearByokAdapterCache,
  getTanStackTextModelForTask,
  isAllowedOrgModelForTask,
  isModelSelectionAvailableForTask,
  modelContextWindowTokens,
  requireTanStackAIAvailableForTask,
  resolveTanStackAIProviderSupport,
} = await import("@/api/lib/tanstack-ai-models");
const { modelAcceptsDocumentAttachment } =
  await import("@/api/handlers/chat/attachment-modality");

const orgId = toSafeId<"organization">("org_test_azure_foundry");

const CHAT_PROD = { name: "chat-prod", family: "openai" } as const;
const FAST_PROD = { name: "fast-prod", family: "openai" } as const;
// Azure reported a model of the OpenAI catalog at validation.
const GPT_KNOWN = {
  name: "contracts-gpt",
  family: "openai",
  servedModel: "gpt-5.4",
} as const;
// Azure reported the model at validation; it maps to the Anthropic catalog.
const CLAUDE = {
  name: "claude-review",
  family: "anthropic",
  servedModel: "claude-opus-5-5",
} as const;
// Azure named no model the catalog knows.
const CLAUDE_UNKNOWN = { name: "claude-house", family: "anthropic" } as const;

const AZURE_PROVIDER = {
  provider: "azure_foundry",
  apiKey: "azure-fixture-key",
  baseURL: "https://example.openai.azure.com/openai",
  deployments: [CHAT_PROD, FAST_PROD, GPT_KNOWN, CLAUDE, CLAUDE_UNKNOWN],
} as const;

const azureConfig = (
  provider?: OrgAIConfig["providers"][number],
): OrgAIConfig => ({
  providers: [
    provider ?? {
      ...AZURE_PROVIDER,
      deployments: [...AZURE_PROVIDER.deployments],
    },
  ],
  overrideModels: {
    fast: { provider: "azure_foundry", modelId: "fast-prod" },
    chat: { provider: "azure_foundry", modelId: "chat-prod" },
    reasoning: { provider: "azure_foundry", modelId: "chat-prod" },
  },
  decision: null,
});

/** The config with `modelId` assigned to `task`'s role. */
const withRole = (
  task: "chat" | "pdf" | "reasoning",
  modelId: string,
): OrgAIConfig => {
  const config = azureConfig();
  return {
    ...config,
    overrideModels: {
      ...config.overrideModels,
      [task]: { provider: "azure_foundry", modelId },
    },
  };
};

const MODEL_OPTIONS = {
  organizationId: orgId,
  dataClass: "customer",
  managedAIResidency: "eu",
  modelTier: MANAGED_MODEL_TIER.standard,
} as const;

describe("Azure AI Foundry provider support", () => {
  test("runs on the TanStack Azure adapter at the global endpoint setting", () => {
    expect(
      resolveTanStackAIProviderSupport({ provider: "azure_foundry" }),
    ).toEqual({ supported: true });
    expect(
      resolveTanStackAIProviderSupport({
        provider: "azure_foundry",
        region: "global",
      }),
    ).toEqual({ supported: true });
  });

  test("refuses a regional endpoint setting instead of ignoring it", () => {
    for (const region of ["eu", "ch"] as const) {
      expect(
        resolveTanStackAIProviderSupport({ provider: "azure_foundry", region }),
      ).toMatchObject({
        supported: false,
        reason: "regional-routing-not-implemented",
      });
    }
  });

  test("an OpenAI deployment of no known model gets no effort or temperature, and stores nothing", () => {
    const model = getTanStackTextModelForTask(
      "reasoning",
      azureConfig(),
      MODEL_OPTIONS,
    );
    expect(model).toMatchObject({
      provider: "azure_foundry",
      deploymentFamily: "openai",
      deployment: { family: "openai", catalogModelId: undefined },
      modelOptions: { store: false },
    });
    expect(Object.keys(model.modelOptions)).toEqual(["store"]);
  });

  test("a Claude deployment inherits its catalog model's reasoning; an unknown one sends nothing", () => {
    const known = getTanStackTextModelForTask(
      "reasoning",
      withRole("reasoning", CLAUDE.name),
      MODEL_OPTIONS,
    );
    expect(known).toMatchObject({
      provider: "azure_foundry",
      deploymentFamily: "anthropic",
      modelId: "claude-review",
      deployment: { family: "anthropic", catalogModelId: "claude-opus-5-5" },
    });
    expect(known.modelOptions).toHaveProperty("thinking");

    const unknown = getTanStackTextModelForTask(
      "reasoning",
      withRole("reasoning", CLAUDE_UNKNOWN.name),
      MODEL_OPTIONS,
    );
    expect(unknown).toMatchObject({
      deploymentFamily: "anthropic",
      deployment: { family: "anthropic", catalogModelId: undefined },
      modelOptions: {},
    });
  });
});

describe("Azure AI Foundry deployments", () => {
  test("only validated deployments run, and PDF flows run on Claude deployments and OpenAI deployments of a known model", () => {
    const config = azureConfig();
    const providerConfig = config.providers[0] ?? panic("fixture provider");
    for (const task of MODEL_TASKS) {
      expect(
        isAllowedOrgModelForTask({
          providerConfig,
          modelId: "chat-prod",
          task,
        }),
      ).toBe(task !== "pdf");
      for (const reader of [GPT_KNOWN, CLAUDE, CLAUDE_UNKNOWN]) {
        expect(
          isAllowedOrgModelForTask({
            providerConfig,
            modelId: reader.name,
            task,
          }),
        ).toBe(true);
      }
      expect(
        isAllowedOrgModelForTask({
          providerConfig,
          modelId: "gpt-6-sol",
          task,
        }),
      ).toBe(false);
    }
    expect(
      isModelSelectionAvailableForTask({
        dataClass: "customer",
        provider: "azure_foundry",
        modelId: "fast-prod",
        orgAIConfig: config,
        task: "chat",
      }),
    ).toBe(true);
    expect(
      isModelSelectionAvailableForTask({
        dataClass: "customer",
        provider: "azure_foundry",
        modelId: "unlisted",
        orgAIConfig: config,
        task: "chat",
      }),
    ).toBe(false);
  });

  test("reports PDF flows on an OpenAI deployment of no known model as unavailable, and runs them on a known one and on a Claude one", () => {
    const openai = requireTanStackAIAvailableForTask({
      configStatus: ORG_AI_CONFIG_STATUS.ok,
      dataClass: "customer",
      orgConfig: withRole("pdf", "chat-prod"),
      task: "pdf",
    });
    expect(openai.isErr()).toBe(true);
    if (openai.isErr()) {
      expect(openai.error.status).toBe(400);
      expect(openai.error.message).toContain("PDF flows");
    }
    for (const reader of [GPT_KNOWN, CLAUDE_UNKNOWN]) {
      expect(
        requireTanStackAIAvailableForTask({
          configStatus: ORG_AI_CONFIG_STATUS.ok,
          dataClass: "customer",
          orgConfig: withRole("pdf", reader.name),
          task: "pdf",
        }).isOk(),
      ).toBe(true);
    }
  });

  test("a deployment's context window is its underlying model's, never its name's", () => {
    const named = {
      name: "claude-opus-5-5",
      family: "anthropic",
      servedModel: "claude-opus-5-5",
    } as const;
    const config = azureConfig({
      ...AZURE_PROVIDER,
      deployments: [CLAUDE, named],
    });
    expect(
      modelContextWindowTokens({
        provider: "azure_foundry",
        modelId: CLAUDE.name,
        orgConfig: config,
      }),
    ).toBe(getContextWindowTokens("claude-opus-5-5"));
    // Named like a catalog model, but Azure named no model: the default.
    expect(
      modelContextWindowTokens({
        provider: "azure_foundry",
        modelId: named.name,
        orgConfig: config,
      }),
    ).toBe(DEFAULT_CONTEXT_WINDOW_TOKENS);
    expect(getContextWindowTokens("claude-opus-5-5")).not.toBe(
      DEFAULT_CONTEXT_WINDOW_TOKENS,
    );
  });

  test("the chat attachment gate reads each family's declaration", () => {
    const openai = getTanStackTextModelForTask(
      "chat",
      azureConfig(),
      MODEL_OPTIONS,
    );
    const claude = getTanStackTextModelForTask(
      "chat",
      withRole("chat", CLAUDE_UNKNOWN.name),
      MODEL_OPTIONS,
    );
    const known = getTanStackTextModelForTask(
      "chat",
      withRole("chat", GPT_KNOWN.name),
      MODEL_OPTIONS,
    );
    for (const mimeType of ["application/pdf", "text/plain", "text/csv"]) {
      expect(modelAcceptsDocumentAttachment({ model: openai, mimeType })).toBe(
        false,
      );
      expect(modelAcceptsDocumentAttachment({ model: claude, mimeType })).toBe(
        true,
      );
      // The OpenAI adapter takes a PDF `document` part and throws on any other.
      expect(modelAcceptsDocumentAttachment({ model: known, mimeType })).toBe(
        mimeType === "application/pdf",
      );
    }
  });

  test("a config saved before deployments were validated loads and asks for validation", () => {
    const legacy = azureConfig({
      provider: "azure_foundry",
      apiKey: "azure-fixture-key",
      baseURL: "https://example.openai.azure.com/openai",
    });
    const availability = requireTanStackAIAvailableForTask({
      configStatus: ORG_AI_CONFIG_STATUS.ok,
      dataClass: "customer",
      orgConfig: legacy,
      task: "chat",
    });
    expect(availability.isErr()).toBe(true);
    if (availability.isErr()) {
      expect(availability.error.message).toBe(
        AZURE_FOUNDRY_NEEDS_VALIDATION_MESSAGE["deployments-missing"],
      );
    }
    expect(() =>
      getTanStackTextModelForTask("chat", legacy, MODEL_OPTIONS),
    ).toThrow(AZURE_FOUNDRY_NEEDS_VALIDATION_MESSAGE["deployments-missing"]);
  });

  test("a stored endpoint outside Azure fails closed without sending the key", () => {
    let sends = 0;
    testFetchState.set(
      Object.assign(
        async () => {
          sends += 1;
          return new Response("{}", { status: 200 });
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    );
    const config = azureConfig({
      ...AZURE_PROVIDER,
      baseURL: "https://gateway.example.com/openai",
      deployments: [CHAT_PROD, FAST_PROD],
    });
    clearByokAdapterCache();
    try {
      const availability = requireTanStackAIAvailableForTask({
        configStatus: ORG_AI_CONFIG_STATUS.ok,
        dataClass: "customer",
        orgConfig: config,
        task: "chat",
      });
      expect(availability.isErr()).toBe(true);
      if (availability.isErr()) {
        expect(availability.error.message).toBe(
          AZURE_FOUNDRY_NEEDS_VALIDATION_MESSAGE["endpoint-invalid"],
        );
      }
      expect(() =>
        getTanStackTextModelForTask("chat", config, MODEL_OPTIONS),
      ).toThrow(AZURE_FOUNDRY_NEEDS_VALIDATION_MESSAGE["endpoint-invalid"]);
      expect(
        isModelSelectionAvailableForTask({
          dataClass: "customer",
          provider: "azure_foundry",
          modelId: "chat-prod",
          orgAIConfig: config,
          task: "chat",
        }),
      ).toBe(false);
      expect(sends).toBe(0);
    } finally {
      testFetchState.restore();
      clearByokAdapterCache();
    }
  });
});

describe("Azure AI Foundry adapter", () => {
  test.each([
    [
      "a resource endpoint",
      "https://example.openai.azure.com/openai",
      "https://example.openai.azure.com/openai/v1/responses?api-version=v1",
    ],
    [
      "a project endpoint stored by an older config",
      "https://example.services.ai.azure.com/api/projects/contracts/openai",
      "https://example.services.ai.azure.com/openai/v1/responses?api-version=v1",
    ],
  ])(
    "streams a Responses call through %s with the api-key header",
    async (_shape, baseURL, expectedURL) => {
      // Azure serves the OpenAI Responses stream; the recorded OpenAI answer is
      // what an Azure OpenAI deployment sends back.
      const recorded = cassetteFor(
        loadProviderWireCassettes(),
        "openai",
        "text",
      ).exchanges.at(0)?.response.body;
      if (recorded?.encoding !== "text") {
        throw new TypeError("The recorded Responses stream is text");
      }
      const requests: { url: string; headers: Headers; body: unknown }[] = [];
      testFetchState.set(
        Object.assign(
          async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
            const body: unknown =
              typeof init?.body === "string"
                ? JSON.parse(init.body)
                : undefined;
            requests.push({
              url: input instanceof Request ? input.url : input.toString(),
              headers: new Headers(init?.headers),
              body,
            });
            return new Response(recorded.text, {
              status: 200,
              headers: { "content-type": "text/event-stream; charset=utf-8" },
            });
          },
          { preconnect: globalThis.fetch.preconnect },
        ),
      );
      clearByokAdapterCache();
      try {
        const model = getTanStackTextModelForTask(
          "chat",
          azureConfig({
            ...AZURE_PROVIDER,
            baseURL,
            deployments: [...AZURE_PROVIDER.deployments],
          }),
          MODEL_OPTIONS,
        );
        expect(model).toMatchObject({
          keySource: "byok",
          provider: "azure_foundry",
          modelId: "chat-prod",
          modelOptions: { store: false },
        });

        let text = "";
        for await (const chunk of model.adapter.chatStream({
          threadId: "azure-foundry-thread",
          logger: resolveDebugOption(false),
          messages: [{ role: "user", content: "Fixture" }],
          model: model.adapter.model,
        })) {
          if (chunk.type === EventType.TEXT_MESSAGE_CONTENT) {
            text += chunk.delta;
          }
        }

        expect(text).toBe("The cassette plays.");
        expect(requests).toHaveLength(1);
        const request = requests.at(0) ?? panic("request recorded");
        expect(request.url).toBe(expectedURL);
        expect(request.headers.get("api-key")).toBe("azure-fixture-key");
        expect(request.headers.get("authorization")).toBeNull();
        expect(request.body).toMatchObject({
          model: "chat-prod",
          stream: true,
        });
      } finally {
        testFetchState.restore();
        clearByokAdapterCache();
      }
    },
  );

  test.each([
    ["an Azure OpenAI host", "https://example.openai.azure.com/openai"],
    [
      "a Foundry project endpoint",
      "https://example.services.ai.azure.com/api/projects/contracts/openai",
    ],
  ])(
    "streams a Claude deployment through the Messages API from %s, with a base64 PDF",
    async (_shape, baseURL) => {
      // Claude on Foundry answers in the Messages format; the recorded
      // Anthropic answer is what a Claude deployment sends back.
      const recorded = cassetteFor(
        loadProviderWireCassettes(),
        "anthropic",
        "text",
      ).exchanges.at(0)?.response.body;
      if (recorded?.encoding !== "text") {
        throw new TypeError("The recorded Messages stream is text");
      }
      const requests: { url: string; headers: Headers; body: unknown }[] = [];
      testFetchState.set(
        Object.assign(
          async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
            const request =
              input instanceof Request
                ? new Request(input, init)
                : new Request(input.toString(), init);
            requests.push({
              url: request.url,
              headers: request.headers,
              body: JSON.parse(await request.text()),
            });
            return new Response(recorded.text, {
              status: 200,
              headers: { "content-type": "text/event-stream; charset=utf-8" },
            });
          },
          { preconnect: globalThis.fetch.preconnect },
        ),
      );
      clearByokAdapterCache();
      try {
        const config = withRole("chat", CLAUDE.name);
        const model = getTanStackTextModelForTask(
          "chat",
          {
            ...config,
            providers: [{ ...AZURE_PROVIDER, baseURL, deployments: [CLAUDE] }],
          },
          MODEL_OPTIONS,
        );
        const pdf = Buffer.from("%PDF-1.7 fixture").toBase64();

        let text = "";
        for await (const chunk of model.adapter.chatStream({
          threadId: "azure-foundry-thread",
          logger: resolveDebugOption(false),
          messages: [
            {
              role: "user",
              content: [
                { type: "text", content: "Summarise the attachment." },
                {
                  type: "document",
                  source: {
                    type: "data",
                    value: pdf,
                    mimeType: "application/pdf",
                  },
                },
              ],
            },
          ],
          model: model.adapter.model,
        })) {
          if (chunk.type === EventType.TEXT_MESSAGE_CONTENT) {
            text += chunk.delta;
          }
        }

        expect(text.length).toBeGreaterThan(0);
        expect(requests).toHaveLength(1);
        const request = requests.at(0) ?? panic("request recorded");
        // The adapter sends through the SDK's beta Messages route, which
        // Foundry routes like the plain one (`?beta=true`).
        const url = new URL(request.url);
        expect(`${url.origin}${url.pathname}`).toBe(
          "https://example.services.ai.azure.com/anthropic/v1/messages",
        );
        expect(request.headers.get("x-api-key")).toBe("azure-fixture-key");
        expect(request.headers.get("authorization")).toBeNull();
        // No Files API beta: the document travels inline.
        expect(request.headers.get("anthropic-beta") ?? "").not.toContain(
          "files-api",
        );
        expect(request.body).toMatchObject({
          model: "claude-review",
          stream: true,
          messages: [
            {
              role: "user",
              content: expect.arrayContaining([
                {
                  type: "document",
                  source: {
                    type: "base64",
                    media_type: "application/pdf",
                    data: pdf,
                  },
                },
              ]),
            },
          ],
        });
        expect(JSON.stringify(request.body)).not.toContain("file_id");
      } finally {
        testFetchState.restore();
        clearByokAdapterCache();
      }
    },
  );

  test("sends a PDF to an OpenAI deployment's Responses API as a base64 input_file, storing nothing", async () => {
    const recorded = cassetteFor(
      loadProviderWireCassettes(),
      "openai",
      "text",
    ).exchanges.at(0)?.response.body;
    if (recorded?.encoding !== "text") {
      throw new TypeError("The recorded Responses stream is text");
    }
    const requests: { url: string; headers: Headers; body: unknown }[] = [];
    testFetchState.set(
      Object.assign(
        async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          const request =
            input instanceof Request
              ? new Request(input, init)
              : new Request(input.toString(), init);
          requests.push({
            url: request.url,
            headers: request.headers,
            body: JSON.parse(await request.text()),
          });
          return new Response(recorded.text, {
            status: 200,
            headers: { "content-type": "text/event-stream; charset=utf-8" },
          });
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    );
    clearByokAdapterCache();
    try {
      const model = getTanStackTextModelForTask(
        "pdf",
        withRole("pdf", GPT_KNOWN.name),
        MODEL_OPTIONS,
      );
      expect(model).toMatchObject({
        provider: "azure_foundry",
        deploymentFamily: "openai",
        modelId: GPT_KNOWN.name,
        deployment: { family: "openai", catalogModelId: "gpt-5.4" },
        modelOptions: { store: false },
      });
      const pdf = Buffer.from("%PDF-1.7 fixture").toBase64();

      let text = "";
      for await (const chunk of model.adapter.chatStream({
        threadId: "azure-foundry-thread",
        logger: resolveDebugOption(false),
        messages: [
          {
            role: "user",
            content: [
              { type: "text", content: "Name the parties." },
              {
                type: "document",
                source: {
                  type: "data",
                  value: pdf,
                  mimeType: "application/pdf",
                },
              },
            ],
          },
        ],
        model: model.adapter.model,
        modelOptions: model.modelOptions,
      })) {
        if (chunk.type === EventType.TEXT_MESSAGE_CONTENT) {
          text += chunk.delta;
        }
      }

      expect(text).toBe("The cassette plays.");
      expect(requests).toHaveLength(1);
      const request = requests.at(0) ?? panic("request recorded");
      expect(request.url).toBe(
        "https://example.openai.azure.com/openai/v1/responses?api-version=v1",
      );
      expect(request.headers.get("api-key")).toBe("azure-fixture-key");
      expect(request.body).toMatchObject({
        model: GPT_KNOWN.name,
        store: false,
        stream: true,
        input: [
          {
            role: "user",
            content: expect.arrayContaining([
              expect.objectContaining({
                type: "input_file",
                filename: "document.pdf",
                file_data: `data:application/pdf;base64,${pdf}`,
              }),
            ]),
          },
        ],
      });
      expect(JSON.stringify(request.body)).not.toContain("file_id");
    } finally {
      testFetchState.restore();
      clearByokAdapterCache();
    }
  });

  test("sends a failed request once; the generation layer owns retries", async () => {
    let sends = 0;
    testFetchState.set(
      Object.assign(
        async () => {
          sends += 1;
          return new Response(
            JSON.stringify({
              error: { code: "429", message: "Rate limit is exceeded." },
            }),
            {
              status: 429,
              headers: {
                "content-type": "application/json",
                "retry-after": "1",
              },
            },
          );
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    );
    clearByokAdapterCache();
    try {
      const model = getTanStackTextModelForTask(
        "chat",
        azureConfig(),
        MODEL_OPTIONS,
      );
      const runErrors: unknown[] = [];
      for await (const chunk of model.adapter.chatStream({
        threadId: "azure-foundry-thread",
        logger: resolveDebugOption(false),
        messages: [{ role: "user", content: "Fixture" }],
        model: model.adapter.model,
      })) {
        if (chunk.type === EventType.RUN_ERROR) {
          runErrors.push(chunk);
        }
      }
      expect(runErrors).toHaveLength(1);
      expect(sends).toBe(1);
      // The generation layer retries it: a rate limit is a transient failure.
      expect(providerFailureKind(runErrors.at(0))).toBe("quota_exhausted");
    } finally {
      testFetchState.restore();
      clearByokAdapterCache();
    }
  });
});

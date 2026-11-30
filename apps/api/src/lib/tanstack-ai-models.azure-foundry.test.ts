import { EventType } from "@tanstack/ai";
import { resolveDebugOption } from "@tanstack/ai/adapter-internals";
import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { MODEL_TASKS } from "@stll/ai-catalog";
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

testState.setEnvIfAbsent("EMAIL_PROVIDER", "smtp");
testState.setEnvIfAbsent("GOTENBERG_PASSWORD", "gotenberg");
testState.setEnvIfAbsent("GOTENBERG_URL", "http://localhost:3003");
testState.setEnvIfAbsent("GOTENBERG_USERNAME", "gotenberg");
testState.setEnvIfAbsent("REDIS_URL", "redis://localhost:6379");
testState.setEnvIfAbsent("SMTP_HOST", "localhost");
testState.setEnvIfAbsent("SMTP_PORT", "1025");
testState.setConfig("USE_MOCK_AI", false);

const {
  AZURE_FOUNDRY_NEEDS_VALIDATION_MESSAGE,
  clearByokAdapterCache,
  getTanStackTextModelForTask,
  isAllowedOrgModelForTask,
  isModelSelectionAvailableForTask,
  requireTanStackAIAvailableForTask,
  resolveTanStackAIProviderSupport,
  tanStackModelOptionsForTask,
} = await import("@/api/lib/tanstack-ai-models");

const orgId = toSafeId<"organization">("org_test_azure_foundry");

const AZURE_PROVIDER = {
  provider: "azure_foundry",
  apiKey: "azure-fixture-key",
  baseURL: "https://example.openai.azure.com/openai",
  deployments: ["chat-prod", "fast-prod"],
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

  test("sends no reasoning effort or temperature to a deployment", () => {
    for (const task of MODEL_TASKS) {
      expect(
        tanStackModelOptionsForTask({
          task,
          provider: "azure_foundry",
          modelId: "chat-prod",
          organizationId: orgId,
          reasoningEffort: "high",
        }),
      ).toEqual({});
    }
  });
});

describe("Azure AI Foundry deployments", () => {
  test("only validated deployments run, on every task but PDF", () => {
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

  test("reports PDF flows as unavailable rather than sending documents", () => {
    const result = requireTanStackAIAvailableForTask({
      configStatus: ORG_AI_CONFIG_STATUS.ok,
      dataClass: "customer",
      orgConfig: {
        ...azureConfig(),
        overrideModels: {
          ...azureConfig().overrideModels,
          pdf: { provider: "azure_foundry", modelId: "chat-prod" },
        },
      },
      task: "pdf",
    });
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error.status).toBe(400);
      expect(result.error.message).toContain("PDF flows");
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
      deployments: ["chat-prod", "fast-prod"],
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
          modelOptions: {},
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

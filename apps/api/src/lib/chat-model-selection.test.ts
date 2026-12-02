import { describe, expect, test } from "bun:test";

import { BYOK_MODEL_OPTIONS, TANSTACK_AI_PROVIDERS } from "@stll/ai-catalog";
import type { BYOKProvider, TanStackAIProvider } from "@stll/ai-catalog";
import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import { resolveOrgAIModelForTask } from "@/api/lib/ai-config";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import type { AzureFoundryDeployment } from "@/api/lib/azure-foundry";
import { MANAGED_MODEL_TIER } from "@/api/lib/usage/managed-model-tier";

const testState = createTestState({ file: import.meta.path, config: env });

const isTanStackAIProviderValue = (
  provider: string,
): provider is TanStackAIProvider =>
  TANSTACK_AI_PROVIDERS.some((candidate) => candidate === provider);

testState.setEnvIfAbsent("EMAIL_PROVIDER", "smtp");
testState.setEnvIfAbsent("GOTENBERG_PASSWORD", "gotenberg");
testState.setEnvIfAbsent("GOTENBERG_URL", "http://localhost:3003");
testState.setEnvIfAbsent("GOTENBERG_USERNAME", "gotenberg");
testState.setEnvIfAbsent("REDIS_URL", "redis://localhost:6379");
testState.setEnvIfAbsent("SMTP_HOST", "localhost");
testState.setEnvIfAbsent("SMTP_PORT", "1025");
testState.setEnv("AI_PROVIDER", "openai");
testState.setEnvIfAbsent("OPENAI_API_KEY", "test-openai-instance-key");

testState.setConfig("AI_PROVIDER", "openai");
testState.setConfig("OPENAI_API_KEY", "test-openai-instance-key");

const {
  decodeChatModelSelection,
  encodeChatModelSelection,
  getChatModelBenchmarkOptions,
  getChatModelReasoningEfforts,
  getConfiguredChatModelOptions,
  getDefaultChatModelValue,
  isChatModelReasoningEffortAvailable,
  isChatModelSelectionAvailable,
  resolveEffectiveChatModelId,
  resolveEffectiveChatModelSelection,
} = await import("@/api/lib/chat-model-selection");

const orgConfigForProviders = (providers: BYOKProvider[]): OrgAIConfig => ({
  providers: providers.map((provider) => ({
    provider,
    apiKey: "test-org-provider-key",
  })),
  overrideModels: {
    fast: { provider: providers[0] ?? "anthropic", modelId: "fast-default" },
    chat: {
      provider: providers[0] ?? "anthropic",
      modelId: BYOK_MODEL_OPTIONS[providers[0] ?? "anthropic"][0],
    },
    reasoning: {
      provider: providers[0] ?? "anthropic",
      modelId: "reasoning-default",
    },
    pdf: { provider: providers[0] ?? "anthropic", modelId: "pdf-default" },
  },
  decision: null,
});

describe("encodeChatModelSelection / decodeChatModelSelection", () => {
  test("round-trips every catalog provider/model pair", () => {
    for (const provider of TANSTACK_AI_PROVIDERS) {
      for (const modelId of BYOK_MODEL_OPTIONS[provider]) {
        const encoded = encodeChatModelSelection({ provider, modelId });
        expect(decodeChatModelSelection(encoded)).toEqual({
          provider,
          modelId,
        });
      }
    }
  });

  test("round-trips a bedrock model id containing single colons", () => {
    const selection = {
      provider: "bedrock" as const,
      modelId: "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
    };
    expect(
      decodeChatModelSelection(encodeChatModelSelection(selection)),
    ).toEqual(selection);
  });

  test.each([
    "",
    "anthropic",
    "anthropic::",
    "::model-id",
    "not-a-provider::model-id",
    "huggingface::model-id",
    "constructor::model-id",
    "toString::model-id",
  ])("rejects malformed input: %s", (value) => {
    expect(decodeChatModelSelection(value)).toBeNull();
  });
});

describe("isChatModelSelectionAvailable", () => {
  test("accepts a catalog model whose provider is configured for the org", () => {
    const orgAIConfig = orgConfigForProviders(["anthropic"]);
    expect(
      isChatModelSelectionAvailable({
        provider: "anthropic",
        modelId: "claude-sonnet-4-6",
        orgAIConfig,
      }),
    ).toBe(true);
  });

  test("rejects a model id not offered by the catalog", () => {
    const orgAIConfig = orgConfigForProviders(["anthropic"]);
    expect(
      isChatModelSelectionAvailable({
        provider: "anthropic",
        modelId: "claude-retired-model",
        orgAIConfig,
      }),
    ).toBe(false);
  });

  test("rejects a catalog model whose provider the org has not configured", () => {
    // Org only configured anthropic; openai is a real catalog provider/model
    // pair but has no key on this org.
    const orgAIConfig = orgConfigForProviders(["anthropic"]);
    expect(
      isChatModelSelectionAvailable({
        provider: "openai",
        modelId: "gpt-5.4",
        orgAIConfig,
      }),
    ).toBe(false);
  });

  test("every offered chat-role model is available once its provider is configured", () => {
    // The catalog only restricts by input modality for the "pdf" role, so
    // for "chat" every BYOK_MODEL_OPTIONS entry must be available. Iterating
    // the full catalog guards against a future catalog change accidentally
    // scoping a model away from the chat role.
    for (const provider of TANSTACK_AI_PROVIDERS) {
      const orgAIConfig = orgConfigForProviders([provider]);
      for (const modelId of BYOK_MODEL_OPTIONS[provider]) {
        expect(
          isChatModelSelectionAvailable({ provider, modelId, orgAIConfig }),
        ).toBe(true);
      }
    }
  });

  test("excludes unavailable instance selections when no org config exists", () => {
    expect(
      isChatModelSelectionAvailable({
        provider: "openai",
        modelId: "gpt-5.4",
        orgAIConfig: null,
      }),
    ).toBe(false);
    expect(
      isChatModelSelectionAvailable({
        provider: "anthropic",
        modelId: "claude-sonnet-4-6",
        orgAIConfig: null,
      }),
    ).toBe(false);
  });

  test("offers only the active eligible instance provider", () => {
    testState.patchConfig({
      AI_PROVIDER: "openrouter",
      OPENROUTER_API_KEY: "test-openrouter-instance-key",
      USE_MOCK_AI: false,
      REQUIRE_PERSONAL_AI_KEY: false,
    });

    expect(
      isChatModelSelectionAvailable({
        provider: "openrouter",
        modelId: "google/gemini-3.7-flash",
        orgAIConfig: null,
      }),
    ).toBe(true);
    expect(
      isChatModelSelectionAvailable({
        provider: "openai",
        modelId: "gpt-5.4",
        orgAIConfig: null,
      }),
    ).toBe(false);
  });
});

const azureOrgConfig = (
  deployments: AzureFoundryDeployment[] | undefined,
): OrgAIConfig => ({
  providers: [
    {
      provider: "azure_foundry",
      apiKey: "test-org-provider-key",
      baseURL: "https://example.openai.azure.com/openai",
      ...(deployments === undefined ? {} : { deployments }),
    },
  ],
  overrideModels: {
    fast: { provider: "azure_foundry", modelId: "fast-prod" },
    chat: { provider: "azure_foundry", modelId: "chat-prod" },
    reasoning: { provider: "azure_foundry", modelId: "chat-prod" },
  },
  decision: null,
});

describe("Azure AI Foundry chat options", () => {
  test("offers each validated deployment by its own name, without efforts when its model is unknown", () => {
    const options = getConfiguredChatModelOptions(
      azureOrgConfig([
        { name: "chat-prod", family: "openai" },
        { name: "fast-prod", family: "openai" },
      ]),
    );
    expect(options).toEqual(
      ["chat-prod", "fast-prod"].map((modelId) => ({
        defaultReasoningEffort: null,
        provider: "azure_foundry",
        modelId,
        displayName: modelId,
        iconProvider: "azure_foundry",
        reasoningEfforts: null,
        value: `azure_foundry::${modelId}`,
      })),
    );
    for (const option of options) {
      expect(decodeChatModelSelection(option.value)).toEqual({
        provider: option.provider,
        modelId: option.modelId,
      });
    }
  });

  test("a deployment of a catalogued model offers that model's efforts, and only those", () => {
    const orgAIConfig = azureOrgConfig([
      {
        name: "claude-review",
        family: "anthropic",
        servedModel: "claude-opus-5-5",
      },
      // Azure only repeated the deployment's name: no model is known.
      {
        name: "claude-opus-5-5",
        family: "anthropic",
        servedModel: "claude-opus-5-5",
      },
    ]);
    const [known, unknown] = getConfiguredChatModelOptions(orgAIConfig);
    const catalogEfforts = getChatModelReasoningEfforts({
      provider: "anthropic",
      modelId: "claude-opus-5-5",
    });
    expect(catalogEfforts?.length).toBeGreaterThan(0);
    expect(known?.reasoningEfforts).toEqual(catalogEfforts);
    expect(unknown?.reasoningEfforts).toBeNull();
    for (const effort of catalogEfforts ?? []) {
      expect(
        isChatModelReasoningEffortAvailable({
          provider: "azure_foundry",
          modelId: "claude-review",
          orgAIConfig,
          reasoningEffort: effort,
        }),
      ).toBe(true);
      expect(
        isChatModelReasoningEffortAvailable({
          provider: "azure_foundry",
          modelId: "claude-opus-5-5",
          orgAIConfig,
          reasoningEffort: effort,
        }),
      ).toBe(false);
    }
  });

  test("offers nothing for a config that still needs validation", () => {
    expect(getConfiguredChatModelOptions(azureOrgConfig(undefined))).toEqual(
      [],
    );
  });

  test("keeps a thread on a validated deployment and drops an unlisted one", () => {
    const orgAIConfig = azureOrgConfig([
      { name: "chat-prod", family: "openai" },
      { name: "fast-prod", family: "openai" },
    ]);
    expect(
      resolveEffectiveChatModelId({
        devModelId: undefined,
        threadChatModel: "azure_foundry::fast-prod",
        orgAIConfig,
      }),
    ).toBe("azure_foundry::fast-prod");
    expect(
      resolveEffectiveChatModelId({
        devModelId: undefined,
        threadChatModel: "azure_foundry::removed-deployment",
        orgAIConfig,
      }),
    ).toBeUndefined();
  });
});

describe("getConfiguredChatModelOptions", () => {
  test("only lists models for providers the org configured", () => {
    const orgAIConfig = orgConfigForProviders(["anthropic", "mistral"]);
    const options = getConfiguredChatModelOptions(orgAIConfig);
    const providers = new Set(options.map((option) => option.provider));
    expect(providers).toEqual(new Set(["anthropic", "mistral"]));
    expect(options.length).toBe(
      BYOK_MODEL_OPTIONS.anthropic.length + BYOK_MODEL_OPTIONS.mistral.length,
    );
  });

  test("returns no options for an org with no configured providers", () => {
    expect(getConfiguredChatModelOptions(orgConfigForProviders([]))).toEqual(
      [],
    );
  });

  test("every row has friendly display metadata and only adapter-supported efforts", () => {
    const options = getConfiguredChatModelOptions(
      orgConfigForProviders([...TANSTACK_AI_PROVIDERS]),
    );
    for (const option of options) {
      expect(option.displayName.length).toBeGreaterThan(0);
      expect(option.iconProvider.length).toBeGreaterThan(0);
      expect(option.displayName).not.toContain("/");
      expect(option.reasoningEfforts).toEqual(
        isTanStackAIProviderValue(option.provider)
          ? getChatModelReasoningEfforts({
              provider: option.provider,
              modelId: option.modelId,
            })
          : null,
      );
      if (
        option.provider === "openrouter" &&
        option.reasoningEfforts !== null
      ) {
        expect(option.defaultReasoningEffort).not.toBeNull();
        if (option.defaultReasoningEffort !== null) {
          expect(option.reasoningEfforts).toContain(
            option.defaultReasoningEffort,
          );
        }
      } else {
        expect(option.defaultReasoningEffort).toBeNull();
      }
      if (option.provider === "bedrock" || option.provider === "mistral") {
        expect(option.reasoningEfforts).toBeNull();
      }
    }
  });
});

describe("getChatModelBenchmarkOptions", () => {
  test("lists every offered route, marking unconfigured providers", () => {
    const options = getChatModelBenchmarkOptions(
      orgConfigForProviders(["anthropic"]),
    );

    expect(options.map(({ value }) => value)).toEqual(
      TANSTACK_AI_PROVIDERS.flatMap((provider) =>
        BYOK_MODEL_OPTIONS[provider].map((modelId) =>
          encodeChatModelSelection({ provider, modelId }),
        ),
      ),
    );
    for (const option of options) {
      expect(option.availability).toBe(
        option.provider === "anthropic" ? "available" : "provider_unconfigured",
      );
    }
  });

  test("explains every route the catalog has no exact Arena row for", () => {
    const options = getChatModelBenchmarkOptions(null);

    expect(
      options.find(({ value }) => value === "openai::gpt-6.1-sol")
        ?.unratedReason,
    ).toBe("too_new");
    for (const option of options) {
      if (option.unratedReason !== null) {
        expect(option.tradeoff.type).toBe("unmeasured");
      }
    }
  });

  test("measures only efforts the route can be sent with", () => {
    for (const option of getChatModelBenchmarkOptions(null)) {
      for (const { reasoningEffort } of option.measurements) {
        if (reasoningEffort !== null) {
          expect(option.reasoningEfforts ?? []).toContain(reasoningEffort);
        }
      }
    }
  });

  test("reports dominated and premium efforts from the classified measurements", () => {
    const options = getChatModelBenchmarkOptions(null);

    for (const { measurements, tradeoff } of options) {
      expect(tradeoff.dominatedReasoningEfforts).toEqual(
        measurements
          .filter(({ classification }) => classification === "dominated")
          .map(({ reasoningEffort }) => reasoningEffort),
      );
      expect(tradeoff.premiumReasoningEfforts).toEqual(
        measurements
          .filter(({ premium }) => premium)
          .map(({ reasoningEffort }) => reasoningEffort),
      );
      expect(tradeoff.type === "unmeasured").toBe(measurements.length === 0);
    }
    // The committed snapshot contains clearly dominated variants; an empty
    // result would mean classification stopped reaching the API.
    expect(
      options.some(
        ({ tradeoff }) => tradeoff.dominatedReasoningEfforts.length > 0,
      ),
    ).toBe(true);
  });
});

describe("getDefaultChatModelValue", () => {
  test("resolves the org's configured chat-role default", () => {
    const orgAIConfig = orgConfigForProviders(["anthropic"]);
    expect(
      // The organization's own key ignores the managed tier.
      getDefaultChatModelValue({
        orgAIConfig,
        organizationId: null,
        modelTier: MANAGED_MODEL_TIER.fast,
      }),
    ).toBe(
      encodeChatModelSelection({
        provider: "anthropic",
        modelId:
          resolveOrgAIModelForTask(orgAIConfig, "chat")?.modelId ??
          "unexpected-missing-chat-default",
      }),
    );
  });

  test("returns null when neither an org nor an instance provider is configured", () => {
    expect(
      getDefaultChatModelValue({
        orgAIConfig: orgConfigForProviders([]),
        organizationId: null,
        modelTier: MANAGED_MODEL_TIER.standard,
      }),
    ).toBeNull();
  });
});

describe("resolveEffectiveChatModelId", () => {
  const orgAIConfig = orgConfigForProviders(["anthropic"]);
  const validThreadOverride = encodeChatModelSelection({
    provider: "anthropic",
    modelId: "claude-sonnet-4-6",
  });

  test("the dev override always wins", () => {
    expect(
      resolveEffectiveChatModelId({
        devModelId: "anthropic::claude-opus-4-7",
        threadChatModel: validThreadOverride,
        orgAIConfig,
      }),
    ).toBe("anthropic::claude-opus-4-7");
  });

  test("a valid thread override is used absent a dev override", () => {
    expect(
      resolveEffectiveChatModelId({
        devModelId: undefined,
        threadChatModel: validThreadOverride,
        orgAIConfig,
      }),
    ).toBe(validThreadOverride);
  });

  test("no thread override falls through to undefined (org default)", () => {
    expect(
      resolveEffectiveChatModelId({
        devModelId: undefined,
        threadChatModel: null,
        orgAIConfig,
      }),
    ).toBeUndefined();
  });

  test("a stale thread override (provider key removed) falls back to undefined", () => {
    // Org no longer has anthropic configured (e.g. the key was removed
    // after the thread override was written).
    const orgAIConfigWithoutAnthropic = orgConfigForProviders(["mistral"]);
    expect(
      resolveEffectiveChatModelId({
        devModelId: undefined,
        threadChatModel: validThreadOverride,
        orgAIConfig: orgAIConfigWithoutAnthropic,
      }),
    ).toBeUndefined();
  });

  test("a malformed thread override falls back to undefined", () => {
    expect(
      resolveEffectiveChatModelId({
        devModelId: undefined,
        threadChatModel: "not-a-valid-encoding",
        orgAIConfig,
      }),
    ).toBeUndefined();
  });

  test("a thread override for a retired catalog model falls back to undefined", () => {
    expect(
      resolveEffectiveChatModelId({
        devModelId: undefined,
        threadChatModel: encodeChatModelSelection({
          provider: "anthropic",
          modelId: "claude-retired-model",
        }),
        orgAIConfig,
      }),
    ).toBeUndefined();
  });
});

describe("resolveEffectiveChatModelSelection", () => {
  const orgAIConfig = orgConfigForProviders(["openai"]);
  const model = encodeChatModelSelection({
    provider: "openai",
    modelId: "gpt-5.5",
  });

  test("keeps an available manual model and effort together", () => {
    expect(
      resolveEffectiveChatModelSelection({
        devModelId: undefined,
        threadChatModel: model,
        threadReasoningEffort: "high",
        orgAIConfig,
      }),
    ).toEqual({ modelId: model, reasoningEffort: "high" });
    expect(
      isChatModelReasoningEffortAvailable({
        provider: "openai",
        modelId: "gpt-5.5",
        orgAIConfig,
        reasoningEffort: "high",
      }),
    ).toBe(true);
  });

  test("drops stale effort without dropping an available model", () => {
    expect(
      resolveEffectiveChatModelSelection({
        devModelId: undefined,
        threadChatModel: model,
        threadReasoningEffort: "max",
        orgAIConfig,
      }),
    ).toEqual({ modelId: model, reasoningEffort: undefined });
  });

  test("Auto and dev overrides never inherit a thread effort", () => {
    expect(
      resolveEffectiveChatModelSelection({
        devModelId: undefined,
        threadChatModel: null,
        threadReasoningEffort: null,
        orgAIConfig,
      }),
    ).toEqual({ modelId: undefined, reasoningEffort: undefined });
    expect(
      resolveEffectiveChatModelSelection({
        devModelId: "openai::gpt-5.4",
        threadChatModel: model,
        threadReasoningEffort: "high",
        orgAIConfig,
      }),
    ).toEqual({
      modelId: "openai::gpt-5.4",
      reasoningEffort: undefined,
    });
  });
});

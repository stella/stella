import { Result } from "better-result";
import { describe, expect, spyOn, test } from "bun:test";

import type { OrgAIConfig } from "@/api/lib/ai-config";
import { toSafeId } from "@/api/lib/branded-types";
import { ConfigurationError } from "@/api/lib/errors/tagged-errors";

const { decryptAIConfig, encryptAIConfig, isOrgAIConfig, maskApiKey } =
  await import("@/api/lib/ai-config-crypto");
const { encryptContent, providerSettingsCipher } =
  await import("@/api/lib/content-encryption");
const { normalizeOrgAIConfig } = await import("@/api/lib/ai-config");
const captureModule = await import("@/api/lib/analytics/capture");
const { installRecordingAnalytics, installRecordingLogger } =
  await import("@/api/tests/helpers/recording-telemetry");
const { assertSettingsFailureConfidential } =
  await import("@/api/tests/helpers/settings-failure-confidentiality");

const descriptorGraph = (value: unknown, seen = new Set<object>()): unknown => {
  if ((typeof value !== "object" && typeof value !== "function") || !value) {
    return value;
  }
  if (seen.has(value)) {
    return "[cycle]";
  }
  seen.add(value);
  return Reflect.ownKeys(value).map((key) => {
    const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
    return {
      key: String(key),
      value:
        descriptor && "value" in descriptor
          ? descriptorGraph(descriptor.value, seen)
          : "[accessor]",
    };
  });
};

describe("unreadable configuration boundary", () => {
  const organizationId = toSafeId<"organization">("org_marked_crypto_test");
  const marker = "provider-secret-boundary-marker";
  const markedError = Object.assign(
    new Error(marker, {
      cause: Object.assign(new Error(`nested-${marker}`), { nested: marker }),
    }),
    { metadata: { marker } },
  );

  test.each([
    {
      reason: "incomplete-envelope",
      ciphertext: null,
      iv: null,
      decrypt: async () => Result.ok(marker),
    },
    {
      reason: "missing-key",
      ciphertext: Buffer.from(marker),
      iv: Buffer.alloc(12, 1),
      decrypt: async () => {
        throw new ConfigurationError({ message: marker });
      },
    },
    {
      reason: "decryption-failed",
      ciphertext: Buffer.from(marker),
      iv: Buffer.alloc(12, 1),
      decrypt: async () => {
        throw markedError;
      },
    },
    {
      reason: "invalid-json",
      ciphertext: Buffer.from(marker),
      iv: Buffer.alloc(12, 1),
      decrypt: async () => Result.ok(`{${marker}`),
    },
    {
      reason: "invalid-schema",
      ciphertext: Buffer.from(marker),
      iv: Buffer.alloc(12, 1),
      decrypt: async () => Result.ok(JSON.stringify({ [marker]: marker })),
    },
  ] as const)("returns only the classified $reason error", async (fixture) => {
    const analytics = installRecordingAnalytics();
    const logs = installRecordingLogger();
    const capture = spyOn(captureModule, "captureError");
    const devErrors = spyOn(console, "error").mockImplementation(
      () => undefined,
    );
    const ciphertext = fixture.ciphertext ?? Buffer.from(`cipher-${marker}`);
    const iv = fixture.iv ?? Buffer.from(`iv-${marker}`);
    const markers = [
      marker,
      `nested-${marker}`,
      ciphertext.toString("hex"),
      ciphertext.toString("base64"),
      iv.toString("hex"),
      iv.toString("base64"),
    ];

    try {
      const result = await decryptAIConfig(
        organizationId,
        fixture.ciphertext,
        fixture.iv,
        fixture.decrypt,
      );

      expect(result.isErr()).toBe(true);
      if (result.isOk()) {
        throw new Error("Expected an unreadable configuration");
      }
      expect(result.error.reason).toBe(fixture.reason);
      expect(Reflect.ownKeys(result.error).map(String).toSorted()).toEqual([
        "_tag",
        "column",
        "line",
        "message",
        "name",
        "originalColumn",
        "originalLine",
        "reason",
        "sourceURL",
        "stack",
      ]);
      expect(result.error).toMatchObject({
        _tag: "OrgAIConfigReadError",
        message: "Decrypted organization AI configuration is unreadable",
        name: "OrgAIConfigReadError",
        reason: fixture.reason,
      });
      expect(logs.records).toEqual([
        expect.objectContaining({
          message: "organization_ai_config.read_failed",
          attributes: {
            action: "decrypt",
            organizationId,
            reason: fixture.reason,
            source: "organization_ai_config",
          },
        }),
      ]);
      expect(analytics.events).toEqual([]);
      expect(capture).not.toHaveBeenCalled();
      expect(devErrors).not.toHaveBeenCalled();

      assertSettingsFailureConfidential({
        reason: fixture.reason,
        organizationId,
        outputs: {
          analyticsEvents: analytics.events,
          captureEntries: capture.mock.calls,
          developmentEntries: devErrors.mock.calls,
          groupIdentifies: analytics.groupIdentifies,
          logRecords: logs.records,
          returned: result.error,
        },
      });

      const recorded = JSON.stringify(
        descriptorGraph({
          analytics: analytics.events,
          captureArguments: capture.mock.calls,
          development: devErrors.mock.calls,
          error: result.error,
          logs: logs.records,
        }),
      );
      for (const secret of markers) {
        expect(recorded).not.toContain(secret);
      }
      expect(recorded).not.toContain("cause");
      expect(recorded).not.toContain("metadata");
    } finally {
      devErrors.mockRestore();
      capture.mockRestore();
      logs.restore();
      analytics.restore();
    }
  });
});

describe("maskApiKey", () => {
  test("retains only provider prefix and last four", () => {
    expect(maskApiKey("sk-or-v1-1234567890abcdefghijklmnop1234")).toBe(
      "sk-or-v1-****1234",
    );
    expect(maskApiKey("sk-ant-usr-1234567890abcdefghijklmnop5678")).toBe(
      "sk-ant-usr-****5678",
    );
    expect(maskApiKey("0123456789abcdef")).toBe("****cdef");
  });
  test("short credentials reveal nothing", () => {
    for (const key of [
      "",
      "x",
      "abcd1234",
      "sk-ant-api03-1234",
      "sk-or-v1-abcd1234",
    ]) {
      expect(maskApiKey(key)).toBe("****");
    }
  });
});

describe("isOrgAIConfig", () => {
  const fullOverrideModels = {
    chat: { provider: "openai", modelId: "gpt-5.4" },
    fast: { provider: "openai", modelId: "gpt-5.4-mini" },
    reasoning: { provider: "openai", modelId: "gpt-5.4" },
    pdf: { provider: "openai", modelId: "gpt-5.4" },
  } satisfies OrgAIConfig["overrideModels"];

  test("accepts a valid org AI config", () => {
    expect(
      isOrgAIConfig({
        providers: [{ provider: "openai", apiKey: "sk-test" }],
        overrideModels: fullOverrideModels,
      }),
    ).toBe(true);
  });

  test("normalizes legacy Google regional configs to global", () => {
    expect(
      normalizeOrgAIConfig({
        providers: [{ provider: "google", apiKey: "sk-test", region: "eu" }],
        overrideModels: fullOverrideModels,
        decision: null,
      }),
    ).toEqual({
      providers: [{ provider: "google", apiKey: "sk-test", region: "global" }],
      overrideModels: fullOverrideModels,
      decision: null,
    });
  });

  test("accepts Azure Foundry configs with validated deployments, never an empty list", () => {
    const withDeployments = (deployments: unknown[]) => ({
      providers: [
        {
          provider: "azure_foundry",
          apiKey: "azure-test",
          baseURL: "https://example.openai.azure.com/openai",
          deployments,
        },
      ],
      overrideModels: {
        chat: { provider: "azure_foundry", modelId: "chat-prod" },
      },
    });
    expect(isOrgAIConfig(withDeployments(["chat-prod"]))).toBe(true);
    expect(
      isOrgAIConfig(
        withDeployments([
          { name: "chat-prod", family: "openai" },
          {
            name: "claude-review",
            family: "anthropic",
            servedModel: "claude-opus-5-5",
          },
        ]),
      ),
    ).toBe(true);
    expect(isOrgAIConfig(withDeployments([]))).toBe(false);
    expect(
      isOrgAIConfig(
        withDeployments([{ name: "chat-prod", family: "mistral" }]),
      ),
    ).toBe(false);
    expect(isOrgAIConfig(withDeployments([{ name: "chat-prod" }]))).toBe(false);
  });

  // Saved before deployments were validated on save: still readable.
  test("accepts Azure Foundry org AI config with endpoint metadata", () => {
    expect(
      isOrgAIConfig({
        providers: [
          {
            provider: "azure_foundry",
            apiKey: "azure-test",
            baseURL: "https://example.openai.azure.com/openai",
            apiVersion: "2024-06-01",
          },
        ],
        overrideModels: {
          chat: { provider: "azure_foundry", modelId: "customer-chat" },
          fast: { provider: "azure_foundry", modelId: "customer-fast" },
          reasoning: {
            provider: "azure_foundry",
            modelId: "customer-reasoning",
          },
          pdf: { provider: "azure_foundry", modelId: "customer-pdf" },
        },
      }),
    ).toBe(true);
  });

  test("accepts Mistral org AI config", () => {
    expect(
      isOrgAIConfig({
        providers: [{ provider: "mistral", apiKey: "sk-test" }],
        overrideModels: {
          chat: { provider: "mistral", modelId: "mistral-large-latest" },
          fast: { provider: "mistral", modelId: "mistral-small-latest" },
          reasoning: {
            provider: "mistral",
            modelId: "magistral-medium-latest",
          },
          pdf: { provider: "mistral", modelId: "mistral-large-latest" },
        },
      }),
    ).toBe(true);
  });

  test("accepts Bedrock org AI config", () => {
    expect(
      isOrgAIConfig({
        providers: [{ provider: "bedrock", apiKey: "sk-test" }],
        overrideModels: {
          chat: { provider: "bedrock", modelId: "anthropic.claude-4-8-sonnet" },
          fast: { provider: "bedrock", modelId: "anthropic.claude-4-8-sonnet" },
          reasoning: {
            provider: "bedrock",
            modelId: "anthropic.claude-4-8-sonnet",
          },
          pdf: { provider: "bedrock", modelId: "anthropic.claude-4-8-sonnet" },
        },
      }),
    ).toBe(true);
  });

  test("accepts Hugging Face org AI config with endpoint metadata", () => {
    expect(
      isOrgAIConfig({
        providers: [
          {
            provider: "huggingface",
            apiKey: "hf-test",
            baseURL: "https://example.endpoints.huggingface.cloud/v1",
          },
        ],
        overrideModels: {
          chat: { provider: "huggingface", modelId: "customer-chat" },
          fast: { provider: "huggingface", modelId: "customer-fast" },
          reasoning: {
            provider: "huggingface",
            modelId: "customer-reasoning",
          },
          pdf: { provider: "huggingface", modelId: "customer-pdf" },
        },
      }),
    ).toBe(true);
  });

  test("rejects Azure Foundry configs without endpoint metadata", () => {
    expect(
      isOrgAIConfig({
        providers: [
          {
            provider: "azure_foundry",
            apiKey: "azure-test",
          },
        ],
        overrideModels: {
          chat: { provider: "azure_foundry", modelId: "customer-chat" },
          fast: { provider: "azure_foundry", modelId: "customer-fast" },
          reasoning: {
            provider: "azure_foundry",
            modelId: "customer-reasoning",
          },
          pdf: { provider: "azure_foundry", modelId: "customer-pdf" },
        },
      }),
    ).toBe(false);
  });

  test("rejects Hugging Face configs without endpoint metadata", () => {
    expect(
      isOrgAIConfig({
        providers: [
          {
            provider: "huggingface",
            apiKey: "hf-test",
          },
        ],
        overrideModels: {
          chat: { provider: "huggingface", modelId: "customer-chat" },
          fast: { provider: "huggingface", modelId: "customer-fast" },
          reasoning: {
            provider: "huggingface",
            modelId: "customer-reasoning",
          },
          pdf: { provider: "huggingface", modelId: "customer-pdf" },
        },
      }),
    ).toBe(false);
  });

  test("accepts sparse custom model overrides", () => {
    expect(
      isOrgAIConfig({
        providers: [{ provider: "openai", apiKey: "sk-test" }],
        overrideModels: {
          chat: { provider: "openai", modelId: "gpt-5.4" },
        },
      }),
    ).toBe(true);
  });

  test("rejects unknown model override roles", () => {
    expect(
      isOrgAIConfig({
        providers: [{ provider: "openai", apiKey: "sk-test" }],
        overrideModels: {
          ...fullOverrideModels,
          unknown: { provider: "openai", modelId: "gpt-5.4" },
        },
      }),
    ).toBe(false);
  });

  test("rejects configs missing providers", () => {
    expect(
      isOrgAIConfig({
        overrideModels: fullOverrideModels,
      }),
    ).toBe(false);
  });

  test("rejects configs with model selections missing provider context", () => {
    expect(
      isOrgAIConfig({
        providers: [{ provider: "openai", apiKey: "sk-test" }],
        overrideModels: { ...fullOverrideModels, chat: "gpt-5.4" },
      }),
    ).toBe(false);
  });

  test("rejects a decision model on an unknown provider", () => {
    expect(
      isOrgAIConfig({
        providers: [{ provider: "openai", apiKey: "sk-test" }],
        overrideModels: fullOverrideModels,
        decision: {
          provider: "some-other-vendor",
          apiKey: "ts-test",
          modelId: "model-1",
        },
      }),
    ).toBe(false);
  });

  test("rejects OpenAI-compatible org BYOK configs", () => {
    expect(
      isOrgAIConfig({
        providers: [
          {
            provider: "openai_compatible",
            apiKey: "sk-test",
          },
        ],
        overrideModels: {
          chat: { provider: "openai_compatible", modelId: "default" },
          fast: { provider: "openai_compatible", modelId: "default" },
          reasoning: { provider: "openai_compatible", modelId: "default" },
          pdf: { provider: "openai_compatible", modelId: "default" },
        },
      }),
    ).toBe(false);
  });
});

describe("decision model in the stored blob", () => {
  const organizationId = toSafeId<"organization">("org_decision_crypto_test");
  const providers = [
    { provider: "openai", apiKey: "sk-test" },
  ] satisfies OrgAIConfig["providers"];
  const overrideModels = {
    chat: { provider: "openai", modelId: "gpt-5.4" },
    fast: { provider: "openai", modelId: "gpt-5.4-mini" },
    reasoning: { provider: "openai", modelId: "gpt-5.4" },
    pdf: { provider: "openai", modelId: "gpt-5.4" },
  } satisfies OrgAIConfig["overrideModels"];

  test("a reader can load provider settings before switching writes", async () => {
    const key = "18".repeat(32);
    const writer = providerSettingsCipher({
      AI_CONFIG_ENCRYPTION_KEY: key,
      AI_CONFIG_WRITE_KEY: "provider",
    });
    const reader = providerSettingsCipher({
      AI_CONFIG_ENCRYPTION_KEY: key,
      AI_CONFIG_WRITE_KEY: "content",
    });
    const legacy = providerSettingsCipher({ AI_CONFIG_WRITE_KEY: "content" });
    const { ciphertext, iv } = await writer.encrypt(
      organizationId,
      JSON.stringify({ providers, overrideModels }),
    );
    const saved = await decryptAIConfig(
      organizationId,
      ciphertext,
      iv,
      reader.decrypt,
    );
    expect(saved.unwrap().providers).toEqual([
      { provider: "openai", apiKey: "sk-test", region: "global" },
    ]);
    const unavailable = await decryptAIConfig(
      organizationId,
      ciphertext,
      iv,
      legacy.decrypt,
    );
    expect(unavailable.isErr() && unavailable.error.reason).toBe("missing-key");
    const incomplete = await decryptAIConfig(
      organizationId,
      ciphertext,
      iv.subarray(0, 10),
      reader.decrypt,
    );
    expect(incomplete.isErr() && incomplete.error.reason).toBe(
      "decryption-failed",
    );
  });

  test("reads Azure deployments stored as bare names as OpenAI deployments", async () => {
    // Configs saved before deployments had a model family stored names only;
    // that path served only the Responses API.
    const { ciphertext, iv } = await encryptContent(
      organizationId,
      JSON.stringify({
        providers: [
          {
            provider: "azure_foundry",
            apiKey: "azure-test",
            baseURL: "https://example.openai.azure.com/openai",
            deployments: ["chat-prod", "fast-prod"],
          },
        ],
        overrideModels: {
          chat: { provider: "azure_foundry", modelId: "chat-prod" },
        },
      }),
    );

    const config = (
      await decryptAIConfig(organizationId, ciphertext, iv)
    ).unwrap();

    expect(config.providers).toEqual([
      {
        provider: "azure_foundry",
        apiKey: "azure-test",
        baseURL: "https://example.openai.azure.com/openai",
        deployments: [
          { name: "chat-prod", family: "openai" },
          { name: "fast-prod", family: "openai" },
        ],
      },
    ]);
  });

  test("reads a blob written before the decision model existed as none", async () => {
    const { ciphertext, iv } = await encryptContent(
      organizationId,
      JSON.stringify({ providers, overrideModels }),
    );

    const config = (
      await decryptAIConfig(organizationId, ciphertext, iv)
    ).unwrap();

    expect(config.decision).toBeNull();
  });

  test("round-trips OpenAI reuse and separate keys without changing endpoint selection", async () => {
    for (const region of ["eu", "global"] as const) {
      for (const apiKey of [undefined, "separate-key"]) {
        const decision = {
          provider: "openai",
          modelId: "gpt-6-luna",
          region,
          ...(apiKey ? { apiKey } : {}),
        } as const;
        const { ciphertext, iv } = await encryptAIConfig(organizationId, {
          providers,
          overrideModels,
          decision,
        });
        expect(
          (await decryptAIConfig(organizationId, ciphertext, iv)).unwrap()
            .decision,
        ).toEqual(decision);
      }
    }
  });

  test("round-trips a configured decision model", async () => {
    const decision = {
      provider: "typesafe",
      apiKey: "ts-secret-key",
      modelId: "jev-1.13",
    } as const;

    const { ciphertext, iv } = await encryptAIConfig(organizationId, {
      providers,
      overrideModels,
      decision,
    });
    const config = (
      await decryptAIConfig(organizationId, ciphertext, iv)
    ).unwrap();

    expect(config.decision).toEqual(decision);
  });
  test("round-trips an Anthropic workspace id alongside its key", async () => {
    const anthropicProviders = [
      {
        provider: "anthropic",
        apiKey: "sk-ant-usr-fixture",
        anthropicWorkspaceId: "wrk_fixture",
      },
    ] satisfies OrgAIConfig["providers"];
    const { ciphertext, iv } = await encryptAIConfig(organizationId, {
      providers: anthropicProviders,
      overrideModels,
      decision: null,
    });
    const config = (
      await decryptAIConfig(organizationId, ciphertext, iv)
    ).unwrap();
    expect(config.providers).toEqual([
      {
        provider: "anthropic",
        apiKey: "sk-ant-usr-fixture",
        anthropicWorkspaceId: "wrk_fixture",
        region: "global",
      },
    ]);
    expect(
      isOrgAIConfig({
        providers: [
          {
            provider: "openai",
            apiKey: "sk-fixture",
            anthropicWorkspaceId: "wrk_fixture",
          },
        ],
        overrideModels,
        decision: null,
      }),
    ).toBe(false);
  });
});

test("encrypted configuration schema accepts catalog defaults without custom overrides", () => {
  expect(
    isOrgAIConfig({
      providers: [{ provider: "openai", apiKey: "fixture-key" }],
      overrideModels: null,
      decision: null,
    }),
  ).toBe(true);
});

describe("the id of a stored key", () => {
  const key = { apiKey: "fixture-key", apiKeyId: "fixture-id" };
  const providers = [
    ...(["google", "openrouter", "openai", "bedrock", "mistral"] as const).map(
      (provider) => ({ ...key, provider, region: "global" as const }),
    ),
    { ...key, provider: "anthropic", region: "global" },
    {
      ...key,
      provider: "azure_foundry",
      baseURL: "https://example.openai.azure.com/openai",
      deployments: [{ name: "chat-prod", family: "openai" }],
    },
    {
      ...key,
      provider: "openai_compatible",
      baseURL: "https://models.example.com/v1",
      models: [
        {
          id: "local-chat",
          toolCalling: "supported",
          replyStart: "answer",
          contextWindowTokens: 32_768,
        },
      ],
    },
    {
      ...key,
      provider: "huggingface",
      baseURL: "https://endpoint.example.com/v1",
    },
  ] satisfies OrgAIConfig["providers"];
  const decisions = [
    { ...key, provider: "typesafe", modelId: "decision-model" },
    { ...key, provider: "openai", region: "eu", modelId: "gpt-6-luna" },
  ] satisfies OrgAIConfig["decision"][];

  test("is read with every provider and decision model", async () => {
    const organizationId = toSafeId<"organization">("org_stored_key_ids");
    for (const decision of decisions) {
      const config = { providers, overrideModels: null, decision };
      const { ciphertext, iv } = await encryptAIConfig(organizationId, config);
      expect(
        (await decryptAIConfig(organizationId, ciphertext, iv)).unwrap(),
      ).toEqual(config);
    }
  });

  test("opens no provider or decision model to another field", () => {
    for (const provider of providers) {
      expect(
        isOrgAIConfig({
          providers: [{ ...provider, keyId: "fixture-id" }],
          overrideModels: null,
          decision: null,
        }),
      ).toBe(false);
    }
    for (const decision of decisions) {
      expect(
        isOrgAIConfig({
          providers,
          overrideModels: null,
          decision: { ...decision, keyId: "fixture-id" },
        }),
      ).toBe(false);
    }
  });
});

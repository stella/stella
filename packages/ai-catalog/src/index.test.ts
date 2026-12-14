import { describe, expect, test } from "bun:test";

import {
  getModelBenchmarkMeasurements,
  getModelUnratedReason,
} from "./benchmarks";
import type { ReasoningEffort } from "./index";
import {
  ANTHROPIC_ADAPTIVE_THINKING_MODELS,
  BYOK_DEFAULT_MODELS,
  BYOK_DOCUMENT_INPUT_MODEL_OPTIONS,
  BYOK_MODEL_OPTIONS,
  CHAT_PDF_ATTACHMENT_MODEL_OPTIONS,
  CONTEXT_WINDOW_TOKENS,
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  getContextWindowTokens,
  getModelDisplayMetadata,
  getModelImageInputCapability,
  getModelRate,
  getModelReasoningEfforts,
  getOutputTokenLimit,
  isBYOKModelRoleSupported,
  isBYOKProviderRoleSupported,
  isChatPdfAttachmentModelSupported,
  MODEL_DEFAULT_REASONING_EFFORTS,
  MODEL_OUTPUT_TOKEN_LIMITS,
  MODEL_OVERRIDE_GROUP_TASK,
  MODEL_OVERRIDE_GROUPS,
  MODEL_RATES,
  MODEL_REASONING_EFFORTS,
  MODEL_TEMPERATURE_POLICIES,
  normalizeModelCatalogId,
  REASONING_EFFORTS,
  RECOMMENDED_CHAT_MODELS,
  resolveCurrentBYOKModelId,
  resolveDefaultModel,
  resolveReasoningEffort,
  resolveWorkingBYOKModelForTask,
  RETIRED_BYOK_MODEL_SUCCESSORS,
  shouldEmitTemperature,
  supportsStreamingToolUse,
  TANSTACK_AI_PROVIDERS,
} from "./index";
import { resolveModelRate } from "./model-rate";

const FLOATING_GOOGLE_MODEL_POINTERS = [
  "gemini-flash-latest",
  "gemini-flash-lite-latest",
] as const;

const DIRECT_GPT_56_MODEL_IDS = [
  "gpt-5.6",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
] as const;

const DIRECT_GPT_56_DISPLAY_NAMES = {
  "gpt-5.6": "GPT-5.6 Sol",
  "gpt-5.6-terra": "GPT-5.6 Terra",
  "gpt-5.6-luna": "GPT-5.6 Luna",
} as const satisfies Record<(typeof DIRECT_GPT_56_MODEL_IDS)[number], string>;
const OPENROUTER_GPT_56_MODEL_IDS = [
  "openai/gpt-5.6-sol",
  "openai/gpt-5.6-terra",
  "openai/gpt-5.6-luna",
] as const;

describe("GPT-6.3 Astra", () => {
  test("recommends the current Astra and Sol products", () => {
    const recommended = RECOMMENDED_CHAT_MODELS.map(
      (modelId) => getModelDisplayMetadata(modelId)?.displayName,
    );
    expect(recommended).toContain("GPT-6.3 Astra");
    expect(recommended).toContain("GPT-6.2 Sol");
  });

  test.each([
    ["openai", "gpt-6.3-astra", "gpt-6.2-astra"],
    ["openrouter", "openai/gpt-6.3-astra", "openai/gpt-6.2-astra"],
  ] as const)(
    "%s offers GPT-6.3 Astra alongside its selectable predecessor",
    (provider, modelId, predecessor) => {
      expect(BYOK_MODEL_OPTIONS[provider]).toContain(modelId);
      expect(BYOK_MODEL_OPTIONS[provider]).toContain(predecessor);
      expect(getModelDisplayMetadata(predecessor)?.supersededBy).toBe(modelId);
      expect(getModelDisplayMetadata(modelId)).toEqual({
        displayName: "GPT-6.3 Astra",
        iconProvider: "openai",
      });
      expect(BYOK_DOCUMENT_INPUT_MODEL_OPTIONS[provider]).toContain(modelId);
      expect(getModelImageInputCapability({ provider, modelId })).toBe(
        "supported",
      );
      expect(supportsStreamingToolUse(modelId)).toBe(true);
      expect(shouldEmitTemperature(modelId)).toBe(false);
      expect(getContextWindowTokens(modelId)).toBe(922_000);
      expect(getOutputTokenLimit(modelId)).toBe(128_000);
      expect(getModelReasoningEfforts(modelId)).toEqual([
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
      ]);
      expect(getModelRate(modelId)).toEqual({
        kind: "input-token-tiered",
        inputTokenThreshold: 272_000,
        standard: {
          inputPerMTok: 800_000,
          outputPerMTok: 4_000_000,
          cachedInputPerMTok: 40_000,
          cachedWriteInputPerMTok: 1_000_000,
        },
        aboveThreshold: {
          inputPerMTok: 1_600_000,
          outputPerMTok: 6_000_000,
          cachedInputPerMTok: 80_000,
          cachedWriteInputPerMTok: 2_000_000,
        },
      });
    },
  );
});

describe("Claude Haiku 5.5 routes", () => {
  const routes = [
    { provider: "anthropic", modelId: "claude-haiku-5-5" },
    { provider: "bedrock", modelId: "us.anthropic.claude-haiku-5-5" },
    { provider: "openrouter", modelId: "anthropic/claude-haiku-5.5" },
  ] as const;

  test.each(routes)(
    "$provider offers the model with complete request and display metadata",
    ({ provider, modelId }) => {
      expect(BYOK_MODEL_OPTIONS[provider]).toContain(modelId);
      expect(getModelDisplayMetadata(modelId)).toEqual({
        displayName: "Claude Haiku 5.5",
        iconProvider: "anthropic",
      });
      for (const role of MODEL_OVERRIDE_GROUPS) {
        expect(isBYOKModelRoleSupported({ provider, modelId, role })).toBe(
          true,
        );
      }
      expect(getModelImageInputCapability({ provider, modelId })).toBe(
        "supported",
      );
      expect(supportsStreamingToolUse(modelId)).toBe(true);
      expect(shouldEmitTemperature(modelId)).toBe(false);
      expect(getContextWindowTokens(modelId)).toBe(1_000_000);
      expect(getOutputTokenLimit(modelId)).toBe(128_000);
      expect(getModelReasoningEfforts(modelId)).toEqual([
        "none",
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
      ]);
      expect(getModelBenchmarkMeasurements(modelId)).toEqual([]);
      expect(getModelUnratedReason(modelId)).toBe("too_new");
    },
  );

  test("uses adaptive thinking and normalizes the aggregator rate identity", () => {
    expect(ANTHROPIC_ADAPTIVE_THINKING_MODELS).toContain("claude-haiku-5-5");
    expect(normalizeModelCatalogId("claude-haiku-5.5")).toBe(
      "claude-haiku-5-5",
    );
    expect(getModelRate("anthropic/claude-haiku-5.5")).toBe(
      getModelRate("claude-haiku-5-5"),
    );
    expect(MODEL_DEFAULT_REASONING_EFFORTS["anthropic/claude-haiku-5.5"]).toBe(
      "medium",
    );
  });

  test.each(routes)(
    "$provider charges the upstream long-context rate only above its boundary",
    ({ provider, modelId }) => {
      const rate = getModelRate(modelId);
      expect(rate?.kind).toBe("input-token-tiered");
      if (rate === undefined) {
        throw new Error(`Missing rate for ${modelId}`);
      }
      const input = provider === "bedrock" ? 11_000 : 10_000;
      const output = provider === "bedrock" ? 55_000 : 50_000;
      expect(resolveModelRate(rate, 100_000)).toMatchObject({
        inputPerMTok: input,
        outputPerMTok: output,
      });
      expect(resolveModelRate(rate, 100_001)).toMatchObject({
        inputPerMTok: input * 5,
        outputPerMTok: output * 5,
      });
    },
  );
});

describe("output token limits", () => {
  test("covers every offered model with a positive limit", () => {
    for (const provider of TANSTACK_AI_PROVIDERS) {
      for (const modelId of BYOK_MODEL_OPTIONS[provider]) {
        expect(getOutputTokenLimit(modelId)).toBe(
          MODEL_OUTPUT_TOKEN_LIMITS[modelId],
        );
        expect(MODEL_OUTPUT_TOKEN_LIMITS[modelId]).toBeGreaterThan(0);
      }
    }
  });

  test("resolves an alias to its target", () => {
    expect(getOutputTokenLimit("gpt-5.6-sol")).toBe(
      getOutputTokenLimit("gpt-5.6"),
    );
    expect(getOutputTokenLimit("gpt-5.6")).toBeGreaterThan(0);
  });

  test("knows no limit for an id the catalog does not list", () => {
    expect(getOutputTokenLimit("a-model-no-catalog-lists")).toBeUndefined();
  });
});

describe("direct OpenAI GPT-5.6 family", () => {
  test("exposes every tier with complete catalog metadata", () => {
    expect(
      BYOK_MODEL_OPTIONS.openai.filter((modelId) =>
        modelId.startsWith("gpt-5.6"),
      ),
    ).toEqual([...DIRECT_GPT_56_MODEL_IDS]);

    for (const modelId of DIRECT_GPT_56_MODEL_IDS) {
      const displayName = DIRECT_GPT_56_DISPLAY_NAMES[modelId];
      expect(getModelDisplayMetadata(modelId)).toMatchObject({
        displayName,
        iconProvider: "openai",
      });
      expect(BYOK_DOCUMENT_INPUT_MODEL_OPTIONS.openai).toContain(modelId);
      expect(MODEL_REASONING_EFFORTS[modelId]).toEqual([
        "none",
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
      ]);
      expect(MODEL_DEFAULT_REASONING_EFFORTS[modelId]).toBeNull();
      expect(MODEL_TEMPERATURE_POLICIES[modelId]).toBe("omit");
      expect(getModelRate(modelId)).toBeDefined();
      expect(getContextWindowTokens(modelId)).toBe(922_000);
    }

    // OpenAI documents gpt-5.6 as an alias for Sol; both forms must resolve
    // to the same executable metadata while the picker shows the product name.
    expect(getModelDisplayMetadata("gpt-5.6-sol")).toEqual({
      displayName: "GPT-5.6 Sol",
      iconProvider: "openai",
      supersededBy: "gpt-6.2-sol",
    });
    expect(getModelRate("gpt-5.6-sol")).toBe(getModelRate("gpt-5.6"));
    expect(getContextWindowTokens("gpt-5.6-sol")).toBe(
      getContextWindowTokens("gpt-5.6"),
    );
  });

  test("exposes the complete family through OpenRouter", () => {
    expect(
      BYOK_MODEL_OPTIONS.openrouter.filter((modelId) =>
        modelId.startsWith("openai/gpt-5.6"),
      ),
    ).toEqual([...OPENROUTER_GPT_56_MODEL_IDS]);

    for (const [index, modelId] of OPENROUTER_GPT_56_MODEL_IDS.entries()) {
      const directModelId = DIRECT_GPT_56_MODEL_IDS[index];
      if (directModelId === undefined) {
        throw new Error("GPT-5.6 provider family is not aligned");
      }
      // Successors differ by route; the product the picker shows does not.
      expect(getModelDisplayMetadata(modelId)).toMatchObject({
        displayName: getModelDisplayMetadata(directModelId)?.displayName,
        iconProvider: getModelDisplayMetadata(directModelId)?.iconProvider,
      });
      expect(getModelRate(modelId)).toBe(getModelRate(directModelId));
      expect(getContextWindowTokens(modelId)).toBe(
        getContextWindowTokens(directModelId),
      );
      expect(getModelReasoningEfforts(modelId)).toEqual(
        getModelReasoningEfforts(directModelId),
      );
      expect(shouldEmitTemperature(modelId)).toBe(
        shouldEmitTemperature(directModelId),
      );
    }
  });
});

describe("BYOK provider role support", () => {
  test("does not route PDF flows through Mistral document-unsupported models", () => {
    expect(
      isBYOKProviderRoleSupported({ provider: "mistral", role: "chat" }),
    ).toBe(true);
    expect(
      isBYOKProviderRoleSupported({ provider: "mistral", role: "pdf" }),
    ).toBe(false);
  });

  test("PDF chat attachments accept a superset that adds Mistral vision models", () => {
    // Distinct from the pdf ROLE: this set only answers whether a PDF chat
    // attachment survives the adapter. Mistral is intentionally absent from
    // the pdf role above but its vision models accept PDF chat attachments, so
    // the chat-attachment set is a strict superset for Mistral and identical
    // elsewhere.
    for (const provider of TANSTACK_AI_PROVIDERS) {
      const roleModels: readonly string[] =
        BYOK_DOCUMENT_INPUT_MODEL_OPTIONS[provider];
      const attachmentModels: readonly string[] =
        CHAT_PDF_ATTACHMENT_MODEL_OPTIONS[provider];
      for (const modelId of roleModels) {
        expect(attachmentModels).toContain(modelId);
      }
    }
    expect(
      isChatPdfAttachmentModelSupported({
        provider: "mistral",
        modelId: "mistral-large-4",
      }),
    ).toBe(true);
    expect(
      isChatPdfAttachmentModelSupported({
        provider: "mistral",
        modelId: "mistral-large-latest",
      }),
    ).toBe(false);
  });

  test("does not route PDF flows through Bedrock text-only models", () => {
    expect(
      isBYOKModelRoleSupported({
        provider: "bedrock",
        modelId: "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
        role: "pdf",
      }),
    ).toBe(true);
    expect(
      isBYOKModelRoleSupported({
        provider: "bedrock",
        modelId: "us.amazon.nova-pro-v1:0",
        role: "pdf",
      }),
    ).toBe(true);
    expect(
      isBYOKModelRoleSupported({
        provider: "bedrock",
        modelId: "openai.gpt-oss-120b-1:0",
        role: "pdf",
      }),
    ).toBe(false);
  });
});

describe("anthropic adaptive thinking", () => {
  // The reasoning role enables adaptive thinking; newer Claude models
  // reject the legacy budget form, so the reasoning default — and any
  // offered Claude model selected for reasoning — must be in the
  // adaptive set or it 400s at call time.
  const isAdaptive = (modelId: string): boolean =>
    ANTHROPIC_ADAPTIVE_THINKING_MODELS.some((m) => modelId.includes(m));

  test("the anthropic reasoning default supports adaptive thinking", () => {
    expect(isAdaptive(BYOK_DEFAULT_MODELS.anthropic.reasoning.modelId)).toBe(
      true,
    );
  });

  test("every adaptive model is actually offered to users", () => {
    for (const model of ANTHROPIC_ADAPTIVE_THINKING_MODELS) {
      expect(
        BYOK_MODEL_OPTIONS.anthropic.some((offered) => offered.includes(model)),
      ).toBe(true);
    }
  });
});

describe("RETIRED_BYOK_MODEL_SUCCESSORS", () => {
  const retirements = [
    {
      provider: "google",
      retired: "gemini-4-argon",
      successor: "gemini-4-hydrogen",
    },
    {
      provider: "google",
      retired: "gemini-3.7-flash",
      successor: "gemini-3.8-flash",
    },
    {
      provider: "google",
      retired: "gemini-3.5-flash",
      successor: "gemini-3.8-flash",
    },
    {
      provider: "google",
      retired: "gemini-3.1-flash-lite",
      successor: "gemini-3.5-flash-lite",
    },
    {
      provider: "openrouter",
      retired: "google/gemini-4-argon",
      successor: "google/gemini-4-hydrogen",
    },
    {
      provider: "openrouter",
      retired: "google/gemini-3.7-flash",
      successor: "google/gemini-3.8-flash",
    },
    {
      provider: "openrouter",
      retired: "google/gemini-3.5-flash",
      successor: "google/gemini-3.8-flash",
    },
    {
      provider: "openrouter",
      retired: "google/gemini-3.1-flash-lite",
      successor: "google/gemini-3.5-flash-lite",
    },
    { provider: "openai", retired: "gpt-5.4-nano", successor: "gpt-5.4-mini" },
    {
      provider: "mistral",
      retired: "mistral-medium-latest",
      successor: "mistral-large-4",
    },
  ] as const;

  test.each(retirements)(
    "$provider $retired reads as $successor",
    ({ provider, retired, successor }) => {
      expect(resolveCurrentBYOKModelId({ provider, modelId: retired })).toBe(
        successor,
      );
      expect(
        resolveWorkingBYOKModelForTask({
          provider,
          modelId: retired,
          task: "chat",
        }),
      ).toBe(successor);
    },
  );

  test("lists exactly the reviewed retirements", () => {
    const listed = TANSTACK_AI_PROVIDERS.flatMap((provider) =>
      Object.entries(RETIRED_BYOK_MODEL_SUCCESSORS[provider]).map(
        ([retired, successor]) => ({ provider, retired, successor }),
      ),
    );
    expect(
      listed.toSorted((a, b) => a.retired.localeCompare(b.retired)),
    ).toEqual(
      retirements.toSorted((a, b) => a.retired.localeCompare(b.retired)),
    );
  });

  test("maps retired IDs that are not offered to successors that are", () => {
    for (const provider of TANSTACK_AI_PROVIDERS) {
      const offered: readonly string[] = BYOK_MODEL_OPTIONS[provider];
      for (const [retired, successor] of Object.entries(
        RETIRED_BYOK_MODEL_SUCCESSORS[provider],
      )) {
        expect(offered, `${provider}:${retired}`).not.toContain(retired);
        expect(offered, `${provider}:${retired}`).toContain(successor);
      }
    }
  });

  test("leaves offered, unknown, and other providers' IDs unchanged", () => {
    expect(
      resolveCurrentBYOKModelId({
        provider: "openai",
        modelId: "gpt-5.4-mini",
      }),
    ).toBe("gpt-5.4-mini");
    expect(
      resolveCurrentBYOKModelId({
        provider: "google",
        modelId: "gemini-3-flash-preview",
      }),
    ).toBe("gemini-3-flash-preview");
    // A retirement belongs to its provider: the same ID elsewhere is not it.
    expect(
      resolveCurrentBYOKModelId({
        provider: "openrouter",
        modelId: "gpt-5.4-nano",
      }),
    ).toBe("gpt-5.4-nano");
    expect(
      resolveCurrentBYOKModelId({
        provider: "azure_foundry",
        modelId: "gpt-5.4-nano",
      }),
    ).toBe("gpt-5.4-nano");
    expect(
      resolveCurrentBYOKModelId({ provider: "google", modelId: "constructor" }),
    ).toBe("constructor");
  });

  test("a successor still meets the role's input constraint", () => {
    // GPT-5.4 Mini reads PDFs, so a retired PDF pick keeps its successor.
    expect(
      resolveWorkingBYOKModelForTask({
        provider: "openai",
        modelId: "gpt-5.4-nano",
        task: "pdf",
      }),
    ).toBe("gpt-5.4-mini");
    // Mistral serves no PDF role, successor or not.
    expect(
      resolveWorkingBYOKModelForTask({
        provider: "mistral",
        modelId: "mistral-medium-latest",
        task: "pdf",
      }),
    ).toBeNull();
  });
});

describe("resolveWorkingBYOKModelForTask", () => {
  test("keeps a still-offered model unchanged", () => {
    const modelId = BYOK_MODEL_OPTIONS.google[0];
    expect(
      resolveWorkingBYOKModelForTask({
        provider: "google",
        modelId,
        task: "chat",
      }),
    ).toBe(modelId);
  });

  test("heals a dropped model to the provider's per-role default", () => {
    // `gemini-3-flash-preview` was a prior-catalog id, no longer offered.
    expect(
      resolveWorkingBYOKModelForTask({
        provider: "google",
        modelId: "gemini-3-flash-preview",
        task: "reasoning",
      }),
    ).toBe(BYOK_DEFAULT_MODELS.google.reasoning.modelId);
  });

  test("heals a Bedrock model that cannot take tools on every role", () => {
    // DeepSeek R1 on Bedrock accepts no tool definitions, and every role
    // sends tools or structured output, so a stored selection moves to
    // the provider default instead of failing each request.
    for (const role of MODEL_OVERRIDE_GROUPS) {
      expect(
        resolveWorkingBYOKModelForTask({
          provider: "bedrock",
          modelId: "us.deepseek.r1-v1:0",
          task: MODEL_OVERRIDE_GROUP_TASK[role],
        }),
      ).toBe(BYOK_DEFAULT_MODELS.bedrock[role].modelId);
    }
  });

  test("heals a dropped model on the pdf role to a document-capable default", () => {
    const healed = resolveWorkingBYOKModelForTask({
      provider: "google",
      modelId: "gemini-3-flash-preview",
      task: "pdf",
    });
    expect(healed).toBe(BYOK_DEFAULT_MODELS.google.pdf.modelId);
    expect(BYOK_DOCUMENT_INPUT_MODEL_OPTIONS.google).toContain(
      BYOK_DEFAULT_MODELS.google.pdf.modelId,
    );
  });

  test("every BYOK provider-role entry matches capability and supported defaults are allowed", () => {
    for (const provider of TANSTACK_AI_PROVIDERS) {
      for (const role of MODEL_OVERRIDE_GROUPS) {
        const entry = BYOK_DEFAULT_MODELS[provider][role];
        const supported = isBYOKProviderRoleSupported({ provider, role });
        expect(entry.kind === "default").toBe(supported);
        if (entry.kind === "unsupported") {
          expect(
            resolveWorkingBYOKModelForTask({
              provider,
              modelId: "fixture-unsupported-model",
              task: MODEL_OVERRIDE_GROUP_TASK[role],
            }),
          ).toBeNull();
          expect(
            resolveDefaultModel({
              task: MODEL_OVERRIDE_GROUP_TASK[role],
              orgProviders: [provider],
            }),
          ).toBeNull();
          continue;
        }
        expect(entry.rationaleKey).toBe(
          `organization.aiConfig.defaultRationale.${role}`,
        );
        const offered: readonly string[] = BYOK_MODEL_OPTIONS[provider];
        expect(offered).toContain(entry.modelId);
        expect(
          isBYOKModelRoleSupported({ provider, modelId: entry.modelId, role }),
        ).toBe(true);
        expect(
          resolveWorkingBYOKModelForTask({
            provider,
            modelId: entry.modelId,
            task: MODEL_OVERRIDE_GROUP_TASK[role],
          }),
        ).toBe(entry.modelId);
      }
    }
  });

  test("returns null for mistral + pdf: no document-capable model exists", () => {
    // The TanStack Mistral adapter exposes no `document` input modality,
    // so not even the default can serve the pdf role. Same-provider
    // healing is impossible; the caller must leave the selection as-is.
    expect(BYOK_DOCUMENT_INPUT_MODEL_OPTIONS.mistral).toHaveLength(0);
    expect(
      resolveWorkingBYOKModelForTask({
        provider: "mistral",
        modelId: "mistral-large-latest",
        task: "pdf",
      }),
    ).toBeNull();
  });

  test("mistral non-pdf roles still heal on the same provider", () => {
    expect(
      resolveWorkingBYOKModelForTask({
        provider: "mistral",
        modelId: "some-retired-mistral-id",
        task: "chat",
      }),
    ).toBe(BYOK_DEFAULT_MODELS.mistral.chat.modelId);
  });
});

describe("MODEL_RATES economic ordering", () => {
  // `satisfies Record<..., ModelRate>` only proves the numeric fields
  // exist; it cannot prove their ordering. A transposed input/output, a
  // dropped zero, or a cache-read rate above the fresh-input rate mis-meters
  // every call for that model — silently over/under-charging the ledger.
  // The sourced-rate check validates against external catalogs, not these
  // internal economic invariants.
  for (const [modelId, rate] of Object.entries(MODEL_RATES)) {
    test(`${modelId}: prices preserve economic ordering`, () => {
      const amounts =
        rate.kind === "flat" ? [rate] : [rate.standard, rate.aboveThreshold];
      for (const amount of amounts) {
        expect(amount.inputPerMTok).toBeGreaterThan(0);
        expect(amount.outputPerMTok).toBeGreaterThanOrEqual(
          amount.inputPerMTok,
        );
        if ("cachedInputPerMTok" in amount) {
          // Zero is a published no-charge price, never a missing one.
          expect(amount.cachedInputPerMTok).toBeGreaterThanOrEqual(0);
          // Cache reads must never cost more than fresh input, or caching
          // becomes a price penalty (computeRawUsageMicroUnits assumes the
          // opposite).
          expect(amount.cachedInputPerMTok).toBeLessThanOrEqual(
            amount.inputPerMTok,
          );
        }
        // A priced cache write costs at least fresh input; a provider that
        // does not bill cache writes publishes exactly zero.
        // Typed as a price, not the generated literals: today's snapshot may
        // carry no zero yet, while the contract allows one.
        const cachedWrite: number | undefined =
          "cachedWriteInputPerMTok" in amount
            ? amount.cachedWriteInputPerMTok
            : undefined;
        if (cachedWrite !== undefined && cachedWrite !== 0) {
          expect(cachedWrite).toBeGreaterThanOrEqual(amount.inputPerMTok);
        }
        expect(Number.isFinite(amount.outputPerMTok)).toBe(true);
      }
      if (rate.kind === "input-token-tiered") {
        expect(rate.inputTokenThreshold).toBeGreaterThan(0);
        expect(Number.isInteger(rate.inputTokenThreshold)).toBe(true);
        expect(rate.aboveThreshold.inputPerMTok).toBeGreaterThanOrEqual(
          rate.standard.inputPerMTok,
        );
        expect(rate.aboveThreshold.outputPerMTok).toBeGreaterThanOrEqual(
          rate.standard.outputPerMTok,
        );
      }
    });
  }

  test("canonical provider aliases share one rate schedule", () => {
    expect(getModelRate("gpt-5.6-sol")).toBe(getModelRate("gpt-5.6"));
    expect(getModelRate("google/gemini-3.6-flash")).toBe(
      getModelRate("gemini-3.6-flash"),
    );
    expect(getModelRate("google/gemini-3.8-flash")).toBe(
      getModelRate("gemini-3.8-flash"),
    );
    for (const modelId of ["gpt-6-astra", "gpt-6-sol", "gpt-6-luna"]) {
      expect(getModelRate(modelId)).toBeDefined();
      expect(getModelRate(`openai/${modelId}`)).toBe(getModelRate(modelId));
    }
  });

  test("floating provider pointers do not inherit fixed-model metadata", () => {
    for (const modelId of FLOATING_GOOGLE_MODEL_POINTERS) {
      expect(getModelRate(modelId)).toBeUndefined();
      expect(getContextWindowTokens(modelId)).toBe(
        DEFAULT_CONTEXT_WINDOW_TOKENS,
      );
      expect(getModelReasoningEfforts(modelId)).toBeNull();
      expect(shouldEmitTemperature(modelId)).toBe(false);
    }
  });
});

describe("a retired model a deployment override can still select", () => {
  const retiredModelId = "us.deepseek.r1-v1:0";

  test("keeps its rate, context window, and streaming tool-use limit", () => {
    expect(getModelRate(retiredModelId)).toBeDefined();
    expect(getContextWindowTokens(retiredModelId)).toBe(128_000);
    expect(supportsStreamingToolUse(retiredModelId)).toBe(false);
  });
});

describe("CONTEXT_WINDOW_TOKENS", () => {
  test("windows are never below the conservative default", () => {
    for (const window of Object.values(CONTEXT_WINDOW_TOKENS)) {
      expect(window).toBeGreaterThanOrEqual(DEFAULT_CONTEXT_WINDOW_TOKENS);
    }
  });

  test("falls back to the default for unlisted model IDs", () => {
    expect(getContextWindowTokens("speakleash/Bielik-11B-v2.3-Instruct")).toBe(
      DEFAULT_CONTEXT_WINDOW_TOKENS,
    );
    expect(getContextWindowTokens("default")).toBe(
      DEFAULT_CONTEXT_WINDOW_TOKENS,
    );
  });

  test("canonical provider aliases share context metadata", () => {
    expect(getContextWindowTokens("gpt-5.6-sol")).toBe(
      getContextWindowTokens("gpt-5.6"),
    );
  });
});

describe("MODEL_REASONING_EFFORTS", () => {
  test("canonical provider aliases share reasoning metadata", () => {
    expect(getModelReasoningEfforts("gpt-5.6-sol")).toEqual(
      getModelReasoningEfforts("gpt-5.6"),
    );
  });
  test("declared effort lists are non-empty, deduplicated ladder values", () => {
    for (const [modelId, efforts] of Object.entries(MODEL_REASONING_EFFORTS)) {
      if (efforts === null) {
        continue;
      }
      expect(efforts.length, modelId).toBeGreaterThan(0);
      expect(new Set(efforts).size, modelId).toBe(efforts.length);
      for (const effort of efforts) {
        expect(REASONING_EFFORTS, `${modelId}: ${effort}`).toContain(effort);
      }
    }
  });
});

describe("MODEL_TEMPERATURE_POLICIES", () => {
  test("shouldEmitTemperature follows declared policy and denies unknown ids", () => {
    expect(shouldEmitTemperature("gemini-3.1-pro-preview")).toBe(true);
    expect(shouldEmitTemperature("gemini-3.6-flash")).toBe(false);
    expect(shouldEmitTemperature("google/gemini-3.6-flash")).toBe(false);
    expect(shouldEmitTemperature("gemini-3.5-flash-lite")).toBe(false);
    // Newest GPT-5 and Claude models reject sampling overrides.
    expect(shouldEmitTemperature("gpt-5.6")).toBe(false);
    expect(shouldEmitTemperature("openai/gpt-5.5")).toBe(false);
    expect(shouldEmitTemperature("claude-fable-5")).toBe(false);
    // Unknown ids: no positive evidence, no parameter.
    expect(shouldEmitTemperature("o3-mini")).toBe(false);
    expect(shouldEmitTemperature("some-env-override-model")).toBe(false);
    expect(shouldEmitTemperature("gpt-5.6-sol")).toBe(
      shouldEmitTemperature("gpt-5.6"),
    );
  });
});

describe("resolveReasoningEffort", () => {
  // Widen the branded return type so literal expectations typecheck.
  const resolve = (
    modelId: string,
    requested: ReasoningEffort,
  ): ReasoningEffort | null => resolveReasoningEffort({ modelId, requested });

  test("passes a supported effort through unchanged", () => {
    expect(resolve("openai/gpt-5.5", "none")).toBe("none");
    expect(resolve("google/gemini-3.5-flash-lite", "high")).toBe("high");
  });

  test("clamps a disabled-reasoning request on a reasoning-mandatory model to its weakest tier", () => {
    // The provider-502 class this table exists for: gemini-3.5-flash-lite
    // rejects effort "none" outright.
    expect(resolve("google/gemini-3.5-flash-lite", "none")).toBe("minimal");
    expect(resolve("gemini-3.1-pro-preview", "minimal")).toBe("low");
  });

  test("clamps a request above the model's ceiling down to it", () => {
    expect(resolve("google/gemini-3.1-pro-preview", "max")).toBe("high");
  });

  test("prefers the weaker side on equidistant ties", () => {
    // mistral-small-latest declares ["none", "high"]; "low" sits two
    // ladder steps from "none" and two from "high" — weaker side wins.
    expect(resolve("mistral-small-latest", "low")).toBe("none");
  });

  test("returns null for unknown models and models without an effort dial", () => {
    expect(resolve("some-env-override-model", "none")).toBeNull();
    expect(resolve("magistral-medium-latest", "high")).toBeNull();
    expect(resolve("claude-haiku-4-5-20251001", "low")).toBeNull();
  });
});

describe("supportsStreamingToolUse", () => {
  test("treats an uncatalogued id as tool-capable", () => {
    // Custom deployments and env overrides never reach the catalog;
    // withholding tools from them would silently strip the agent loop.
    expect(supportsStreamingToolUse("some-env-override-model")).toBe(true);
  });

  test("reads through a catalog id alias", () => {
    expect(supportsStreamingToolUse("claude-opus-4.8")).toBe(
      supportsStreamingToolUse("claude-opus-4-8"),
    );
  });

  test("every per-role default supports streaming tool use", () => {
    // The chat agent loop always carries tools, so a default that cannot
    // stream them would break that provider's chat outright.
    for (const provider of TANSTACK_AI_PROVIDERS) {
      for (const role of MODEL_OVERRIDE_GROUPS) {
        const entry = BYOK_DEFAULT_MODELS[provider][role];
        if (entry.kind === "unsupported") {
          continue;
        }
        expect(supportsStreamingToolUse(entry.modelId)).toBe(true);
      }
    }
  });
});

test("unrecognized model IDs survive normalization unchanged", () => {
  for (const modelId of [
    "unlisted-model",
    ...Object.getOwnPropertyNames(Object.prototype),
  ]) {
    expect(normalizeModelCatalogId(modelId)).toBe(modelId);
  }
});

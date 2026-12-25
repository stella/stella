import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { DECISION_MODEL_PROVIDERS } from "@stll/ai-catalog";
import { assertProperty } from "@stll/property-testing";

import {
  AZURE_MAX_DEPLOYMENTS,
  azureDeploymentNameIssue,
  createDecisionModelState,
  createProviderCredentialDraft,
  DECISION_PROVIDER_KEYS,
  decisionModelDraft,
  decodeModelSelection,
  encodeModelSelection,
  getAvailableModelOptions,
  getModelOptionsForRole,
  getNextAvailableProvider,
  getProviderValues,
  getRolePickerRows,
  hasProviderCredentialChanges,
  hasUsableDecisionModel,
  hasUsableProviderDrafts,
  haveSameRoleModelSelections,
  isKnownModelSelection,
  isKnownModelSelectionForRole,
  isProviderRoleSupported,
  isStoredProviderDraft,
  missingRequiredRolePicks,
  OPENAI_COMPATIBLE_MODEL_LIMIT,
  openAICompatibleModelIdIssue,
  projectDefaultRoleModels,
  projectProviderDefaultRoleModels,
  PROVIDER_KEYS,
  providerDraftsFromStoredProviders,
  rebaseAIConfigDrafts,
  retainRoleOverridesForProviders,
  ROLE_KEYS,
  roleModelsFromOverrideModels,
  roleOverridesFromStoredModels,
  rolesRequiringPick,
  serializeDecisionModel,
  serializeOverrideModels,
  serializeProviderDrafts,
  serializeRoleOverrides,
} from "@/components/ai-config-role-models.logic";
import type {
  AzureFoundryProviderDraft,
  CatalogProviderValue,
  OpenAICompatibleProviderDraft,
  ProviderCredentialDraft,
  RoleModelSelections,
  StoredDecisionModel,
  StoredProviderConfig,
} from "@/components/ai-config-role-models.logic";

const sources = (...providers: CatalogProviderValue[]) =>
  providers.map((provider) => ({ provider }));

const GOOGLE_DEFAULTS = {
  chat: { provider: "google", modelId: "gemini-3.8-flash" },
  fast: { provider: "google", modelId: "gemini-3.8-flash" },
  reasoning: { provider: "google", modelId: "gemini-3.8-flash" },
  pdf: { provider: "google", modelId: "gemini-3.8-flash" },
  browse: { provider: "google", modelId: "gemini-3.8-flash" },
} satisfies RoleModelSelections;
const ANTHROPIC_DEFAULTS = {
  chat: { provider: "anthropic", modelId: "claude-opus-5-5" },
  fast: { provider: "anthropic", modelId: "claude-sonnet-5-6" },
  reasoning: { provider: "anthropic", modelId: "claude-opus-5-5" },
  pdf: { provider: "anthropic", modelId: "claude-opus-5-5" },
  browse: { provider: "anthropic", modelId: "claude-sonnet-5-6" },
} satisfies RoleModelSelections;
const OPENAI_DEFAULTS = {
  chat: { provider: "openai", modelId: "gpt-6-sol" },
  fast: { provider: "openai", modelId: "gpt-6-luna" },
  reasoning: { provider: "openai", modelId: "gpt-6-sol" },
  pdf: { provider: "openai", modelId: "gpt-6-sol" },
  browse: { provider: "openai", modelId: "gpt-6-luna" },
} satisfies RoleModelSelections;
const OPENROUTER_DEFAULTS = {
  chat: { provider: "openrouter", modelId: "openai/gpt-6-sol" },
  fast: { provider: "openrouter", modelId: "anthropic/claude-sonnet-5.6" },
  reasoning: { provider: "openrouter", modelId: "openai/gpt-6-sol" },
  pdf: { provider: "openrouter", modelId: "openai/gpt-6-sol" },
  browse: { provider: "openrouter", modelId: "anthropic/claude-sonnet-5.6" },
} satisfies RoleModelSelections;
const MISTRAL_DEFAULTS = {
  chat: { provider: "mistral", modelId: "mistral-large-4" },
  fast: { provider: "mistral", modelId: "mistral-small-latest" },
  reasoning: { provider: "mistral", modelId: "mistral-large-4" },
  pdf: null,
  browse: { provider: "mistral", modelId: "mistral-small-latest" },
} satisfies RoleModelSelections;

describe("BYOK provider and model configuration", () => {
  test("preserves stored provider settings for editing without exposing keys", () => {
    expect(
      providerDraftsFromStoredProviders([
        {
          provider: "google",
          apiKeyMasked: "AIza****",
          region: "eu",
        },
        {
          provider: "openai",
          apiKeyMasked: "sk-proj****",
          region: "eu",
        },
      ]),
    ).toEqual([
      {
        provider: "google",
        apiKey: "",
        apiKeyMasked: "AIza****",
        region: "eu",
        replacingKey: false,
      },
      {
        provider: "openai",
        apiKey: "",
        apiKeyMasked: "sk-proj****",
        region: "eu",
        replacingKey: false,
      },
    ]);
  });

  test("ignores stored providers the settings do not offer", () => {
    expect(
      providerDraftsFromStoredProviders([
        {
          provider: "huggingface",
          apiKeyMasked: "hf_****",
          endpoint: "https://example.invalid/v1",
        },
      ]),
    ).toEqual([createProviderCredentialDraft()]);
  });

  test("builds model options from the union of configured providers", () => {
    expect(
      getAvailableModelOptions(sources("anthropic", "openai", "openrouter")),
    ).toContainEqual({
      provider: "anthropic",
      modelId: "claude-sonnet-5",
      value: "anthropic::claude-sonnet-5",
    });
    expect(
      getAvailableModelOptions(sources("anthropic", "openai", "openrouter")),
    ).toContainEqual({
      provider: "openai",
      modelId: "gpt-5.6",
      value: "openai::gpt-5.6",
    });
    expect(
      getAvailableModelOptions(sources("anthropic", "openai", "openrouter")),
    ).toContainEqual({
      provider: "openrouter",
      modelId: "google/gemini-3.6-flash",
      value: "openrouter::google/gemini-3.6-flash",
    });
  });

  test("limits suggestions to current model families", () => {
    const modelOptions = getAvailableModelOptions(
      sources("anthropic", "google", "openai"),
    );

    expect(modelOptions).toContainEqual({
      provider: "anthropic",
      modelId: "claude-sonnet-5",
      value: "anthropic::claude-sonnet-5",
    });
    expect(modelOptions).toContainEqual({
      provider: "google",
      modelId: "gemini-3.8-flash",
      value: "google::gemini-3.8-flash",
    });
    expect(modelOptions).toContainEqual({
      provider: "openai",
      modelId: "gpt-5.6",
      value: "openai::gpt-5.6",
    });
    expect(modelOptions).not.toContainEqual({
      provider: "anthropic",
      modelId: "claude-2",
      value: "anthropic::claude-2",
    });
    expect(modelOptions).not.toContainEqual({
      provider: "google",
      modelId: "gemini-2.5-pro",
      value: "google::gemini-2.5-pro",
    });
    expect(modelOptions).not.toContainEqual({
      provider: "openai",
      modelId: "gpt-4o",
      value: "openai::gpt-4o",
    });
  });

  test("serializes every role as a provider-qualified model selection", () => {
    const roleModels: RoleModelSelections = {
      ...ANTHROPIC_DEFAULTS,
      fast: { provider: "openai", modelId: "gpt-5.4-mini" },
    };

    expect(
      serializeOverrideModels({
        providers: sources("anthropic", "openai"),
        roleModels,
      }),
    ).toEqual({
      chat: { provider: "anthropic", modelId: "claude-opus-5-5" },
      fast: { provider: "openai", modelId: "gpt-5.4-mini" },
      reasoning: { provider: "anthropic", modelId: "claude-opus-5-5" },
      pdf: { provider: "anthropic", modelId: "claude-opus-5-5" },
      browse: { provider: "anthropic", modelId: "claude-sonnet-5-6" },
    });
  });

  test("blocks Mistral PDF selections", () => {
    const roleModels: RoleModelSelections = {
      ...MISTRAL_DEFAULTS,
      pdf: { provider: "mistral", modelId: "mistral-large-latest" },
    };

    expect(isProviderRoleSupported("mistral", "chat")).toBe(true);
    expect(isProviderRoleSupported("mistral", "pdf")).toBe(false);
    expect(
      getModelOptionsForRole({ source: { provider: "mistral" }, role: "pdf" }),
    ).toEqual([]);
    expect(
      isKnownModelSelectionForRole({
        role: "pdf",
        selection: { provider: "mistral", modelId: "mistral-large-latest" },
        providers: sources("mistral"),
      }),
    ).toBe(false);
    expect(
      serializeOverrideModels({
        providers: sources("mistral"),
        roleModels,
      }),
    ).toBeNull();
  });

  test("blocks serialization when a role is missing a model", () => {
    expect(
      serializeOverrideModels({
        providers: sources("openai"),
        roleModels: {
          ...OPENAI_DEFAULTS,
          pdf: null,
        },
      }),
    ).toBeNull();
  });

  test("allows configured providers that are not assigned to a role", () => {
    expect(
      serializeOverrideModels({
        providers: sources("openai", "anthropic"),
        roleModels: OPENAI_DEFAULTS,
      }),
    ).toEqual({
      chat: { provider: "openai", modelId: "gpt-6-sol" },
      fast: { provider: "openai", modelId: "gpt-6-luna" },
      reasoning: { provider: "openai", modelId: "gpt-6-sol" },
      pdf: { provider: "openai", modelId: "gpt-6-sol" },
      browse: { provider: "openai", modelId: "gpt-6-luna" },
    });
  });

  test("uses server defaults independently of provider order and preserves explicit selections", () => {
    expect(
      roleModelsFromOverrideModels({
        providers: sources("anthropic", "google"),
        defaultModels: GOOGLE_DEFAULTS,
        overrideModels: {
          fast: { provider: "anthropic", modelId: "claude-opus-5-5" },
        },
      }),
    ).toEqual({
      ...GOOGLE_DEFAULTS,
      fast: { provider: "anthropic", modelId: "claude-opus-5-5" },
      // Unset browsing follows the fast pick.
      browse: { provider: "anthropic", modelId: "claude-opus-5-5" },
    });
    expect(GOOGLE_DEFAULTS.fast.provider).toBe("google");
  });

  test("projects custom API providers as unavailable in the settings picker", () => {
    expect(
      projectDefaultRoleModels({
        ...GOOGLE_DEFAULTS,
        fast: { provider: "huggingface", modelId: "fixture-custom-model" },
      }),
    ).toEqual({ ...GOOGLE_DEFAULTS, fast: null });
    expect(
      projectProviderDefaultRoleModels([
        {
          provider: "huggingface",
          defaultModels: {
            ...GOOGLE_DEFAULTS,
            fast: { provider: "huggingface", modelId: "fixture-custom-model" },
          },
        },
        { provider: "google", defaultModels: GOOGLE_DEFAULTS },
      ]),
    ).toEqual([{ provider: "google", defaultModels: GOOGLE_DEFAULTS }]);
  });

  test("normalizes stored role selections into picker state, browsing on the chosen fast model", () => {
    // The fixture's fast pick differs from the default the browse row
    // would otherwise show.
    expect(ANTHROPIC_DEFAULTS.browse).not.toEqual({
      provider: "openai",
      modelId: "gpt-5.4-mini",
    });
    expect(
      roleModelsFromOverrideModels({
        providers: sources("anthropic", "openai"),
        defaultModels: ANTHROPIC_DEFAULTS,
        overrideModels: {
          chat: { provider: "anthropic", modelId: "claude-opus-4-5" },
          fast: { provider: "openai", modelId: "gpt-5.4-mini" },
        },
      }),
    ).toEqual({
      chat: { provider: "anthropic", modelId: "claude-opus-4-5" },
      fast: { provider: "openai", modelId: "gpt-5.4-mini" },
      reasoning: { provider: "anthropic", modelId: "claude-opus-5-5" },
      pdf: { provider: "anthropic", modelId: "claude-opus-5-5" },
      browse: { provider: "openai", modelId: "gpt-5.4-mini" },
    });
  });

  test("shows a retired stored model as its successor", () => {
    const overrideModels = {
      chat: { provider: "google", modelId: "gemini-3.7-flash" },
      fast: { provider: "openai", modelId: "gpt-5.4-nano" },
    } as const;
    const successors = {
      chat: { provider: "google", modelId: "gemini-3.8-flash" },
      fast: { provider: "openai", modelId: "gpt-5.4-mini" },
    } as const;
    expect(
      roleModelsFromOverrideModels({
        providers: sources("anthropic", "google", "openai"),
        defaultModels: ANTHROPIC_DEFAULTS,
        overrideModels,
      }),
    ).toMatchObject({ ...successors, browse: successors.fast });
    expect(
      roleOverridesFromStoredModels({
        providers: sources("anthropic", "google", "openai"),
        overrideModels,
      }),
    ).toEqual(successors);
  });

  test("keeps a browsing model the admin picked", () => {
    expect(
      roleModelsFromOverrideModels({
        providers: sources("anthropic", "openai"),
        defaultModels: ANTHROPIC_DEFAULTS,
        overrideModels: {
          fast: { provider: "openai", modelId: "gpt-5.4-mini" },
          browse: { provider: "anthropic", modelId: "claude-opus-5-5" },
        },
      }).browse,
    ).toEqual({ provider: "anthropic", modelId: "claude-opus-5-5" });
  });

  test("encodes OpenRouter model values without breaking model IDs that contain slashes", () => {
    const selection = {
      provider: "openrouter" as const,
      modelId: "anthropic/claude-opus-4.8",
    };

    expect(decodeModelSelection(encodeModelSelection(selection))).toEqual(
      selection,
    );
  });

  test("validates provider drafts before enabling save", () => {
    expect(
      hasUsableProviderDrafts([
        {
          ...createProviderCredentialDraft("openrouter"),
        },
      ]),
    ).toBe(false);
    expect(
      hasUsableProviderDrafts([
        {
          ...createProviderCredentialDraft("openrouter"),
          apiKey: "test-openrouter-provider-key",
        },
      ]),
    ).toBe(true);
  });

  test("serializes TanStack provider drafts for save payloads", () => {
    expect(
      serializeProviderDrafts([
        {
          ...createProviderCredentialDraft("openai"),
          apiKeyMasked: "sk-proj****",
          replacingKey: false,
        },
      ]),
    ).toEqual([
      {
        provider: "openai",
        region: "global",
      },
    ]);
  });

  test("serializes trimmed Anthropic credentials and workspace IDs", () => {
    expect(
      serializeProviderDrafts([
        {
          ...createProviderCredentialDraft("anthropic"),
          apiKey: "  sk-ant-api03-fixture  ",
          anthropicWorkspaceId: "  wrkspc_fixture  ",
        },
      ]),
    ).toEqual([
      {
        provider: "anthropic",
        apiKey: "sk-ant-api03-fixture",
        anthropicWorkspaceId: "wrkspc_fixture",
        region: "global",
      },
    ]);
  });

  test("an empty workspace ID explicitly clears Anthropic workspace scope while keeping the saved key", () => {
    expect(
      serializeProviderDrafts([
        {
          ...createProviderCredentialDraft("anthropic"),
          apiKey: "  ",
          apiKeyMasked: "sk-ant-api03****1234",
          replacingKey: false,
          anthropicWorkspaceId: "  ",
        },
      ]),
    ).toEqual([
      {
        provider: "anthropic",
        anthropicWorkspaceId: "",
        region: "global",
      },
    ]);
  });

  test.each(PROVIDER_KEYS)(
    "workspace scope serialization is provider-specific for %s",
    (provider) => {
      expect(
        serializeProviderDrafts([
          {
            ...createProviderCredentialDraft(provider),
            anthropicWorkspaceId: "  wrkspc_fixture  ",
          },
        ]),
      ).toEqual([
        {
          provider,
          ...(provider === "anthropic"
            ? { anthropicWorkspaceId: "wrkspc_fixture" }
            : {}),
          region: "global",
        },
      ]);
      expect(
        serializeProviderDrafts([
          {
            ...createProviderCredentialDraft(provider),
            anthropicWorkspaceId: "  ",
          },
        ]),
      ).toEqual([
        {
          provider,
          ...(provider === "anthropic" ? { anthropicWorkspaceId: "" } : {}),
          region: "global",
        },
      ]);
      expect(
        serializeProviderDrafts([createProviderCredentialDraft(provider)]),
      ).toEqual([
        {
          provider,
          region: "global",
        },
      ]);
    },
  );

  test("accepts saved provider drafts without requiring key replacement", () => {
    expect(
      hasUsableProviderDrafts([
        {
          ...createProviderCredentialDraft("openai"),
          apiKeyMasked: "sk-proj****",
          replacingKey: false,
        },
      ]),
    ).toBe(true);
    expect(
      hasUsableProviderDrafts([
        {
          ...createProviderCredentialDraft("openai"),
          apiKeyMasked: "sk-proj****",
          replacingKey: true,
        },
      ]),
    ).toBe(false);
  });

  test("blocks model IDs outside stella's offered list", () => {
    expect(
      isKnownModelSelection({
        provider: "openrouter",
        modelId: "anthropic/claude-opus-4.8",
      }),
    ).toBe(true);
    expect(
      isKnownModelSelection({
        provider: "openrouter",
        modelId: "x-ai/grok-4",
      }),
    ).toBe(false);
    expect(
      serializeOverrideModels({
        providers: sources("openrouter"),
        roleModels: {
          ...OPENROUTER_DEFAULTS,
          chat: { provider: "openrouter", modelId: "x-ai/grok-4" },
        },
      }),
    ).toBeNull();
  });

  test("finds provider values and the next addable provider", () => {
    const providers = [createProviderCredentialDraft("google")];

    expect(getProviderValues(providers)).toEqual(["google"]);
    expect(
      getNextAvailableProvider({ offered: PROVIDER_KEYS, providers }),
    ).toBe("anthropic");
  });

  test("builds stable rows for the role/model picker", () => {
    const rows = getRolePickerRows({
      providers: sources("anthropic", "openai"),
      roleModels: {
        ...ANTHROPIC_DEFAULTS,
        fast: { provider: "openai", modelId: "gpt-5.4-mini" },
      },
    });

    expect(rows.map((row) => row.role)).toEqual([
      "chat",
      "fast",
      "reasoning",
      "pdf",
      "browse",
    ]);
    expect(rows.at(0)?.selection).toEqual({
      provider: "anthropic",
      modelId: "claude-opus-5-5",
    });
    expect(rows.at(1)?.value).toBe("openai::gpt-5.4-mini");
    expect(rows.at(0)?.modelOptions).toContainEqual({
      provider: "openai",
      modelId: "gpt-5.2",
      value: "openai::gpt-5.2",
    });
    expect(rows.at(0)?.modelOptions).toContainEqual({
      provider: "anthropic",
      modelId: "claude-opus-4-6",
      value: "anthropic::claude-opus-4-6",
    });
  });

  test("builds role-specific picker rows", () => {
    const rows = getRolePickerRows({
      providers: sources("mistral", "openai"),
      roleModels: { ...MISTRAL_DEFAULTS, pdf: OPENAI_DEFAULTS.pdf },
    });

    const chatRow = rows.find((row) => row.role === "chat");
    const pdfRow = rows.find((row) => row.role === "pdf");

    expect(chatRow?.modelOptions).toContainEqual({
      provider: "mistral",
      modelId: "mistral-large-latest",
      value: "mistral::mistral-large-latest",
    });
    expect(pdfRow?.selection).toEqual({
      provider: "openai",
      modelId: "gpt-6-sol",
    });
    expect(pdfRow?.modelOptions).not.toContainEqual({
      provider: "mistral",
      modelId: "mistral-large-latest",
      value: "mistral::mistral-large-latest",
    });
  });
});

describe("decision model configuration", () => {
  const stored: StoredDecisionModel = {
    provider: "typesafe",
    apiKeyMasked: "ts-live****",
    modelId: "jev-latest",
  };

  test("omits the field while the section is untouched, so the stored model survives a save", () => {
    expect(serializeDecisionModel({ kind: "untouched" })).toBeUndefined();
  });

  test("sends null once the model is removed", () => {
    expect(serializeDecisionModel({ kind: "cleared" })).toBeNull();
  });

  test("sends the typed key, and omits it when the input is left empty", () => {
    expect(
      serializeDecisionModel({
        kind: "set",
        provider: "typesafe",
        apiKey: "  ts-new-decision-key  ",
        modelId: "  jev-latest  ",
      }),
    ).toEqual({
      provider: "typesafe",
      apiKey: "ts-new-decision-key",
      modelId: "jev-latest",
    });

    expect(
      serializeDecisionModel({
        kind: "set",
        provider: "typesafe",
        apiKey: "   ",
        modelId: "jev-latest",
      }),
    ).toEqual({ provider: "typesafe", modelId: "jev-latest" });
  });

  test("enables a new model on the default provider and model id", () => {
    expect(createDecisionModelState()).toEqual({
      kind: "set",
      provider: "typesafe",
      apiKey: "",
      modelId: "jev-latest",
    });
  });

  test("renders the stored model until the section is edited or cleared", () => {
    expect(
      decisionModelDraft({ state: { kind: "untouched" }, stored }),
    ).toEqual({
      provider: "typesafe",
      apiKey: "",
      apiKeyMasked: "ts-live****",
      modelId: "jev-latest",
    });
    expect(
      decisionModelDraft({ state: { kind: "untouched" }, stored: null }),
    ).toBeNull();
    expect(
      decisionModelDraft({ state: { kind: "cleared" }, stored }),
    ).toBeNull();
  });

  test("offers the stored key as reusable only for the provider it was issued for", () => {
    expect(
      decisionModelDraft({
        state: {
          kind: "set",
          provider: "typesafe",
          apiKey: "",
          modelId: "jev-2026-01",
        },
        stored,
      }),
    ).toEqual({
      provider: "typesafe",
      apiKey: "",
      apiKeyMasked: "ts-live****",
      modelId: "jev-2026-01",
    });
    expect(
      decisionModelDraft({
        state: {
          kind: "set",
          provider: "typesafe",
          apiKey: "",
          modelId: "jev-latest",
        },
        stored: null,
      }),
    ).toEqual({ provider: "typesafe", apiKey: "", modelId: "jev-latest" });
  });

  test("blocks a save that would send a decision model with no key or no model", () => {
    expect(
      hasUsableDecisionModel({ state: { kind: "untouched" }, stored }),
    ).toBe(true);
    expect(hasUsableDecisionModel({ state: { kind: "cleared" }, stored })).toBe(
      true,
    );
    expect(
      hasUsableDecisionModel({ state: createDecisionModelState(), stored }),
    ).toBe(true);
    expect(
      hasUsableDecisionModel({
        state: createDecisionModelState(),
        stored: null,
      }),
    ).toBe(false);
    expect(
      hasUsableDecisionModel({
        state: {
          kind: "set",
          provider: "typesafe",
          apiKey: "ts-new-decision-key",
          modelId: "   ",
        },
        stored,
      }),
    ).toBe(false);
  });
});

describe("OpenAI decision settings", () => {
  test("offers every decision provider the API accepts", () => {
    expect(DECISION_PROVIDER_KEYS).toEqual(DECISION_MODEL_PROVIDERS);
  });
  test("provider switch resets to the provider's default model and reused OpenAI key", () => {
    const state = createDecisionModelState("openai");
    expect(state).toEqual({
      kind: "set",
      provider: "openai",
      apiKey: "",
      modelId: "gpt-6-luna",
      region: "eu",
      keyMode: "reuse",
    });
    expect(serializeDecisionModel(state)).toEqual({
      provider: "openai",
      apiKey: null,
      modelId: "gpt-6-luna",
      region: "eu",
    });
    expect(
      hasUsableDecisionModel({ state, stored: null, hasOpenAIKey: true }),
    ).toBe(true);
    expect(
      hasUsableDecisionModel({ state, stored: null, hasOpenAIKey: false }),
    ).toBe(false);
  });
  test("a separate override is required when no OpenAI key is configured", () => {
    expect(createDecisionModelState("openai", false)).toEqual({
      kind: "set",
      provider: "openai",
      apiKey: "",
      modelId: "gpt-6-luna",
      region: "eu",
      keyMode: "override",
    });
    expect(
      serializeDecisionModel({
        kind: "set",
        provider: "openai",
        apiKey: " override ",
        modelId: "gpt-6-luna",
        region: "global",
        keyMode: "override",
      }),
    ).toEqual({
      provider: "openai",
      apiKey: "override",
      modelId: "gpt-6-luna",
      region: "global",
    });
  });
  test("read-back keeps key mode and region without borrowing another provider's key", () => {
    const stored = {
      provider: "openai",
      modelId: "gpt-6-luna",
      region: "global",
    } as const satisfies StoredDecisionModel;
    expect(
      decisionModelDraft({ state: { kind: "untouched" }, stored }),
    ).toEqual({
      provider: "openai",
      apiKey: "",
      apiKeyMasked: undefined,
      modelId: "gpt-6-luna",
      region: "global",
      keyMode: "reuse",
    });
    const state = createDecisionModelState("openai", false);
    expect(hasUsableDecisionModel({ state, stored, hasOpenAIKey: true })).toBe(
      false,
    );
  });
});
describe("provider credential changes", () => {
  test.each([
    { draftId: undefined, storedId: undefined, changed: false },
    { draftId: "", storedId: undefined, changed: false },
    { draftId: "  ", storedId: undefined, changed: false },
    { draftId: undefined, storedId: "  ", changed: false },
    { draftId: " wrkspc_fixture ", storedId: "wrkspc_fixture", changed: false },
    { draftId: "", storedId: "wrkspc_fixture", changed: true },
    { draftId: "wrkspc_fixture", storedId: undefined, changed: true },
  ])(
    "normalizes workspace scope $draftId against $storedId",
    ({ draftId, storedId, changed }) => {
      expect(
        hasProviderCredentialChanges({
          draft: {
            ...createProviderCredentialDraft("anthropic"),
            anthropicWorkspaceId: draftId,
          },
          stored: {
            ...createProviderCredentialDraft("anthropic"),
            anthropicWorkspaceId: storedId,
          },
        }),
      ).toBe(changed);
    },
  );
  test("a key still needs saving when workspace scope is unchanged", () => {
    expect(
      hasProviderCredentialChanges({
        draft: {
          ...createProviderCredentialDraft("anthropic"),
          apiKey: "sk-ant-usr-fixture",
          anthropicWorkspaceId: "",
        },
        stored: undefined,
      }),
    ).toBe(true);
  });
});

test("only explicit role overrides are serialized, even when equal to a default", () => {
  const defaults = GOOGLE_DEFAULTS;
  const chat = defaults.chat;
  expect(
    serializeRoleOverrides({ providers: sources("google"), overrides: {} }),
  ).toEqual({ kind: "valid", overrides: null });
  expect(
    serializeRoleOverrides({
      providers: sources("google"),
      overrides: { chat },
    }),
  ).toEqual({ kind: "valid", overrides: { chat } });
  expect(
    roleOverridesFromStoredModels({
      providers: sources("google"),
      overrideModels: { chat },
    }),
  ).toEqual({ chat });
  expect(
    serializeRoleOverrides({
      providers: sources("google"),
      overrides: { chat: null },
    }),
  ).toEqual({ kind: "invalid" });
});

test("role comparison ignores insertion order while preserving default and explicit selection states", () => {
  const baseline = GOOGLE_DEFAULTS;
  for (const [offset, role] of ROLE_KEYS.entries()) {
    const order = [
      ...ROLE_KEYS.slice(offset),
      ...ROLE_KEYS.slice(0, offset),
    ].toReversed();
    const current = Object.fromEntries(
      order.map((key) => [key, baseline[key]]),
    );
    expect(haveSameRoleModelSelections({ current, baseline })).toBe(true);
    expect(
      haveSameRoleModelSelections({
        current: { ...current, [role]: null },
        baseline,
      }),
    ).toBe(false);
    const selection = baseline[role];
    expect(
      haveSameRoleModelSelections({
        current: {
          ...current,
          [role]: { ...selection, modelId: `${selection.modelId}-different` },
        },
        baseline,
      }),
    ).toBe(false);
    expect(
      haveSameRoleModelSelections({
        current: {
          ...current,
          [role]: { ...selection, provider: "anthropic" },
        },
        baseline,
      }),
    ).toBe(false);
    expect(
      haveSameRoleModelSelections({
        current: { [role]: selection },
        baseline: {},
      }),
    ).toBe(false);
  }
  expect(haveSameRoleModelSelections({ current: {}, baseline: {} })).toBe(true);
  expect(
    haveSameRoleModelSelections({ current: {}, baseline: { chat: null } }),
  ).toBe(false);
});

describe("Azure AI Foundry deployments", () => {
  const ENDPOINT = "https://fixture.openai.azure.com/openai";
  const GPT = { name: "contracts-gpt", family: "openai" } as const;
  const MINI = { name: "contracts-mini", family: "openai" } as const;
  const CLAUDE = {
    name: "contracts-claude",
    family: "anthropic",
    catalogModelId: "claude-opus-5-5",
  } as const;
  const azure = (
    overrides: Partial<Omit<AzureFoundryProviderDraft, "provider">> = {},
  ): AzureFoundryProviderDraft => ({
    provider: "azure_foundry",
    apiKey: "",
    apiKeyMasked: "abcd****wxyz",
    endpoint: ENDPOINT,
    deployments: [GPT, MINI],
    savedDeployments: "validated",
    region: "global",
    replacingKey: false,
    ...overrides,
  });

  test("projects a stored resource with its validated deployments", () => {
    expect(
      providerDraftsFromStoredProviders([
        {
          provider: "azure_foundry",
          apiKeyMasked: "abcd****wxyz",
          endpoint: ENDPOINT,
          deployments: {
            status: "validated",
            deployments: [GPT, MINI],
          },
          region: "global",
        },
      ]),
    ).toEqual([
      azure({
        deployments: [
          { ...GPT, catalogModelId: undefined },
          { ...MINI, catalogModelId: undefined },
        ],
      }),
    ]);
  });

  test("a resource saved before validation loads with no deployments and says so", () => {
    expect(
      providerDraftsFromStoredProviders([
        {
          provider: "azure_foundry",
          apiKeyMasked: "abcd****wxyz",
          endpoint: ENDPOINT,
          deployments: { status: "needs-validation" },
          region: "global",
        },
      ]),
    ).toEqual([
      azure({ deployments: [], savedDeployments: "needs-validation" }),
    ]);
  });

  test("serializes only Azure's own fields, trimmed, keeping the saved key", () => {
    expect(
      serializeProviderDrafts([
        azure({
          endpoint: `  ${ENDPOINT}/v1  `,
          deployments: [GPT, CLAUDE],
        }),
      ]),
    ).toEqual([
      {
        provider: "azure_foundry",
        endpoint: `${ENDPOINT}/v1`,
        // The recorded model is the API's to set, never the form's.
        deployments: [GPT, { name: CLAUDE.name, family: CLAUDE.family }],
        region: "global",
      },
    ]);
    // No deployments are sent rather than an empty list the API rejects.
    expect(
      serializeProviderDrafts([azure({ deployments: [] })]).at(0),
    ).not.toHaveProperty("deployments");
  });

  test("a new Azure row needs a key, an endpoint and a deployment before save", () => {
    const draft = createProviderCredentialDraft("azure_foundry");
    expect(draft).toEqual({
      provider: "azure_foundry",
      apiKey: "",
      endpoint: "",
      deployments: [],
      savedDeployments: "unsaved",
      region: "global",
      replacingKey: true,
    });
    const typed = { ...draft, apiKey: "a".repeat(32) };
    expect(hasUsableProviderDrafts([typed])).toBe(false);
    expect(hasUsableProviderDrafts([{ ...typed, endpoint: ENDPOINT }])).toBe(
      false,
    );
    expect(
      hasUsableProviderDrafts([
        { ...typed, endpoint: ENDPOINT, deployments: [GPT] },
      ]),
    ).toBe(true);
    expect(hasUsableProviderDrafts([azure()])).toBe(true);
  });

  test("checks a typed deployment name before it is listed", () => {
    const deployments = [GPT];
    expect(
      azureDeploymentNameIssue({ name: "gpt-5.mini_eu", deployments }),
    ).toBeNull();
    expect(azureDeploymentNameIssue({ name: "-leading", deployments })).toBe(
      "invalid",
    );
    expect(
      azureDeploymentNameIssue({ name: "a".repeat(65), deployments }),
    ).toBe("invalid");
    expect(
      azureDeploymentNameIssue({ name: "contracts-gpt", deployments }),
    ).toBe("duplicate");
    expect(
      azureDeploymentNameIssue({
        name: "one-more",
        deployments: Array.from(
          { length: AZURE_MAX_DEPLOYMENTS },
          (_, index) =>
            ({
              name: `deployment-${String(index)}`,
              family: "openai",
            }) as const,
        ),
      }),
    ).toBe("limit");
  });

  test("offers the row's deployments for every mode, and for PDF the Claude ones and the OpenAI ones of a known model", () => {
    const source = azure();
    expect(isProviderRoleSupported("azure_foundry", "chat")).toBe(true);
    expect(isProviderRoleSupported("azure_foundry", "pdf")).toBe(true);
    expect(getModelOptionsForRole({ source, role: "reasoning" })).toEqual([
      "contracts-gpt",
      "contracts-mini",
    ]);
    expect(getModelOptionsForRole({ source, role: "pdf" })).toEqual([]);
    expect(
      getModelOptionsForRole({
        source: azure({ deployments: [GPT, CLAUDE] }),
        role: "pdf",
      }),
    ).toEqual(["contracts-claude"]);
    expect(
      getModelOptionsForRole({
        source: azure({
          deployments: [{ ...GPT, catalogModelId: "gpt-5.4" }, MINI, CLAUDE],
        }),
        role: "pdf",
      }),
    ).toEqual(["contracts-gpt", "contracts-claude"]);
    expect(
      getRolePickerRows({
        providers: [source],
        roleModels: {
          chat: { provider: "azure_foundry", modelId: "contracts-gpt" },
          fast: null,
          reasoning: null,
          pdf: null,
          browse: null,
        },
      }).find(({ role }) => role === "chat")?.modelOptions,
    ).toEqual([
      {
        provider: "azure_foundry",
        modelId: "contracts-gpt",
        value: "azure_foundry::contracts-gpt",
      },
      {
        provider: "azure_foundry",
        modelId: "contracts-mini",
        value: "azure_foundry::contracts-mini",
      },
    ]);
    // A deployment is not a catalog model.
    expect(
      isKnownModelSelection({ provider: "azure_foundry", modelId: "gpt-5.6" }),
    ).toBe(false);
  });

  test("an organization on Azure alone picks a deployment for each mode that owns its task", () => {
    const providers = [azure()];
    const picks = {
      chat: { provider: "azure_foundry", modelId: "contracts-gpt" },
      fast: { provider: "azure_foundry", modelId: "contracts-mini" },
      reasoning: { provider: "azure_foundry", modelId: "contracts-gpt" },
    } as const;
    expect(rolesRequiringPick(providers)).toEqual([
      "chat",
      "fast",
      "reasoning",
    ]);
    expect(serializeRoleOverrides({ providers, overrides: {} }).kind).toBe(
      "invalid",
    );
    expect(
      missingRequiredRolePicks({ providers, overrides: { chat: picks.chat } }),
    ).toEqual(["fast", "reasoning"]);
    expect(serializeRoleOverrides({ providers, overrides: picks })).toEqual({
      kind: "valid",
      overrides: picks,
    });
    // A deployment that is not listed on the row is not a valid pick.
    expect(
      serializeRoleOverrides({
        providers,
        overrides: {
          ...picks,
          chat: { provider: "azure_foundry", modelId: "unlisted" },
        },
      }).kind,
    ).toBe("invalid");
    // A catalog provider beside it supplies the defaults.
    expect(rolesRequiringPick([...sources("google"), azure()])).toEqual([]);
    expect(
      serializeRoleOverrides({
        providers: [...sources("google"), azure()],
        overrides: {},
      }).kind,
    ).toBe("valid");
  });

  test("removing a deployment drops the modes that ran on it", () => {
    const overrides = {
      chat: { provider: "azure_foundry", modelId: "contracts-gpt" },
      fast: { provider: "azure_foundry", modelId: "contracts-mini" },
    } as const;
    expect(
      retainRoleOverridesForProviders({
        providers: [azure({ deployments: [GPT] })],
        overrides,
      }),
    ).toEqual({ chat: overrides.chat });
    expect(
      roleOverridesFromStoredModels({
        providers: [
          azure({ deployments: [], savedDeployments: "needs-validation" }),
        ],
        overrideModels: overrides,
      }),
    ).toEqual({});
  });

  test("endpoint, API version and deployment edits are unsaved changes", () => {
    const stored = azure();
    expect(hasProviderCredentialChanges({ draft: azure(), stored })).toBe(
      false,
    );
    expect(
      hasProviderCredentialChanges({
        draft: azure({ endpoint: `${ENDPOINT} ` }),
        stored,
      }),
    ).toBe(false);
    expect(
      hasProviderCredentialChanges({
        draft: azure({ deployments: [GPT] }),
        stored,
      }),
    ).toBe(true);
    // A deployment moved to the other family is validated again.
    expect(
      hasProviderCredentialChanges({
        draft: azure({ deployments: [GPT, { ...MINI, family: "anthropic" }] }),
        stored,
      }),
    ).toBe(true);
    expect(
      hasProviderCredentialChanges({
        draft: azure({ endpoint: `${ENDPOINT}/v1` }),
        stored,
      }),
    ).toBe(true);
    expect(
      hasProviderCredentialChanges({ draft: azure(), stored: undefined }),
    ).toBe(true);
  });
});

describe("OpenAI-compatible server", () => {
  const ENDPOINT = "https://llm.internal.test/v1";
  const QWEN = {
    id: "qwen3:32b",
    toolCalling: "supported",
    replyStart: "reasoning",
    contextWindowTokens: 40_960,
  } as const;
  const LLAMA = {
    id: "meta-llama/Llama-3.1-8B-Instruct",
    toolCalling: "unsupported",
    replyStart: "answer",
    contextWindowTokens: 131_072,
  } as const;
  const server = (
    overrides: Partial<Omit<OpenAICompatibleProviderDraft, "provider">> = {},
  ): OpenAICompatibleProviderDraft => ({
    provider: "openai_compatible",
    apiKey: "",
    apiKeyMasked: "sk-l****9f2c",
    endpoint: ENDPOINT,
    models: [QWEN, LLAMA],
    savedModels: "validated",
    region: "global",
    replacingKey: false,
    ...overrides,
  });

  test("projects a stored server with its models, with or without a key", () => {
    const stored = {
      provider: "openai_compatible",
      endpoint: ENDPOINT,
      openAICompatibleModels: { status: "validated", models: [QWEN, LLAMA] },
      region: "global",
    } as const;
    expect(
      providerDraftsFromStoredProviders([
        { ...stored, apiKeyMasked: "sk-l****9f2c" },
      ]),
    ).toEqual([server()]);
    const keyless = providerDraftsFromStoredProviders([stored]);
    expect(keyless).toEqual([server({ apiKeyMasked: undefined })]);
    // A server saved without a key is still a saved provider.
    expect(keyless.every(isStoredProviderDraft)).toBe(true);
    expect(
      isStoredProviderDraft(createProviderCredentialDraft("openai_compatible")),
    ).toBe(false);
    expect(
      providerDraftsFromStoredProviders([
        {
          ...stored,
          openAICompatibleModels: {
            status: "needs-validation",
            models: [QWEN],
          },
        },
      ]),
    ).toEqual([
      server({
        apiKeyMasked: undefined,
        models: [QWEN],
        savedModels: "needs-validation",
      }),
    ]);
  });

  test("a new server needs an address and a complete model, never a key", () => {
    const draft = createProviderCredentialDraft("openai_compatible");
    expect(draft).toEqual({
      provider: "openai_compatible",
      apiKey: "",
      endpoint: "",
      models: [],
      savedModels: "unsaved",
      region: "global",
      replacingKey: true,
    });
    expect(hasUsableProviderDrafts([draft])).toBe(false);
    expect(hasUsableProviderDrafts([{ ...draft, endpoint: ENDPOINT }])).toBe(
      false,
    );
    const withModel = { ...draft, endpoint: ENDPOINT, models: [QWEN] };
    expect(hasUsableProviderDrafts([withModel])).toBe(true);
    // A model whose context window is still blank, or out of bounds, blocks.
    expect(
      hasUsableProviderDrafts([
        { ...withModel, models: [{ ...QWEN, contextWindowTokens: null }] },
      ]),
    ).toBe(false);
    expect(
      hasUsableProviderDrafts([
        { ...withModel, models: [{ ...QWEN, contextWindowTokens: 1024 }] },
      ]),
    ).toBe(false);
  });

  test("checks a typed model id before it is listed", () => {
    const models = [QWEN];
    expect(
      openAICompatibleModelIdIssue({ id: "hf.co/org/model:Q4_K_M", models }),
    ).toBeNull();
    expect(openAICompatibleModelIdIssue({ id: "-leading", models })).toBe(
      "invalid",
    );
    expect(openAICompatibleModelIdIssue({ id: "with space", models })).toBe(
      "invalid",
    );
    expect(openAICompatibleModelIdIssue({ id: "qwen3:32b", models })).toBe(
      "duplicate",
    );
    expect(
      openAICompatibleModelIdIssue({
        id: "one-more",
        models: Array.from(
          { length: OPENAI_COMPATIBLE_MODEL_LIMIT },
          (_, index) => ({ ...QWEN, id: `model-${String(index)}` }),
        ),
      }),
    ).toBe("limit");
  });

  test("serializes the address, models and key change, never a region", () => {
    expect(
      serializeProviderDrafts([server({ endpoint: `  ${ENDPOINT}  ` })]),
    ).toEqual([
      {
        provider: "openai_compatible",
        endpoint: ENDPOINT,
        models: [QWEN, LLAMA],
      },
    ]);
    // A typed key replaces the stored one.
    expect(
      serializeProviderDrafts([
        server({ apiKey: " sk-local-2 ", replacingKey: true }),
      ]).at(0),
    ).toMatchObject({ apiKey: "sk-local-2" });
    // Replacing the stored key with nothing removes it.
    expect(
      serializeProviderDrafts([server({ replacingKey: true })]).at(0),
    ).toMatchObject({ apiKey: null });
    // A new server saved without a key sends no key at all.
    expect(
      serializeProviderDrafts([
        server({ apiKeyMasked: undefined, replacingKey: true }),
      ]).at(0),
    ).not.toHaveProperty("apiKey");
  });

  test("removing the stored key, the address and model declarations are unsaved changes", () => {
    const stored = server();
    expect(hasProviderCredentialChanges({ draft: server(), stored })).toBe(
      false,
    );
    expect(
      hasProviderCredentialChanges({
        draft: server({ replacingKey: true }),
        stored,
      }),
    ).toBe(true);
    expect(
      hasProviderCredentialChanges({
        draft: server({ endpoint: `${ENDPOINT} ` }),
        stored,
      }),
    ).toBe(false);
    expect(
      hasProviderCredentialChanges({
        draft: server({ models: [{ ...QWEN, replyStart: "answer" }, LLAMA] }),
        stored,
      }),
    ).toBe(true);
    expect(
      hasProviderCredentialChanges({
        draft: server({
          models: [QWEN, { ...LLAMA, contextWindowTokens: 65_536 }],
        }),
        stored,
      }),
    ).toBe(true);
  });

  test("offers every listed model for each mode but PDF", () => {
    const source = server();
    for (const role of ROLE_KEYS) {
      const served = role !== "pdf";
      expect(isProviderRoleSupported("openai_compatible", role)).toBe(served);
      expect(getModelOptionsForRole({ source, role })).toEqual(
        served ? [QWEN.id, LLAMA.id] : [],
      );
    }
    // A model whose window is being retyped keeps its place in the modes.
    expect(
      getModelOptionsForRole({
        source: server({ models: [{ ...QWEN, contextWindowTokens: null }] }),
        role: "chat",
      }),
    ).toEqual([QWEN.id]);
    expect(
      isKnownModelSelection({
        provider: "openai_compatible",
        modelId: QWEN.id,
      }),
    ).toBe(false);
  });

  test("an organization on its own server alone picks a model for each mode that owns its task, and PDF stays unassigned", () => {
    const providers = [server()];
    const picks = {
      chat: { provider: "openai_compatible", modelId: QWEN.id },
      fast: { provider: "openai_compatible", modelId: LLAMA.id },
      reasoning: { provider: "openai_compatible", modelId: QWEN.id },
    } as const;
    expect(rolesRequiringPick(providers)).toEqual([
      "chat",
      "fast",
      "reasoning",
    ]);
    expect(serializeRoleOverrides({ providers, overrides: picks })).toEqual({
      kind: "valid",
      overrides: picks,
    });
    expect(
      serializeRoleOverrides({
        providers,
        overrides: {
          ...picks,
          pdf: { provider: "openai_compatible", modelId: QWEN.id },
        },
      }).kind,
    ).toBe("invalid");
    expect(
      retainRoleOverridesForProviders({
        providers: [server({ models: [QWEN] })],
        overrides: picks,
      }),
    ).toEqual({ chat: picks.chat, reasoning: picks.reasoning });
  });
});

describe("rebaseAIConfigDrafts", () => {
  const storedRow = (
    provider: "anthropic" | "google" | "openai",
    apiKeyMasked = "****1234",
  ) => ({
    ...createProviderCredentialDraft(provider),
    apiKeyMasked,
    replacingKey: false,
  });
  const drafts = (...providers: ProviderCredentialDraft[]) => ({
    providers,
    roleModels: {},
  });
  const typed = {
    ...createProviderCredentialDraft("google"),
    apiKey: "typed-key",
  };

  test("a typed key joins what is stored now, and a blank row does not", () => {
    expect(
      rebaseAIConfigDrafts({
        base: drafts(),
        current: drafts(typed, createProviderCredentialDraft("anthropic")),
        stored: drafts(storedRow("openai")),
      }).providers,
    ).toEqual([storedRow("openai"), { ...typed, apiKeyMasked: undefined }]);
  });

  test("a provider the member removed stays removed unless it changed meanwhile", () => {
    const base = drafts(storedRow("google"), storedRow("openai"));
    const current = drafts(storedRow("google"));
    const rebased = (openai: ProviderCredentialDraft) =>
      rebaseAIConfigDrafts({
        base,
        current,
        stored: drafts(storedRow("google"), openai, storedRow("anthropic")),
      }).providers.map(({ provider }) => provider);
    expect(rebased(storedRow("openai"))).toEqual(["google", "anthropic"]);
    expect(rebased(storedRow("openai", "****9999"))).toEqual([
      "google",
      "openai",
      "anthropic",
    ]);
  });

  test("an untouched provider someone else removed goes, and a typed key outlives the stored one", () => {
    expect(
      rebaseAIConfigDrafts({
        base: drafts(storedRow("google"), storedRow("openai")),
        current: drafts(
          { ...storedRow("google"), apiKey: "typed-key", replacingKey: true },
          storedRow("openai"),
        ),
        stored: drafts(),
      }).providers,
    ).toEqual([{ ...typed, apiKeyMasked: undefined }]);
  });

  test("a model the member picked wins; the others follow what is stored now", () => {
    const [first, second] = getModelOptionsForRole({
      source: storedRow("google"),
      role: "chat",
    });
    const selection = (modelId: string | undefined) => ({
      provider: "google" as const,
      modelId: modelId ?? panic("Google offers two chat models"),
    });
    const google = [storedRow("google")];
    const rebased = (chosen: { chat?: ReturnType<typeof selection> }) =>
      rebaseAIConfigDrafts({
        base: { providers: google, roleModels: {} },
        current: { providers: google, roleModels: chosen },
        stored: {
          providers: google,
          roleModels: { chat: selection(first) },
        },
      }).roleModels;
    expect(rebased({})).toEqual({ chat: selection(first) });
    expect(rebased({ chat: selection(second) })).toEqual({
      chat: selection(second),
    });
  });
});

/** A provider as the server stores it, with the key it never sends out. */
type ServerRow = {
  provider: "google" | "anthropic" | "azure_foundry" | "openai_compatible";
  key: string | undefined;
  endpoint: string | undefined;
  region: "global" | "eu" | "ch" | undefined;
  workspace: string | undefined;
};

const withoutKey = (row: ServerRow): StoredProviderConfig => ({
  provider: row.provider,
  apiKeyMasked: row.key === undefined ? undefined : `****${row.key}`,
  endpoint: row.endpoint,
  region: row.region,
  anthropicWorkspaceId: row.workspace,
  ...(row.provider === "azure_foundry"
    ? {
        deployments: {
          status: "validated" as const,
          deployments: [{ name: "main", family: "openai" as const }],
        },
      }
    : {}),
  ...(row.provider === "openai_compatible"
    ? {
        openAICompatibleModels: {
          status: "validated" as const,
          models: [
            {
              id: "local",
              toolCalling: "supported" as const,
              replyStart: "answer" as const,
              contextWindowTokens: 32_000,
            },
          ],
        },
      }
    : {}),
});

const draftsOf = (rows: readonly ServerRow[]) => ({
  providers:
    rows.length === 0
      ? []
      : providerDraftsFromStoredProviders(rows.map(withoutKey)),
  roleModels: {},
});

/** What the server stores for a save: submitted fields over stored ones. */
const savedOver = (
  rows: readonly ServerRow[],
  drafts: readonly ProviderCredentialDraft[],
) =>
  serializeProviderDrafts(drafts).map((sent) => {
    const row = rows.find(({ provider }) => provider === sent.provider);
    return {
      provider: sent.provider,
      key: sent.apiKey === null ? undefined : (sent.apiKey ?? row?.key),
      endpoint: "endpoint" in sent ? sent.endpoint : row?.endpoint,
      region: "region" in sent ? sent.region : row?.region,
      workspace:
        "anthropicWorkspaceId" in sent
          ? sent.anthropicWorkspaceId || undefined
          : row?.workspace,
    };
  });

type RowEdit = {
  removed: boolean;
  key: "keep" | "type" | "remove" | "type-and-clear";
  endpoint: boolean;
  region: boolean;
  workspace: boolean;
};

const rowEdit = fc.record({
  removed: fc.boolean(),
  key: fc.constantFrom("keep", "type", "remove", "type-and-clear"),
  endpoint: fc.boolean(),
  region: fc.boolean(),
  workspace: fc.boolean(),
}) satisfies fc.Arbitrary<RowEdit>;

/** Another admin's edit, already stored. */
const storeEdit = (row: ServerRow, edit: RowEdit): ServerRow[] => {
  if (edit.removed) {
    return [];
  }
  let { key } = row;
  if (edit.key === "type") {
    key = "their-key";
  }
  if (edit.key === "remove" && row.provider === "openai_compatible") {
    key = undefined;
  }
  return [
    {
      ...row,
      key,
      endpoint:
        edit.endpoint && row.endpoint !== undefined
          ? "https://theirs.example.com/v1"
          : row.endpoint,
      region: edit.region && row.region !== undefined ? "eu" : row.region,
      workspace:
        edit.workspace && row.provider === "anthropic"
          ? "wrk_theirs"
          : row.workspace,
    },
  ];
};

/** This admin's edit, as the row's controls make it. */
const editDraft = (
  draft: ProviderCredentialDraft,
  edit: RowEdit,
): ProviderCredentialDraft[] => {
  if (edit.removed) {
    return [];
  }
  let next = draft;
  if (edit.key === "type") {
    next = { ...next, apiKey: "my-key", replacingKey: true };
  }
  if (edit.key === "type-and-clear" && draft.apiKeyMasked === undefined) {
    next = { ...next, apiKey: "", replacingKey: true };
  }
  if (edit.key === "remove" && asksKeyRemoval(draft, edit)) {
    next = { ...next, apiKey: "", replacingKey: true };
  }
  if (edit.endpoint && "endpoint" in next) {
    next = { ...next, endpoint: "https://mine.example.com/v1" };
  }
  if (edit.region && !("endpoint" in next)) {
    next = { ...next, region: "ch" };
  }
  if (edit.workspace && next.provider === "anthropic") {
    next = { ...next, anthropicWorkspaceId: "wrk_mine" };
  }
  return [next];
};

const asksKeyRemoval = (draft: ProviderCredentialDraft, edit: RowEdit) =>
  draft.provider === "openai_compatible" &&
  draft.apiKeyMasked !== undefined &&
  edit.key === "remove";

const OWN_SERVER = {
  key: "first-key",
  endpoint: "https://first.example.com/v1",
  region: undefined,
  workspace: undefined,
};
const HOSTED = {
  key: "first-key",
  endpoint: undefined,
  region: "global",
  workspace: undefined,
} as const;

const serverRow = fc.constantFrom<ServerRow>(
  { ...HOSTED, provider: "google" },
  { ...HOSTED, provider: "anthropic", workspace: "wrk_first" },
  { ...OWN_SERVER, provider: "azure_foundry" },
  { ...OWN_SERVER, provider: "openai_compatible" },
  { ...OWN_SERVER, provider: "openai_compatible", key: undefined },
);

describe("two admins editing one provider", () => {
  const compatible = {
    provider: "openai_compatible",
    key: undefined,
    endpoint: "https://first.example.com/v1",
    region: undefined,
    workspace: undefined,
  } as const satisfies ServerRow;

  test("a server opened without a key keeps the key stored for it meanwhile", () => {
    const base = draftsOf([compatible]);
    const now = [{ ...compatible, key: "their-key" }];
    const { providers } = rebaseAIConfigDrafts({
      base,
      // The key field was typed into and emptied again; the models changed.
      current: {
        ...base,
        providers: base.providers.map((draft) => ({
          ...draft,
          replacingKey: true,
          ...("models" in draft
            ? {
                models: draft.models.map((model) => ({
                  ...model,
                  contextWindowTokens: 64_000,
                })),
              }
            : {}),
        })),
      },
      stored: draftsOf(now),
    });
    expect(savedOver(now, providers)).toEqual([
      expect.objectContaining({ key: "their-key" }),
    ]);
    expect(providers).toMatchObject([
      { models: [{ contextWindowTokens: 64_000 }] },
    ]);
  });

  test("another admin's address and key stay together under an edited model list", () => {
    const azure = {
      ...compatible,
      provider: "azure_foundry",
      key: "first-key",
    } as const satisfies ServerRow;
    const base = draftsOf([azure]);
    const now = [
      {
        ...azure,
        key: "their-key",
        endpoint: "https://theirs.example.com/v1",
      },
    ];
    const { providers } = rebaseAIConfigDrafts({
      base,
      current: {
        ...base,
        providers: base.providers.map((draft) =>
          "deployments" in draft
            ? {
                ...draft,
                deployments: [
                  ...draft.deployments,
                  { name: "second", family: "openai" as const },
                ],
              }
            : draft,
        ),
      },
      stored: draftsOf(now),
    });
    expect(savedOver(now, providers)).toEqual([
      expect.objectContaining({
        key: "their-key",
        endpoint: "https://theirs.example.com/v1",
      }),
    ]);
    expect(providers).toMatchObject([
      { deployments: [{ name: "main" }, { name: "second" }] },
    ]);
  });

  test("an address edited here waits for its own key when the stored one was replaced", () => {
    const row = { ...compatible, key: "first-key" };
    const base = draftsOf([row]);
    const { providers } = rebaseAIConfigDrafts({
      base,
      current: {
        ...base,
        providers: base.providers.map((draft) => ({
          ...draft,
          endpoint: "https://mine.example.com/v1",
        })),
      },
      stored: draftsOf([{ ...row, key: "their-key" }]),
    });
    expect(hasUsableProviderDrafts(providers)).toBe(false);
    expect(
      hasUsableProviderDrafts(
        providers.map((draft) => ({ ...draft, apiKey: "my-key" })),
      ),
    ).toBe(true);
  });

  test("a key typed here waits to be typed again when its address was moved", () => {
    const row = { ...compatible, key: "first-key" };
    const theirs = { ...row, endpoint: "https://theirs.example.com/v1" };
    const base = draftsOf([row]);
    const rebased = rebaseAIConfigDrafts({
      base,
      current: {
        ...base,
        providers: base.providers.map((draft) => ({
          ...draft,
          apiKey: "my-key",
          replacingKey: true,
        })),
      },
      stored: draftsOf([theirs]),
    });
    expect(rebased.providers).toMatchObject([
      { apiKey: "", endpoint: theirs.endpoint, keyEntry: "retype" },
    ]);
    expect(hasUsableProviderDrafts(rebased.providers)).toBe(false);
    // It still waits after another change is stored underneath.
    const again = rebaseAIConfigDrafts({
      base: draftsOf([theirs]),
      current: rebased,
      stored: draftsOf([{ ...theirs, key: "their-key" }]),
    });
    expect(hasUsableProviderDrafts(again.providers)).toBe(false);
    expect(
      hasUsableProviderDrafts(
        again.providers.map((draft) => ({
          ...draft,
          apiKey: "my-key",
          keyEntry: undefined,
        })),
      ),
    ).toBe(true);
  });

  test("a rebased AI configuration save changes only the member's own fields", () => {
    assertProperty(
      "a rebased AI configuration save changes only the member's own fields",
      fc.property(serverRow, rowEdit, rowEdit, (first, mine, theirs) => {
        const now = storeEdit(first, theirs);
        const base = draftsOf([first]);
        const current = base.providers.flatMap((draft) =>
          editDraft(draft, mine),
        );
        const { providers } = rebaseAIConfigDrafts({
          base,
          current: { ...base, providers: current },
          stored: draftsOf(now),
        });
        const [stored] = now;
        const endpointEdited = mine.endpoint && first.endpoint !== undefined;
        const regionEdited = mine.region && first.region !== undefined;
        const workspaceEdited =
          mine.workspace && first.provider === "anthropic";
        if (stored === undefined) {
          const edited =
            mine.key === "type" ||
            endpointEdited ||
            regionEdited ||
            workspaceEdited ||
            base.providers.some((draft) => asksKeyRemoval(draft, mine));
          // Removed by them: back only with an edit of this admin's own.
          if (mine.removed || edited) {
            expect(providers).toHaveLength(mine.removed ? 0 : 1);
          }
          return;
        }
        const theirsChanged = JSON.stringify(stored) !== JSON.stringify(first);
        if (mine.removed) {
          expect(providers).toHaveLength(theirsChanged ? 1 : 0);
          return;
        }
        expect(providers).toHaveLength(1);
        const [saved] = savedOver(now, providers);
        expect(saved).toMatchObject({
          provider: first.provider,
          endpoint: endpointEdited
            ? "https://mine.example.com/v1"
            : stored.endpoint,
          workspace:
            mine.workspace && first.provider === "anthropic"
              ? "wrk_mine"
              : stored.workspace,
        });
        if (stored.region !== undefined) {
          expect(saved?.region).toBe(regionEdited ? "ch" : stored.region);
        }
        if (mine.key === "type") {
          // A key typed for the old address never goes to their new one.
          const stands = endpointEdited || stored.endpoint === first.endpoint;
          expect(providers.map(({ apiKey }) => apiKey)).toEqual([
            stands ? "my-key" : "",
          ]);
          expect(hasUsableProviderDrafts(providers)).toBe(stands);
          return;
        }
        if (base.providers.some((draft) => asksKeyRemoval(draft, mine))) {
          expect(saved?.key).toBeUndefined();
          return;
        }
        expect(saved?.key).toBe(stored.key);
        // Their new key is never saved for an address edited here.
        expect(hasUsableProviderDrafts(providers)).toBe(
          !(
            endpointEdited &&
            stored.key !== undefined &&
            stored.key !== first.key
          ),
        );
      }),
    );
  });
});

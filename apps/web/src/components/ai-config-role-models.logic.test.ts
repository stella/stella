import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { DECISION_MODEL_PROVIDERS } from "@stll/ai-catalog";
import { assertProperty } from "@stll/property-testing";

import {
  asksForKey,
  AZURE_MAX_DEPLOYMENTS,
  azureDeploymentNameIssue,
  canKeepSavedDecisionKey,
  canKeepSavedKey,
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
  isProviderDraftReadyToCheck,
  isProviderRoleSupported,
  isStoredProviderDraft,
  missingRequiredRolePicks,
  needsKeyRetyped,
  OPENAI_COMPATIBLE_MODEL_LIMIT,
  openAICompatibleModelIdIssue,
  projectDefaultRoleModels,
  projectProviderDefaultRoleModels,
  providerDraftsFromStoredProviders,
  rebaseAIConfigDrafts,
  rebaseDecisionModel,
  retainRoleOverridesForProviders,
  ROLE_KEYS,
  roleModelsFromOverrideModels,
  roleOverridesFromStoredModels,
  rolesRequiringPick,
  serializeDecisionModel,
  serializeOverrideModels,
  serializeProviderDrafts,
  serializeRoleOverrides,
  withoutKey,
  withSavedKey,
} from "@/components/ai-config-role-models.logic";
import type {
  AzureFoundryProviderDraft,
  DecisionModelState,
  OpenAICompatibleProviderDraft,
  ProviderCredentialDraft,
  RoleModelOverrides,
  RoleModelSelections,
  StoredDecisionModel,
  StoredProviderConfig,
} from "@/components/ai-config-role-models.logic";
import { PROVIDER_KEYS } from "@/components/ai-providers.logic";
import type { CatalogProviderValue } from "@/components/ai-providers.logic";
import { keysOf } from "@/lib/arrays";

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
            apiKey: "fixture-key",
            anthropicWorkspaceId: "  wrkspc_fixture  ",
          },
        ]),
      ).toEqual([
        {
          provider,
          apiKey: "fixture-key",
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
            apiKey: "fixture-key",
            anthropicWorkspaceId: "  ",
          },
        ]),
      ).toEqual([
        {
          provider,
          apiKey: "fixture-key",
          ...(provider === "anthropic" ? { anthropicWorkspaceId: "" } : {}),
          region: "global",
        },
      ]);
      expect(
        serializeProviderDrafts([
          {
            ...createProviderCredentialDraft(provider),
            apiKey: "fixture-key",
          },
        ]),
      ).toEqual([
        {
          provider,
          apiKey: "fixture-key",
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
    savedEndpoint: ENDPOINT,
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
        draft: azure({ endpoint: "https://other.openai.azure.com/openai" }),
        stored,
      }),
    ).toBe(true);
    // Another spelling of the stored address is no change.
    expect(
      hasProviderCredentialChanges({
        draft: azure({ endpoint: `${ENDPOINT}/v1/` }),
        stored,
      }),
    ).toBe(false);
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
    savedEndpoint: ENDPOINT,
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
    // A server that shows no key is saved with none, new or stored.
    expect(
      serializeProviderDrafts([
        server({ apiKeyMasked: undefined, replacingKey: true }),
        server({ apiKeyMasked: undefined }),
      ]),
    ).toMatchObject([{ apiKey: null }, { apiKey: null }]);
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
    provider: CatalogProviderValue,
    apiKeyId = "first-id",
  ) => ({
    ...createProviderCredentialDraft(provider),
    // Every short key has this mask, so only the id tells two apart.
    apiKeyMasked: "****",
    apiKeyId,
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
    expect(rebased(storedRow("openai", "their-id"))).toEqual([
      "google",
      "openai",
      "anthropic",
    ]);
  });

  test("a removed provider comes back when its key has no id to know it by", () => {
    const openai = { ...storedRow("openai"), apiKeyId: undefined };
    expect(
      rebaseAIConfigDrafts({
        base: drafts(storedRow("google"), openai),
        current: drafts(storedRow("google")),
        stored: drafts(storedRow("google"), { ...openai }),
      }).providers,
    ).toEqual([storedRow("google"), openai]);
  });

  test("a server key without an id outlives its removal, and one with an id goes", () => {
    for (const [apiKeyId, replacingKey] of [
      [undefined, false],
      ["first-id", true],
    ] as const) {
      const server = {
        ...createProviderCredentialDraft("openai_compatible"),
        endpoint: "https://first.example.com/v1",
        apiKeyMasked: "****",
        apiKeyId,
        replacingKey: false,
      };
      expect(
        rebaseAIConfigDrafts({
          base: drafts(server),
          current: drafts({ ...server, replacingKey: true }),
          stored: drafts({ ...server }),
        }).providers,
      ).toMatchObject([{ apiKey: "", replacingKey }]);
    }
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

  const chatPick = (provider: CatalogProviderValue, index = 0) => {
    const modelId = getModelOptionsForRole({
      source: { provider },
      role: "chat",
    }).at(index);
    return {
      provider,
      modelId: modelId ?? panic("The catalog lacks a chat model"),
    };
  };

  test("a model that went with a removed provider gives way to the one stored meanwhile", () => {
    const both = [storedRow("google"), storedRow("openai")];
    expect(
      rebaseAIConfigDrafts({
        base: { providers: both, roleModels: { chat: chatPick("openai") } },
        current: { providers: [storedRow("google")], roleModels: {} },
        stored: { providers: both, roleModels: { chat: chatPick("google") } },
      }),
    ).toEqual({
      providers: [storedRow("google")],
      roleModels: { chat: chatPick("google") },
    });
  });

  test("a pick of a provider someone else removed gives way to theirs", () => {
    const both = [storedRow("google"), storedRow("openai")];
    expect(
      rebaseAIConfigDrafts({
        base: { providers: both, roleModels: {} },
        current: { providers: both, roleModels: { chat: chatPick("openai") } },
        stored: {
          providers: [storedRow("google")],
          roleModels: { chat: chatPick("google") },
        },
      }).roleModels,
    ).toEqual({ chat: chatPick("google") });
  });

  test("a role reset to its default stays reset while nobody changed it", () => {
    const google = [storedRow("google")];
    const before = { chat: chatPick("google") };
    const rebased = (chat: ReturnType<typeof chatPick>) =>
      rebaseAIConfigDrafts({
        base: { providers: google, roleModels: before },
        current: { providers: google, roleModels: {} },
        stored: { providers: google, roleModels: { chat } },
      }).roleModels;
    expect(rebased(before.chat)).toEqual({});
    expect(rebased(chatPick("google", 1))).toEqual({
      chat: chatPick("google", 1),
    });
  });

  test("a rebased role keeps the member's offered pick and loses no stored one", async () => {
    const edited = fc.record({
      providers: fc.uniqueArray(fc.constantFrom(...PROVIDER_KEYS), {
        minLength: 1,
      }),
      picks: fc.record(
        Object.fromEntries(
          ROLE_KEYS.map((role) => [
            role,
            fc.constantFrom(
              undefined,
              ...PROVIDER_KEYS.flatMap((provider) =>
                getModelOptionsForRole({ source: { provider }, role })
                  .slice(0, 2)
                  .map((modelId) => ({ provider, modelId })),
              ),
            ),
          ]),
        ),
      ),
    });
    const configured = ({ providers: kept, picks }: EditedRoles) => {
      const providers = kept.map((provider) => storedRow(provider));
      return {
        providers,
        roleModels: retainRoleOverridesForProviders({
          providers,
          overrides: picks,
        }),
      };
    };
    type EditedRoles = {
      providers: CatalogProviderValue[];
      picks: RoleModelOverrides;
    };
    await assertProperty(
      "a rebased role keeps the member's offered pick and loses no stored one",
      fc.property(edited, edited, edited, (first, mine, theirs) => {
        const base = configured(first);
        const current = configured(mine);
        const stored = configured(theirs);
        const { providers, roleModels } = rebaseAIConfigDrafts({
          base,
          current,
          stored,
        });
        const offered = (overrides: RoleModelOverrides) =>
          retainRoleOverridesForProviders({ providers, overrides });
        const [before, own, now] = [base, current, stored].map((version) =>
          offered(version.roleModels),
        );
        expect(roleModels).toEqual(offered(roleModels));
        for (const role of ROLE_KEYS) {
          const untouched = Bun.deepEquals(
            current.roleModels[role],
            base.roleModels[role],
          );
          const picked = own?.[role];
          if (!untouched && picked !== undefined) {
            expect(roleModels[role]).toEqual(picked);
            continue;
          }
          // Only a reset of a model nobody changed leaves a stored one out.
          const reset =
            !untouched &&
            current.roleModels[role] === undefined &&
            mine.providers.some(
              (provider) => provider === base.roleModels[role]?.provider,
            ) &&
            Bun.deepEquals(before?.[role], now?.[role]);
          expect(roleModels[role]).toEqual(reset ? undefined : now?.[role]);
        }
      }),
    );
  });
});

/** A provider as the server stores it, with the key it never sends out. */
type ServerRow = {
  provider: "google" | "anthropic" | "azure_foundry" | "openai_compatible";
  key: string | undefined;
  /** Names the entry of the key; a new one each time a key is stored. */
  keyId: string | undefined;
  endpoint: string | undefined;
  region: "global" | "eu" | "ch" | undefined;
  workspace: string | undefined;
};

const readBack = (row: ServerRow): StoredProviderConfig => ({
  provider: row.provider,
  // The server's mask of every key as short as these.
  ...(row.key === undefined ? {} : { apiKeyMasked: "****" }),
  ...(row.key === undefined || row.keyId === undefined
    ? {}
    : { apiKeyId: row.keyId }),
  ...(row.endpoint === undefined ? {} : { endpoint: row.endpoint }),
  ...(row.region === undefined ? {} : { region: row.region }),
  ...(row.workspace === undefined
    ? {}
    : { anthropicWorkspaceId: row.workspace }),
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
      : providerDraftsFromStoredProviders(rows.map(readBack)),
  roleModels: {},
});

/** A row that waits for its key is saved once the key is typed. */
const withAwaitedKey = (
  draft: ProviderCredentialDraft,
): ProviderCredentialDraft =>
  needsKeyRetyped(draft)
    ? { ...draft, apiKey: "awaited-key", replacingKey: true }
    : draft;

/** What the server stores for a save: submitted fields over stored ones. */
const savedOver = (
  rows: readonly ServerRow[],
  drafts: readonly ProviderCredentialDraft[],
) =>
  serializeProviderDrafts(drafts.map(withAwaitedKey)).map((sent) => {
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
  /** `shared` is the address both admins may move to. */
  endpoint: "keep" | "own" | "shared";
  region: boolean;
  workspace: boolean;
};

const rowEdit = fc.record({
  removed: fc.boolean(),
  key: fc.constantFrom("keep", "type", "remove", "type-and-clear"),
  endpoint: fc.constantFrom("keep", "own", "shared"),
  region: fc.boolean(),
  workspace: fc.boolean(),
}) satisfies fc.Arbitrary<RowEdit>;

const SHARED_ENDPOINT = "https://shared.example.com/v1";

/** Another admin's edit, already stored. */
const storeEdit = (row: ServerRow, edit: RowEdit): ServerRow[] => {
  if (edit.removed) {
    return [];
  }
  let { key, keyId } = row;
  if (edit.key === "type") {
    key = "their-key";
    // A key stored without an id may be followed by another one without.
    keyId = row.keyId === undefined ? undefined : "their-id";
  }
  if (edit.key === "remove" && row.provider === "openai_compatible") {
    key = undefined;
    keyId = undefined;
  }
  return [
    {
      ...row,
      key,
      keyId,
      endpoint:
        row.endpoint === undefined
          ? undefined
          : movedTo(edit, "https://theirs.example.com/v1", row.endpoint),
      region: edit.region && row.region !== undefined ? "eu" : row.region,
      workspace:
        edit.workspace && row.provider === "anthropic"
          ? "wrk_theirs"
          : row.workspace,
    },
  ];
};

const movedTo = ({ endpoint }: RowEdit, own: string, before: string) =>
  ({ keep: before, own, shared: SHARED_ENDPOINT })[endpoint];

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
  if ("endpoint" in next) {
    next = {
      ...next,
      endpoint: movedTo(edit, "https://mine.example.com/v1", next.endpoint),
    };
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
  keyId: "first-id",
  endpoint: "https://first.example.com/v1",
  region: undefined,
  workspace: undefined,
};
const HOSTED = {
  key: "first-key",
  keyId: "first-id",
  endpoint: undefined,
  region: "global",
  workspace: undefined,
} as const;

const serverRow = fc.constantFrom<ServerRow>(
  { ...HOSTED, provider: "google" },
  { ...HOSTED, provider: "anthropic", workspace: "wrk_first" },
  { ...OWN_SERVER, provider: "azure_foundry" },
  { ...OWN_SERVER, provider: "openai_compatible" },
  {
    ...OWN_SERVER,
    provider: "openai_compatible",
    key: undefined,
    keyId: undefined,
  },
  { ...HOSTED, provider: "google", keyId: undefined },
  { ...OWN_SERVER, provider: "openai_compatible", keyId: undefined },
);

describe("two admins editing one provider", () => {
  const compatible = {
    provider: "openai_compatible",
    key: undefined,
    keyId: undefined,
    endpoint: "https://first.example.com/v1",
    region: undefined,
    workspace: undefined,
  } as const satisfies ServerRow;

  test("a server opened without a key keeps the key stored for it meanwhile", () => {
    const base = draftsOf([compatible]);
    const now = [{ ...compatible, key: "their-key", keyId: "their-id" }];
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
      keyId: "first-id",
    } as const satisfies ServerRow;
    const base = draftsOf([azure]);
    const now = [
      {
        ...azure,
        key: "their-key",
        keyId: "their-id",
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
    const row = { ...compatible, key: "first-key", keyId: "first-id" };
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
      stored: draftsOf([{ ...row, key: "their-key", keyId: "their-id" }]),
    });
    expect(hasUsableProviderDrafts(providers)).toBe(false);
    expect(
      hasUsableProviderDrafts(
        providers.map((draft) => ({ ...draft, apiKey: "my-key" })),
      ),
    ).toBe(true);
  });

  test("a key typed here waits to be typed again when its address was moved", () => {
    const row = { ...compatible, key: "first-key", keyId: "first-id" };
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
      stored: draftsOf([{ ...theirs, key: "their-key", keyId: "their-id" }]),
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

  test("a saved key is asked for again while the row shows another address", () => {
    const row = { ...compatible, key: "first-key", keyId: "first-id" };
    for (const { provider, endpoint } of [
      {
        provider: "azure_foundry",
        endpoint: "https://first.openai.azure.com/openai",
      },
      { provider: "openai_compatible", endpoint: row.endpoint },
    ] as const) {
      const [draft] = draftsOf([{ ...row, provider, endpoint }]).providers;
      if (draft === undefined || !("endpoint" in draft)) {
        return panic("The provider has no address");
      }
      const moved = { ...draft, endpoint: "https://mine.example.com/v1" };
      expect(asksForKey(draft)).toBe(false);
      expect(needsKeyRetyped(moved)).toBe(true);
      expect(hasUsableProviderDrafts([moved])).toBe(false);
      expect(isProviderDraftReadyToCheck(moved)).toBe(false);
      expect(hasUsableProviderDrafts([{ ...moved, apiKey: "my-key" }])).toBe(
        true,
      );
      expect(asksForKey({ ...moved, endpoint: draft.endpoint })).toBe(false);
      expect(asksForKey({ ...draft, endpoint: `${draft.endpoint}/` })).toBe(
        false,
      );
    }
    return undefined;
  });

  test("a removed key the other admin replaced meanwhile is kept", () => {
    const row = { ...compatible, key: "first-key", keyId: "first-id" };
    const base = draftsOf([row]);
    const now = [{ ...row, key: "their-key", keyId: "their-id" }];
    const { providers } = rebaseAIConfigDrafts({
      base,
      current: {
        ...base,
        providers: base.providers.map((draft) => ({
          ...draft,
          replacingKey: true,
        })),
      },
      stored: draftsOf(now),
    });
    expect(savedOver(now, providers)).toMatchObject([{ key: "their-key" }]);
  });

  test("the saved key can be kept again once the row shows its address", () => {
    const row = { ...compatible, key: "first-key", keyId: "first-id" };
    const theirs = { ...row, key: "their-key", keyId: "their-id" };
    const base = draftsOf([row]);
    const [waiting] = rebaseAIConfigDrafts({
      base,
      current: {
        ...base,
        providers: base.providers.map((draft) => ({
          ...draft,
          endpoint: "https://mine.example.com/v1",
        })),
      },
      stored: draftsOf([theirs]),
    }).providers;
    if (waiting === undefined) {
      return panic("The edited server is gone");
    }
    expect(asksForKey(waiting)).toBe(true);
    expect(canKeepSavedKey(waiting)).toBe(false);
    const back = { ...waiting, endpoint: theirs.endpoint };
    expect(asksForKey(back)).toBe(false);
    expect(hasUsableProviderDrafts([back])).toBe(true);
    expect(savedOver([theirs], [back])).toMatchObject([
      { key: "their-key", endpoint: theirs.endpoint },
    ]);
    const asked = { ...back, replacingKey: true, apiKey: "half-typed" };
    expect(canKeepSavedKey(asked)).toBe(true);
    expect(withSavedKey(asked)).toMatchObject({
      apiKey: "",
      replacingKey: false,
    });
    return undefined;
  });

  test("a rebased AI configuration save changes only the member's own fields", async () => {
    await assertProperty(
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
        const myEndpoint =
          mine.endpoint === "keep" || first.endpoint === undefined
            ? undefined
            : movedTo(mine, "https://mine.example.com/v1", first.endpoint);
        const endpointEdited = myEndpoint !== undefined;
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
        // Without an id nothing tells the key from another one.
        const keyUnknown =
          stored.key !== undefined && stored.keyId === undefined;
        const theirsChanged =
          keyUnknown || JSON.stringify(stored) !== JSON.stringify(first);
        if (mine.removed) {
          expect(providers).toHaveLength(theirsChanged ? 1 : 0);
          return;
        }
        expect(providers).toHaveLength(1);
        const [saved] = savedOver(now, providers);
        expect(saved).toMatchObject({
          provider: first.provider,
          endpoint: myEndpoint ?? stored.endpoint,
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
        const replaced =
          keyUnknown ||
          (stored.key !== undefined && stored.keyId !== first.keyId);
        const removes =
          !replaced &&
          base.providers.some((draft) => asksKeyRemoval(draft, mine));
        const theirsKept = removes ? undefined : stored.key;
        // A stored key is never saved for another address than its own.
        const awaited =
          theirsKept !== undefined && saved?.endpoint !== stored.endpoint;
        expect(hasUsableProviderDrafts(providers)).toBe(!awaited);
        expect(saved?.key).toBe(awaited ? "awaited-key" : theirsKept);
      }),
    );
  });
});

describe("an OpenAI-compatible server's key across edits and saves", () => {
  const ADDRESS = {
    first: "https://first.example.com/v1",
    firstWithSlash: "https://first.example.com/v1/",
    second: "https://second.example.com/v1",
  } as const;
  const MODEL = {
    id: "local",
    toolCalling: "supported",
    replyStart: "answer",
    contextWindowTokens: 32_000,
  } as const;
  type StoredServer = { key: string | undefined; address: string };
  type Row = OpenAICompatibleProviderDraft;
  const withoutSlash = (address: string) => address.replace(/\/$/u, "");
  const rowsOf = (stored: StoredServer | undefined): Row[] =>
    stored === undefined
      ? []
      : providerDraftsFromStoredProviders([
          {
            provider: "openai_compatible",
            ...(stored.key === undefined
              ? {}
              : { apiKeyMasked: "****", apiKeyId: stored.key }),
            endpoint: stored.address,
            openAICompatibleModels: { status: "validated", models: [MODEL] },
          },
        ]).flatMap((row) =>
          row.provider === "openai_compatible" ? [row] : [],
        );

  /** What the row tells the member about its key. */
  const shownKey = (row: Row, stored: StoredServer | undefined) => {
    if (row.apiKey.trim().length > 0) {
      return row.apiKey.trim();
    }
    return asksForKey(row) ? undefined : stored?.key;
  };

  type RowAction =
    "remove" | "add" | "type" | "clear" | "replace" | "cancel" | "noKey";
  const edits: Record<RowAction, (rows: Row[], key: string) => Row[]> = {
    remove: () => [],
    add: (rows) =>
      rows.length > 0
        ? rows
        : [
            {
              ...createProviderCredentialDraft("openai_compatible"),
              endpoint: ADDRESS.first,
              models: [MODEL],
            },
          ],
    // As typing into the key field does, a blank value included.
    type: (rows, key) =>
      rows.map((row) =>
        asksForKey(row)
          ? { ...row, apiKey: key, replacingKey: true, keyEntry: undefined }
          : row,
      ),
    clear: (rows) =>
      rows.map((row) =>
        asksForKey(row) && row.apiKey.length > 0
          ? { ...row, apiKey: "", replacingKey: true, keyEntry: undefined }
          : row,
      ),
    replace: (rows) =>
      rows.map((row) =>
        asksForKey(row) ? row : { ...row, replacingKey: true },
      ),
    cancel: (rows) =>
      rows.map((row) => (canKeepSavedKey(row) ? withSavedKey(row) : row)),
    noKey: (rows) =>
      rows.map((row) => (needsKeyRetyped(row) ? withoutKey(row) : row)),
  };

  /** Runs a save if the form offers one, and answers with what is stored. */
  const save = (rows: Row[], stored: StoredServer | undefined) => {
    const [row] = rows;
    if (row === undefined) {
      return undefined;
    }
    const shown = shownKey(row, stored);
    const [sent] = serializeProviderDrafts(rows);
    if (sent?.provider !== "openai_compatible") {
      return panic("The server's row was not sent");
    }
    const address = withoutSlash(sent.endpoint ?? "");
    const key = sent.apiKey === null ? undefined : (sent.apiKey ?? stored?.key);
    // The server takes no kept key for an address it was not entered for.
    expect(
      sent.apiKey === undefined &&
        stored?.key !== undefined &&
        address !== stored.address,
    ).toBe(false);
    expect(key).toBe(shown);
    return { key, address };
  };

  test("a server's row shows what a save does with its key, and none blocks a save for good", async () => {
    const step = fc.oneof(
      fc.record({ type: fc.constantFrom(...keysOf(edits)) }),
      fc.record({
        type: fc.constant("move" as const),
        address: fc.constantFrom(...Object.values(ADDRESS)),
      }),
      fc.constant({ type: "save" as const }),
    );
    await assertProperty(
      "a server's row shows what a save does with its key, and none blocks a save for good",
      fc.property(fc.array(step, { maxLength: 14 }), (steps) => {
        let stored: StoredServer | undefined;
        let rows: Row[] = [];
        for (const [index, taken] of steps.entries()) {
          if (taken.type === "move") {
            rows = rows.map((row) => ({ ...row, endpoint: taken.address }));
          } else if (taken.type !== "save") {
            rows = edits[taken.type](rows, `key-${index}`);
          }
          for (const row of rows) {
            const [saved] = rowsOf(stored);
            // No change to save means the row shows what is stored.
            if (!hasProviderCredentialChanges({ draft: row, stored: saved })) {
              expect(shownKey(row, stored)).toBe(stored?.key);
            }
            // Only the key of a new address is waited for, and it can be none.
            if (!hasUsableProviderDrafts([row])) {
              expect(needsKeyRetyped(row)).toBe(true);
              expect(withoutSlash(row.endpoint)).not.toBe(stored?.address);
              expect(save([withoutKey(row)], stored)?.key).toBeUndefined();
            }
          }
          if (
            taken.type === "save" &&
            (rows.length === 0 || hasUsableProviderDrafts(rows))
          ) {
            stored = save(rows, stored);
            rows = rowsOf(stored);
          }
        }
      }),
    );
  });

  test("a server added again without a key replaces the stored one's key", () => {
    const stored = { key: "first-key", address: ADDRESS.first };
    for (const address of Object.values(ADDRESS)) {
      const rows = edits
        .add([], "")
        .map((row) => ({ ...row, endpoint: address }));
      expect(serializeProviderDrafts(rows)).toMatchObject([{ apiKey: null }]);
      expect(save(rows, stored)?.key).toBeUndefined();
    }
  });
});

type OpenAIDecision = Extract<StoredDecisionModel, { provider: "openai" }>;

describe("two admins editing the decision model", () => {
  const separate = {
    provider: "openai",
    modelId: "first-model",
    region: "eu",
    apiKeyMasked: "****",
    apiKeyId: "first-id",
  } as const satisfies OpenAIDecision;
  const theirKey = { apiKeyMasked: "****", apiKeyId: "their-id" };
  const withoutId = {
    provider: "openai",
    modelId: "first-model",
    region: "eu",
    apiKeyMasked: "****",
  } as const satisfies OpenAIDecision;
  const editOf = (
    base: OpenAIDecision,
    changes: Partial<{
      apiKey: string;
      modelId: string;
      region: "eu" | "global";
      keyMode: "reuse" | "override";
    }>,
  ): DecisionModelState => {
    const draft = decisionModelDraft({
      state: { kind: "untouched" },
      stored: base,
    });
    return draft?.provider === "openai"
      ? {
          kind: "set",
          provider: "openai",
          apiKey: changes.apiKey ?? "",
          modelId: changes.modelId ?? draft.modelId,
          region: changes.region ?? draft.region,
          keyMode: changes.keyMode ?? draft.keyMode,
        }
      : panic("The decision model runs on OpenAI");
  };

  test("an edited model keeps the region and the key stored meanwhile", () => {
    const stored = {
      ...separate,
      ...theirKey,
      region: "global",
    } as const satisfies OpenAIDecision;
    const state = rebaseDecisionModel({
      base: separate,
      state: editOf(separate, { modelId: "my-model" }),
      stored,
    });
    expect(hasUsableDecisionModel({ state, stored })).toBe(true);
    expect(serializeDecisionModel(state)).toEqual({
      provider: "openai",
      region: "global",
      modelId: "my-model",
    });
  });

  test("a region edited here waits for its own key when the stored one was replaced", () => {
    const stored = { ...separate, ...theirKey };
    const state = rebaseDecisionModel({
      base: separate,
      state: editOf(separate, { region: "global" }),
      stored,
    });
    expect(hasUsableDecisionModel({ state, stored })).toBe(false);
    expect(canKeepSavedDecisionKey({ state, stored })).toBe(false);
    if (state.kind !== "set" || state.provider !== "openai") {
      return panic("The edit is gone");
    }
    expect(
      canKeepSavedDecisionKey({ state: { ...state, region: "eu" }, stored }),
    ).toBe(true);
    expect(
      hasUsableDecisionModel({ state: { ...state, apiKey: "my-key" }, stored }),
    ).toBe(true);
    return undefined;
  });

  test("an edit of a provider someone else left, and a removal of a model they changed, give way", () => {
    const typesafe = {
      provider: "typesafe",
      modelId: "their-model",
      ...theirKey,
    } as const satisfies StoredDecisionModel;
    for (const state of [
      editOf(separate, { modelId: "my-model" }),
      { kind: "cleared" } as const,
    ]) {
      expect(
        rebaseDecisionModel({ base: separate, state, stored: typesafe }),
      ).toEqual({ kind: "untouched" });
    }
    const chosen = createDecisionModelState("openai");
    expect(
      rebaseDecisionModel({ base: null, state: chosen, stored: typesafe }),
    ).toEqual(chosen);
    expect(
      rebaseDecisionModel({
        base: separate,
        state: { kind: "cleared" },
        stored: { ...separate },
      }),
    ).toEqual({ kind: "cleared" });
  });

  test("a removal and a turn to the shared key spare a key without an id", () => {
    const typesafe = {
      provider: "typesafe",
      modelId: "first-model",
      apiKeyMasked: "****",
    } as const satisfies StoredDecisionModel;
    for (const base of [withoutId, typesafe]) {
      expect(
        rebaseDecisionModel({
          base,
          state: { kind: "cleared" },
          stored: { ...base },
        }),
      ).toEqual({ kind: "untouched" });
    }
    const turnToShared = (base: OpenAIDecision) =>
      serializeDecisionModel(
        rebaseDecisionModel({
          base,
          state: editOf(base, { keyMode: "reuse" }),
          stored: { ...base },
        }),
      );
    expect(turnToShared(withoutId)).not.toHaveProperty("apiKey");
    expect(turnToShared(separate)).toMatchObject({ apiKey: null });
  });

  test("a rebased decision model changes only the member's own fields", async () => {
    const edit = fc.record({
      model: fc.boolean(),
      region: fc.boolean(),
      key: fc.constantFrom("keep", "type", "reuse"),
    });
    const shared = {
      provider: "openai",
      modelId: "first-model",
      region: "eu",
    } as const satisfies OpenAIDecision;
    await assertProperty(
      "a rebased decision model changes only the member's own fields",
      fc.property(
        fc.constantFrom<OpenAIDecision>(separate, shared, withoutId),
        edit,
        edit,
        (base, mine, theirs) => {
          const stored: OpenAIDecision = {
            ...{
              keep: base,
              type:
                base.apiKeyMasked !== undefined && base.apiKeyId === undefined
                  ? { apiKeyMasked: "****" }
                  : theirKey,
              reuse: {},
            }[theirs.key],
            provider: "openai",
            modelId: theirs.model ? "their-model" : base.modelId,
            region: theirs.region ? "global" : base.region,
          };
          const state = rebaseDecisionModel({
            base,
            state: editOf(base, {
              ...(mine.model ? { modelId: "my-model" } : {}),
              ...(mine.region ? { region: "global" } : {}),
              ...(mine.key === "type"
                ? { apiKey: "my-key", keyMode: "override" }
                : {}),
              ...(mine.key === "reuse" ? { keyMode: "reuse" } : {}),
            }),
            stored,
          });
          const sent = serializeDecisionModel(state);
          if (sent?.provider !== "openai") {
            return panic("The decision model left its provider");
          }
          expect(sent.modelId).toBe(mine.model ? "my-model" : stored.modelId);
          expect(sent.region).toBe(mine.region ? "global" : stored.region);

          const usable = hasUsableDecisionModel({
            state,
            stored,
            hasOpenAIKey: true,
          });
          if (mine.key === "type") {
            // A key typed for one region never goes to another.
            const stands = mine.region || stored.region === base.region;
            expect(usable).toBe(stands);
            expect(sent.apiKey).toBe(stands ? "my-key" : undefined);
            return undefined;
          }
          const replaced =
            stored.apiKeyMasked !== undefined &&
            (stored.apiKeyId === undefined ||
              stored.apiKeyId !== base.apiKeyId);
          const reuses =
            stored.apiKeyMasked === undefined ||
            (mine.key === "reuse" && !replaced);
          expect(sent.apiKey).toBe(reuses ? null : undefined);
          expect(usable).toBe(
            reuses || !replaced || sent.region === stored.region,
          );
          return undefined;
        },
      ),
    );
  });
});

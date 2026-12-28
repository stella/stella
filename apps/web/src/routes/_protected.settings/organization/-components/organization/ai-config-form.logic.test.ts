import { expect, test } from "bun:test";

import { ABSENT_AI_CONFIG_REVISION } from "@stll/api-contract/organization-ai-config";

import {
  aiAvailableResponse,
  aiUnavailableResponse,
} from "@/__fixtures__/ai-availability";
import {
  createDecisionModelState,
  createProviderCredentialDraft,
} from "@/components/ai-config-role-models.logic";

import {
  aiSaveBarState,
  canSaveAIConfig,
  deriveInitialAIConfig,
  providerModes,
  resolveProviderKeyNeed,
  sameProviderSet,
  savedEverySection,
} from "./ai-config-form.logic";

test.each([
  { credential: "stored" },
  { credential: "new" },
  { credential: "replacement" },
  { credential: "blank" },
  { credential: "removed" },
])(
  "decision key reuse follows the current OpenAI credential: $credential",
  ({ credential }) => {
    const draft = createProviderCredentialDraft("openai");
    const providers =
      credential === "removed"
        ? [{ ...createProviderCredentialDraft("google"), apiKey: "key" }]
        : [
            {
              ...draft,
              apiKey:
                credential === "new" || credential === "replacement"
                  ? "key"
                  : "",
              apiKeyMasked:
                credential === "stored" || credential === "replacement"
                  ? "****"
                  : undefined,
              replacingKey: credential === "replacement",
            },
          ];
    const expected = credential !== "blank" && credential !== "removed";
    const decisionState = createDecisionModelState("openai");
    expect(
      canSaveAIConfig({
        providers,
        roleModels: {},
        decisionState,
        storedDecision: null,
      }),
    ).toBe(expected);
    expect(
      canSaveAIConfig({
        providers,
        roleModels: {},
        decisionState: { kind: "untouched" },
        storedDecision: {
          provider: "openai",
          modelId: "gpt-6-luna",
          region: "eu",
        },
      }),
    ).toBe(expected);
  },
);

test("an organization without keys starts with no provider rows", () => {
  expect(
    deriveInitialAIConfig({
      revision: ABSENT_AI_CONFIG_REVISION,
      configured: false,
      defaultModels: {
        chat: null,
        fast: null,
        reasoning: null,
        pdf: null,
        browse: null,
      },
      providerDefaultModels: [],
      instanceProvisioned: true,
      decisionInstanceProvisioned: false,
      verificationDecisionModel: { enabled: false, available: false },
      lawSuggestions: {
        enabled: false,
        available: false,
        writer: null,
        usedUpToday: null,
      },
    }).providers,
  ).toEqual([]);
});

test.each([
  { configured: true, availability: undefined, expected: "ownKeys" },
  { configured: false, availability: undefined, expected: "unknown" },
  {
    configured: false,
    availability: aiAvailableResponse(),
    expected: "builtIn",
  },
  {
    configured: false,
    availability: aiUnavailableResponse(),
    expected: "keyRequired",
  },
  {
    configured: false,
    availability: aiUnavailableResponse({
      unavailableReason: "own_key_required",
    }),
    expected: "keyRequired",
  },
  {
    configured: false,
    availability: aiUnavailableResponse({
      unavailableReason: "member_assignment_required",
    }),
    expected: "unknown",
  },
  {
    configured: false,
    availability: aiUnavailableResponse({ unavailableReason: "unreadable" }),
    expected: "unknown",
  },
  { configured: false, availability: "reading", expected: "reading" },
  { configured: true, availability: "reading", expected: "ownKeys" },
] as const)(
  "key need: configured , .unavailableReason ->",
  ({ configured, availability, expected }) => {
    expect(resolveProviderKeyNeed({ configured, availability })).toBe(expected);
  },
);

test("a provider serves the modes whose model it supplies, in mode order", () => {
  const selections = {
    chat: { provider: "anthropic", modelId: "a" },
    fast: { provider: "google", modelId: "g" },
    reasoning: { provider: "anthropic", modelId: "a" },
    pdf: null,
    browse: null,
  } as const;
  expect(providerModes(selections, "anthropic")).toEqual(["chat", "reasoning"]);
  expect(providerModes(selections, "google")).toEqual(["fast"]);
  expect(providerModes(selections, "openai")).toEqual([]);
});

test("provider sets compare by provider, not order", () => {
  const google = createProviderCredentialDraft("google");
  const anthropic = createProviderCredentialDraft("anthropic");
  expect(sameProviderSet([google, anthropic], [anthropic, google])).toBe(true);
  expect(sameProviderSet([google], [google, anthropic])).toBe(false);
  expect(sameProviderSet([google], [anthropic])).toBe(false);
});

test("an organization on Azure deployments alone saves once each mode has a deployment", () => {
  const azure = {
    ...createProviderCredentialDraft("azure_foundry"),
    apiKey: "a".repeat(32),
    endpoint: "https://fixture.openai.azure.com/openai/v1",
    deployments: [
      { name: "contracts-gpt", family: "openai" },
      { name: "contracts-mini", family: "openai" },
    ],
  } as const;
  const canSave = (
    roleModels: Parameters<typeof canSaveAIConfig>[0]["roleModels"],
  ) =>
    canSaveAIConfig({
      providers: [azure],
      roleModels,
      decisionState: { kind: "untouched" },
      storedDecision: null,
    });
  const gpt = { provider: "azure_foundry", modelId: "contracts-gpt" } as const;
  expect(canSave({})).toBe(false);
  expect(canSave({ chat: gpt, fast: gpt })).toBe(false);
  expect(canSave({ chat: gpt, fast: gpt, reasoning: gpt })).toBe(true);
  // Without a deployment listed, no pick can be valid.
  expect(
    canSaveAIConfig({
      providers: [{ ...azure, deployments: [] }],
      roleModels: { chat: gpt, fast: gpt, reasoning: gpt },
      decisionState: { kind: "untouched" },
      storedDecision: null,
    }),
  ).toBe(false);
});

test("one Save click reports saved only when a section saved and none failed", () => {
  expect(savedEverySection(["saved"])).toBe(true);
  expect(savedEverySection(["saved", "unchanged", "saved"])).toBe(true);
  expect(savedEverySection(["saved", "failed"])).toBe(false);
  expect(savedEverySection(["failed"])).toBe(false);
  expect(savedEverySection(["unchanged"])).toBe(false);
  expect(savedEverySection([])).toBe(false);
});

test("the save bar names unsaved sections only while there are some", () => {
  for (const refused of [false, true]) {
    // Every section can be saved before the whole save has ended.
    for (const unsavedSections of [[], ["providers"]]) {
      expect(
        aiSaveBarState({ saving: true, refused, unsavedSections }),
      ).toEqual({ type: "saving" });
    }
    expect(
      aiSaveBarState({ saving: false, refused, unsavedSections: [] }),
    ).toEqual({ type: "hidden" });
  }
  const unsavedSections = ["providers", "deepl"];
  expect(
    aiSaveBarState({ saving: false, refused: true, unsavedSections }),
  ).toEqual({ type: "refused" });
  expect(
    aiSaveBarState({ saving: false, refused: false, unsavedSections }),
  ).toEqual({ type: "unsaved", sections: ["providers", "deepl"] });
});

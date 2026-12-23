import { describe, expect, expectTypeOf, test } from "bun:test";

import { createProviderCredentialDraft } from "@/components/ai-config-role-models.logic";
import {
  fingerprintProviderDraft,
  isProviderRowConfirmed,
  providerValidationBody,
  servesRequiredRoles,
  unservedOptionalRoles,
} from "@/routes/onboarding/-components/steps/ai-step.logic";
import type { RowState } from "@/routes/onboarding/-components/steps/ai-step.logic";

describe("AI provider check", () => {
  test("binds key fingerprints to validation states", () => {
    const fingerprintedStates = [
      { status: "checking", savedKey: "checking-key" },
      { status: "valid", savedKey: "valid-key" },
      { status: "invalid", savedKey: "invalid-key", refusal: null },
    ] as const satisfies readonly RowState[];

    // A validation result must identify the key it checked.
    expectTypeOf<{ status: "valid" }>().not.toExtend<RowState>();
    // Idle rows must not retain a stale validated fingerprint.
    expectTypeOf<{
      status: "idle";
      savedKey: "stale";
    }>().not.toExtend<RowState>();

    expect(
      fingerprintedStates.every((state) => state.savedKey.length > 0),
    ).toBe(true);
  });

  test("treats a stored masked credential as confirmed", () => {
    const google = {
      ...createProviderCredentialDraft("google"),
      apiKeyMasked: "••••1234",
    };

    expect(isProviderRowConfirmed(google, { status: "idle" })).toBe(true);
  });
});

describe("AI provider roles", () => {
  test("every model group needs a provider but the optional ones", () => {
    expect(servesRequiredRoles(["google"])).toBe(true);
    expect(servesRequiredRoles([])).toBe(false);
    // No Mistral model reads PDFs: PDF reading is optional, so the step
    // continues and says it stays unavailable.
    expect(servesRequiredRoles(["mistral"])).toBe(true);
    expect(unservedOptionalRoles(["mistral"])).toEqual(["pdf"]);
    expect(servesRequiredRoles(["mistral", "openai"])).toBe(true);
  });
});

describe("OpenAI-compatible server check", () => {
  const QWEN = {
    id: "qwen3:32b",
    toolCalling: "supported",
    replyStart: "reasoning",
    contextWindowTokens: 40_960,
  } as const;
  const ready = {
    ...createProviderCredentialDraft("openai_compatible"),
    endpoint: " https://llm.internal.test/v1 ",
    models: [QWEN],
  };

  test("an own server alone finishes onboarding, with PDF reading left unserved", () => {
    expect(servesRequiredRoles(["openai_compatible"])).toBe(true);
    expect(unservedOptionalRoles(["openai_compatible"])).toEqual(["pdf"]);
    expect(unservedOptionalRoles(["openai_compatible", "google"])).toEqual([]);
  });

  test("a stored keyless server is confirmed once its models are validated", () => {
    const stored = {
      ...ready,
      endpoint: "https://llm.internal.test/v1",
      savedModels: "validated",
    } as const;

    expect(stored.apiKeyMasked).toBeUndefined();
    expect(isProviderRowConfirmed(stored, { status: "idle" })).toBe(true);
    // A stored server whose models still need a check, or a new key typed
    // in, is checked again first.
    expect(
      isProviderRowConfirmed(
        { ...stored, savedModels: "needs-validation" },
        { status: "idle" },
      ),
    ).toBe(false);
    expect(
      isProviderRowConfirmed(
        { ...stored, apiKey: "new-key" },
        { status: "idle" },
      ),
    ).toBe(false);
    // A server never saved is not, until its check passes.
    expect(isProviderRowConfirmed(ready, { status: "idle" })).toBe(false);
    expect(
      isProviderRowConfirmed(ready, {
        status: "valid",
        savedKey: fingerprintProviderDraft(ready) ?? "",
      }),
    ).toBe(true);
  });

  test("checks the address and models with no key, and sends a typed key", () => {
    expect(providerValidationBody(ready)).toEqual({
      provider: "openai_compatible",
      endpoint: "https://llm.internal.test/v1",
      models: [QWEN],
    });
    expect(
      providerValidationBody({ ...ready, apiKey: " sk-local-1 " }),
    ).toMatchObject({ apiKey: "sk-local-1" });
    // Nothing is checked until the address and a complete model are there.
    expect(providerValidationBody({ ...ready, endpoint: "" })).toBeNull();
    expect(
      providerValidationBody({
        ...ready,
        models: [{ ...QWEN, contextWindowTokens: null }],
      }),
    ).toBeNull();
  });

  test("an edit to the address, a model or the key asks for a new check", () => {
    const checked = fingerprintProviderDraft(ready);
    expect(checked).not.toBeNull();
    const edits = [
      { ...ready, endpoint: "https://llm.internal.test/openai/v1" },
      { ...ready, models: [{ ...QWEN, toolCalling: "unsupported" as const }] },
      { ...ready, apiKey: "sk-local-1" },
    ];
    for (const edited of edits) {
      expect(fingerprintProviderDraft(edited)).not.toBe(checked);
    }
    expect(
      fingerprintProviderDraft({ ...ready, endpoint: ` ${ready.endpoint}` }),
    ).toBe(checked);
  });

  test("a catalog provider is still checked by its key alone", () => {
    const google = createProviderCredentialDraft("google");
    expect(providerValidationBody(google)).toBeNull();
    expect(
      providerValidationBody({ ...google, apiKey: " AIza-key ", region: "eu" }),
    ).toEqual({ provider: "google", apiKey: "AIza-key", region: "eu" });
  });
});

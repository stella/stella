import { describe, expect, test } from "bun:test";

import { isOptionalModelOverrideGroup } from "@stll/ai-catalog";

import {
  createProviderCredentialDraft,
  isProviderRoleSupported,
  ROLE_KEYS,
} from "@/components/ai-config-role-models.logic";
import { KEY_ROW_PROVIDER_KEYS } from "@/components/ai-providers.logic";
import {
  fingerprintProviderDraft,
  isProviderDraftStarted,
  providerValidationBody,
} from "@/routes/onboarding/-components/steps/ai-step.logic";

test("one key is enough to start: every provider setup offers serves all a team needs", () => {
  for (const provider of KEY_ROW_PROVIDER_KEYS) {
    const unserved = ROLE_KEYS.filter(
      (role) =>
        !isOptionalModelOverrideGroup(role) &&
        !isProviderRoleSupported(provider, role),
    );
    expect({ provider, unserved }).toEqual({ provider, unserved: [] });
  }
});

test("a provider that was only picked holds nothing to save", () => {
  for (const provider of KEY_ROW_PROVIDER_KEYS) {
    const draft = createProviderCredentialDraft(provider);
    expect(isProviderDraftStarted(draft)).toBe(false);
    expect(isProviderDraftStarted({ ...draft, apiKey: "  " })).toBe(false);
    expect(isProviderDraftStarted({ ...draft, apiKey: "key" })).toBe(true);
  }
  // A server may take no key: its address is something to save too.
  expect(
    isProviderDraftStarted({
      ...createProviderCredentialDraft("openai_compatible"),
      endpoint: "https://llm.internal.test/v1",
    }),
  ).toBe(true);
});

test("a change anywhere in a key asks for a new check", () => {
  const google = createProviderCredentialDraft("google");
  const key = "AIza-sample-key-0123456789";
  const checked = fingerprintProviderDraft({ ...google, apiKey: key });
  for (let at = 0; at < key.length; at += 1) {
    const edited = `${key.slice(0, at)}#${key.slice(at + 1)}`;
    expect(fingerprintProviderDraft({ ...google, apiKey: edited })).not.toBe(
      checked,
    );
  }
  expect(fingerprintProviderDraft({ ...google, apiKey: ` ${key} ` })).toBe(
    checked,
  );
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

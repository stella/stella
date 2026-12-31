import { expect, test } from "bun:test";

import {
  AI_ERROR_KINDS,
  aiRunFailure,
  isFixedInAISettings,
} from "@stll/api-contract/ai-errors";
import { ORGANIZATION_AI_PROVIDER_BRANDS } from "@stll/api-contract/organization-ai-provider-brands";

import { CATALOGS } from "@/i18n/catalogs";
import {
  accountFailure,
  CHAT_FAILURE_KEYS,
  chatFailureStepsKey,
  storedFailureHarness,
  storedFailureProvider,
  storedTurnFailure,
  streamedFailureProvider,
  streamedTurnFailure,
} from "@/state/chat-failure";

// The phone cannot open stella desktop on the person's computer, so an
// agent to sign in or install says where in stella desktop that is.
test("an agent to sign in or install says where in stella desktop to fix it, and no other failure does", () => {
  const withSteps = AI_ERROR_KINDS.filter(
    (kind) => chatFailureStepsKey(kind) !== null,
  );
  expect(withSteps.toSorted()).toEqual([
    "local_runner_harness_unavailable",
    "local_runner_needs_login",
  ]);
  for (const kind of withSteps) {
    expect(chatFailureStepsKey(kind)).toBe("desktopSettingsSteps");
  }
});

test("a stored turn that failed for sign-in shows the way to stella desktop's settings", () => {
  const failure = storedTurnFailure({
    turnOutcome: { type: "failed", error: "local_runner_needs_login" },
  });
  expect(failure).toBe("local_runner_needs_login");
  const steps = failure === undefined ? null : chatFailureStepsKey(failure);
  expect(steps).toBe("desktopSettingsSteps");
  expect(steps === null ? null : CATALOGS.en.chat.localRun[steps]).toBe(
    "In stella desktop on your computer, open Settings › General › AI subscriptions.",
  );
});

test("a turn whose harness names why it stopped reads its next step, stored and streamed, in every locale", () => {
  for (const kind of [
    "local_runner_actions_unchecked",
    "local_runner_tools_unavailable",
    "local_runner_network_policy_unavailable",
  ] as const) {
    expect(
      storedTurnFailure({ turnOutcome: { type: "failed", error: kind } }),
    ).toBe(kind);
    expect(streamedTurnFailure(aiRunFailure(kind).message)).toBe(kind);
    for (const catalog of Object.values(CATALOGS)) {
      const text = catalog.chat.failure[CHAT_FAILURE_KEYS[kind]];
      expect(text.length).toBeGreaterThan(0);
      expect(text).not.toBe(catalog.chat.failure.aiUnknown);
    }
  }
  expect(
    CATALOGS.en.chat.failure[CHAT_FAILURE_KEYS.local_runner_actions_unchecked],
  ).toContain("Permissions");
  // A turn stored before these kinds existed keeps its own text.
  expect(
    storedTurnFailure({ turnOutcome: { type: "failed", error: "unknown" } }),
  ).toBe("unknown");
});

test("only a failure fixed in the AI settings names its provider, to whom may change them", () => {
  for (const failure of AI_ERROR_KINDS) {
    for (const mayChangeSettings of [true, false]) {
      expect({
        failure,
        named:
          accountFailure({ failure, mayChangeSettings, provider: "openai" }) !==
          null,
      }).toEqual({
        failure,
        named: mayChangeSettings && isFixedInAISettings(failure),
      });
    }
  }
});

test("a provider is named by its brand, a server of one's own by what it is, and one this build does not know not at all", () => {
  const nameOf = (provider: string | undefined) =>
    accountFailure({
      failure: "provider_billing",
      mayChangeSettings: true,
      provider,
    })?.name;
  for (const [provider, brand] of Object.entries(
    ORGANIZATION_AI_PROVIDER_BRANDS,
  )) {
    expect(nameOf(provider)).toEqual({ type: "brand", brand });
  }
  expect(nameOf("openai_compatible")).toEqual({
    type: "message",
    key: "openAICompatible",
  });
  for (const provider of ["some-new-provider", "toString", "", undefined]) {
    expect(nameOf(provider)).toBeUndefined();
  }
});

test("a stored failure names an agent this build knows, and no other", () => {
  for (const [harness, named] of [
    ["codex", "codex"],
    ["a-newer-agent", null],
    [7, null],
    [undefined, null],
  ] as const) {
    expect(
      storedFailureHarness({
        turnOutcome: {
          type: "failed",
          error: "local_runner_permissions_not_kept",
          harness,
        },
      }),
    ).toBe(named);
  }
  expect(
    storedFailureHarness({ turnOutcome: { type: "completed" } }),
  ).toBeNull();
});

test("a failure's provider is read alike from the stored turn and the stream, and a malformed one is none", () => {
  for (const [providerDiagnostic, provider] of [
    [{ provider: "openai", code: "a_newer_code", message: "x" }, "openai"],
    [{ provider: 1 }, undefined],
    ["openai", undefined],
    [undefined, undefined],
  ] as const) {
    expect(
      storedFailureProvider({
        turnOutcome: {
          type: "failed",
          error: "provider_billing",
          providerDiagnostic,
        },
      }),
    ).toBe(provider);
    expect(streamedFailureProvider({ providerDiagnostic })).toBe(provider);
  }
  expect(streamedFailureProvider(undefined)).toBeUndefined();
});

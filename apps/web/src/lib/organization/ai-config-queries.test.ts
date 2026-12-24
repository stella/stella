import { afterEach, describe, expect, setSystemTime, test } from "bun:test";

import type { OrganizationAIAvailability } from "@stll/api-contract/organization-ai-availability";
import { createTestState } from "@stll/test-state";

import {
  aiAvailableResponse,
  aiUnavailableResponse,
} from "@/__fixtures__/ai-availability";

// The query module imports the API client, which reads the API URL eagerly.
const state = createTestState({ file: import.meta.path, config: {} });
state.beforeAll(() => {
  state.setEnvIfAbsent("VITE_API_URL", "https://api.example.test");
});

const BOOLEAN_VALUES = [false, true] as const;
const instanceTransitions = (instanceProvisioned: boolean) =>
  [
    { current: instanceProvisioned, patch: {} },
    { current: !instanceProvisioned, patch: { instanceProvisioned } },
  ] as const;
const AVAILABILITY_TRANSITIONS = BOOLEAN_VALUES.flatMap((orgConfigured) =>
  BOOLEAN_VALUES.flatMap((instanceProvisioned) =>
    BOOLEAN_VALUES.flatMap((deferredServiceTierAvailable) =>
      instanceTransitions(instanceProvisioned).map(
        (transition) =>
          [
            orgConfigured,
            instanceProvisioned,
            deferredServiceTierAvailable,
            transition,
          ] as const,
      ),
    ),
  ),
);

const ANSWERED_AT = new Date("2026-12-01T09:00:00.000Z");
afterEach(() => {
  setSystemTime();
});

test("an answer that nothing runs AI is asked again soon, any other is kept", async () => {
  const { aiAvailabilityOptions } = await import("./ai-config-queries");
  const { QueryClient } = await import("@tanstack/react-query");
  const caller = { organizationId: "org", userId: "user" };
  const options = aiAvailabilityOptions(caller);
  const asksAgainAfter = async (
    answer: OrganizationAIAvailability,
    elapsedMs: number,
  ) => {
    const client = new QueryClient();
    setSystemTime(ANSWERED_AT);
    client.setQueryData(options.queryKey, answer);
    setSystemTime(new Date(ANSWERED_AT.getTime() + elapsedMs));
    let asked = false;
    await client.query({
      ...options,
      queryFn: async () => {
        asked = true;
        return answer;
      },
    });
    client.clear();
    return asked;
  };
  const nothing = aiUnavailableResponse();
  const onComputer = aiUnavailableResponse({ computer: { status: "ready" } });
  expect(await asksAgainAfter(nothing, 1000)).toBe(false);
  expect(await asksAgainAfter(nothing, 20_000)).toBe(true);
  expect(await asksAgainAfter(onComputer, 20_000)).toBe(false);
  expect(await asksAgainAfter(aiAvailableResponse(), 20_000)).toBe(false);
});

describe("cached AI availability after config mutations", () => {
  test.each(AVAILABILITY_TRANSITIONS)(
    "sets org=%p and instance=%p, preserves deferred=%p, with transition %p",
    async (
      orgConfigured,
      instanceProvisioned,
      deferredServiceTierAvailable,
      { current: currentInstanceProvisioned, patch },
    ) => {
      const { updateCachedAIAvailability } =
        await import("./ai-config-queries");
      const current = {
        available: !(currentInstanceProvisioned || orgConfigured),
        deferredServiceTierAvailable,
        unavailableReason:
          currentInstanceProvisioned || !orgConfigured
            ? null
            : ("provider_not_configured" as const),
        providerConfiguration: "allowed" as const,
        instanceProvisioned: currentInstanceProvisioned,
        mockAnswers: false,
        orgConfigured: !orgConfigured,
        computer: { status: "none" as const },
        computerActionKinds: [],
      };

      expect(
        updateCachedAIAvailability({
          current,
          ...patch,
          orgConfigured,
        }),
      ).toEqual({
        available: instanceProvisioned || orgConfigured,
        deferredServiceTierAvailable,
        unavailableReason:
          instanceProvisioned || orgConfigured
            ? null
            : ("provider_not_configured" as const),
        providerConfiguration: "allowed" as const,
        instanceProvisioned,
        mockAnswers: false,
        orgConfigured,
        computer: { status: "none" as const },
        computerActionKinds: [],
      });
    },
  );

  test("does not synthesize an unfetched server answer", async () => {
    const { updateCachedAIAvailability } = await import("./ai-config-queries");

    expect(
      updateCachedAIAvailability({
        current: undefined,
        instanceProvisioned: false,
        orgConfigured: true,
      }),
    ).toBeUndefined();
  });
});

describe("AI defaults preview cache", () => {
  test("keys previews by organization and ordered provider list", async () => {
    const { aiDefaultsPreviewOptions } = await import("./ai-config-queries");
    const googleThenAnthropic = aiDefaultsPreviewOptions({
      organizationId: "org-1",
      providers: ["google", "anthropic"],
    }).queryKey;
    expect(googleThenAnthropic).not.toEqual(
      aiDefaultsPreviewOptions({
        organizationId: "org-1",
        providers: ["anthropic", "google"],
      }).queryKey,
    );
    expect(googleThenAnthropic).not.toEqual(
      aiDefaultsPreviewOptions({
        organizationId: "org-2",
        providers: ["google", "anthropic"],
      }).queryKey,
    );
    expect(googleThenAnthropic).toEqual(
      aiDefaultsPreviewOptions({
        organizationId: "org-1",
        providers: ["google", "anthropic"],
      }).queryKey,
    );
  });
});

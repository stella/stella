import { Result } from "better-result";
import { describe, expect, spyOn, test } from "bun:test";
import * as v from "valibot";

import { TANSTACK_AI_PROVIDERS } from "@stll/ai-catalog";

import * as auth from "@/api/lib/auth";
import * as outbound from "@/api/lib/auth/authorized-outbound-fetch";
import * as rateLimit from "@/api/lib/rate-limit/validate-provider-rate-limit";
import { SafeOutboundFetchError } from "@/api/lib/safe-outbound-fetch";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";

import validateProvider, { validateProviderBody } from "./validate-provider";

type Context = Parameters<typeof validateProvider.handler>[0];

describe("provider settings validation", () => {
  for (const provider of TANSTACK_AI_PROVIDERS) {
    for (const region of ["eu", "ch"] as const) {
      test(`rejects unsupported settings for ${provider} (${region}) before probing`, async () => {
        const result = await validateProvider.handler(
          createTestHandlerContext<Context>({
            audit: NO_AUDIT,
            safeDb: NO_DB,
            scopedDb: NO_DB,
            body: { provider, region, apiKey: "test-key" },
          }),
        );
        expect(result).toMatchObject({
          code: 400,
          response: {
            code: "ai_config_provider_invalid",
            message: `The selected endpoint setting is not supported by ${provider}. Use global.`,
          },
        });
      });
    }
  }
});

test("workspace probe schema requires a safe nonempty header value", () => {
  const body = { provider: "anthropic", apiKey: "fixture-key" };
  expect(
    v.is(validateProviderBody, {
      ...body,
      anthropicWorkspaceId: "wrk_safe-ID_01",
    }),
  ).toBe(true);
  for (const anthropicWorkspaceId of [
    "",
    "wrk.fixture",
    "wrk_fixture\n",
    "wrk\tfixture",
    "wrk with space",
    "wrk/path",
  ]) {
    expect(v.is(validateProviderBody, { ...body, anthropicWorkspaceId })).toBe(
      false,
    );
  }
});

test("non-Anthropic workspace id is rejected before the provider probe", async () => {
  const result = await validateProvider.handler(
    createTestHandlerContext<Context>({
      audit: NO_AUDIT,
      safeDb: NO_DB,
      scopedDb: NO_DB,
      body: {
        provider: "google",
        apiKey: "fixture-key",
        anthropicWorkspaceId: "wrk_fixture",
      },
    }),
  );
  expect(result).toMatchObject({
    code: 400,
    response: {
      code: "ai_config_provider_invalid",
      message: "Workspace ID is supported only for Anthropic",
    },
  });
});

test("an unreachable provider returns a safe retryable response", async () => {
  const budget = spyOn(
    rateLimit,
    "consumeValidateProviderRateLimit",
  ).mockResolvedValue(true);
  const member = spyOn(auth, "isActiveOrganizationMember").mockResolvedValue(
    true,
  );
  const apiKey = "private-key-fixture";
  const probe = spyOn(outbound, "safeOutboundFetchBytes").mockResolvedValue(
    Result.err(new SafeOutboundFetchError({ message: apiKey, cause: "reset" })),
  );
  try {
    const result = await validateProvider.handler(
      createTestHandlerContext<Context>({
        audit: NO_AUDIT,
        safeDb: NO_DB,
        scopedDb: NO_DB,
        sessionScope: {
          signInScope: { kind: "independent" },
          type: "active-organization",
          sessionId: "session_test",
          organizationId: null,
        },
        body: { provider: "google", apiKey },
      }),
    );
    expect(result).toMatchObject({
      code: 502,
      response: { code: "ai_config_provider_unavailable", retryable: true },
    });
    expect(JSON.stringify(result)).not.toContain(apiKey);
  } finally {
    probe.mockRestore();
    member.mockRestore();
    budget.mockRestore();
  }
});

test("only an OpenAI-compatible server may be checked without a key, and only it takes models", async () => {
  const model = {
    id: "local-chat",
    toolCalling: "supported",
    replyStart: "answer",
    contextWindowTokens: 32_768,
  } as const;
  expect(
    v.is(validateProviderBody, {
      provider: "openai_compatible",
      endpoint: "https://models.example.com/v1",
      models: [model],
    }),
  ).toBe(true);
  for (const body of [
    { provider: "openai" },
    { provider: "google", apiKey: "test-key", models: [model] },
    { provider: "mistral", apiKey: "test-key", endpoint: "https://x.test/v1" },
  ] satisfies Context["body"][]) {
    const result = await validateProvider.handler(
      createTestHandlerContext<Context>({
        audit: NO_AUDIT,
        safeDb: NO_DB,
        scopedDb: NO_DB,
        body,
      }),
    );
    expect(result).toMatchObject({
      code: 400,
      response: { code: "ai_config_provider_invalid" },
    });
  }
});

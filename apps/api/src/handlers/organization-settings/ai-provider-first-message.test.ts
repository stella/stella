import { afterAll, beforeEach, describe, expect, test } from "bun:test";

import {
  BYOK_MODEL_OPTIONS,
  getModelRate,
  getStandardModelRate,
  MODEL_RATE_UNITS_PER_USD,
} from "@stll/ai-catalog";
import { PROVIDER_SETUP_ERROR_CODE } from "@stll/api-contract/provider-setup";

import {
  firstMessageModel,
  sendFirstMessage,
} from "@/api/handlers/organization-settings/ai-provider-first-message";
import type { ProbeFetch } from "@/api/lib/ai-provider-probe";
import { safeOutboundFetchBytes } from "@/api/lib/auth/authorized-outbound-fetch";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { HAPPY_PATH_TIMEOUT_MS } from "@/api/tests/test-timeouts";

const API_KEY = "fixture-first-message-key";
const PROVIDERS = ["openai", "openrouter"] as const;
type Provider = (typeof PROVIDERS)[number];

type Received = {
  method: string;
  path: string;
  authorization: string | null;
  body: unknown;
};

const received: Received[] = [];
let answer: () => Response | Promise<Response>;

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: async (request) => {
    received.push({
      method: request.method,
      path: new URL(request.url).pathname,
      authorization: request.headers.get("authorization"),
      body: await request.json(),
    });
    return await answer();
  },
});
afterAll(async () => {
  await server.stop(true);
});
beforeEach(() => {
  received.length = 0;
});

const origins: string[] = [];

/** The real transport, with the provider's origin served on loopback. */
const localProvider: ProbeFetch = async (options) => {
  const url = new URL(options.url);
  origins.push(url.origin);
  return await safeOutboundFetchBytes({
    ...options,
    url: new URL(`${url.pathname}${url.search}`, server.url),
    network: {
      type: "operator-private-origins",
      origins: [server.url.origin],
    },
  });
};

const send = async (provider: Provider, timeoutMs = HAPPY_PATH_TIMEOUT_MS) =>
  await sendFirstMessage({
    apiKey: API_KEY,
    fetchBytes: localProvider,
    permit: grantThirdPartyOutboundPermit(),
    provider,
    timeoutMs, // timeout: one test times out, the others pass the shared one
  });

const ANSWERED = {
  openai: () =>
    Response.json({
      object: "response",
      status: "incomplete",
      error: null,
      incomplete_details: { reason: "max_output_tokens" },
      output: [],
    }),
  openrouter: () =>
    Response.json({
      object: "chat.completion",
      choices: [
        {
          finish_reason: "length",
          message: { role: "assistant", content: "" },
        },
      ],
    }),
} as const satisfies Record<Provider, () => Response>;

const failure = (
  status: number,
  error: Record<string, unknown>,
  headers: Record<string, string> = {},
) => ({
  name: `${status} ${JSON.stringify(error)}`,
  reply: () => Response.json({ error }, { status, headers }),
});

const OPENROUTER_LIMIT_SOURCES = [
  "openrouter_guardrail_budget",
  "openrouter_workspace_budget",
  "openrouter_key_limit",
] as const;
const spentLimit = (source: string, resetsAt: string | null) =>
  failure(403, {
    code: 403,
    message: "Budget limit exceeded. $52.00 of $50.00 used.",
    metadata: { limit_source: source, resets_at: resetsAt },
  });

describe("the first message of a new key", () => {
  test("goes to the address the provider's chats use, as one short text", async () => {
    origins.length = 0;
    for (const provider of PROVIDERS) {
      answer = ANSWERED[provider];
      // An answer the limit cut off counts as one.
      expect(await send(provider)).toEqual({ valid: true });
    }
    expect(origins).toEqual([
      "https://api.openai.com",
      "https://openrouter.ai",
    ]);
    expect(received).toEqual([
      {
        method: "POST",
        path: "/v1/responses",
        authorization: `Bearer ${API_KEY}`,
        body: {
          model: firstMessageModel("openai"),
          input: "Reply with OK.",
          max_output_tokens: 16,
          store: false,
        },
      },
      {
        method: "POST",
        path: "/api/v1/chat/completions",
        authorization: `Bearer ${API_KEY}`,
        body: {
          model: firstMessageModel("openrouter"),
          messages: [{ role: "user", content: "Reply with OK." }],
          max_tokens: 16,
          provider: { allow_fallbacks: false },
        },
      },
    ]);
  });

  test("uses the cheapest offered model, far below a tenth of a cent", () => {
    const cost = (modelId: string): number => {
      const rate = getModelRate(modelId);
      if (rate === undefined) {
        return Number.POSITIVE_INFINITY;
      }
      const { inputPerMTok, outputPerMTok } = getStandardModelRate(rate);
      return (
        (16 * (inputPerMTok + outputPerMTok)) /
        1_000_000 /
        MODEL_RATE_UNITS_PER_USD
      );
    };
    for (const provider of PROVIDERS) {
      const chosen = cost(firstMessageModel(provider));
      expect(chosen).toBe(Math.min(...BYOK_MODEL_OPTIONS[provider].map(cost)));
      expect(chosen).toBeLessThan(0.0001);
    }
  });

  const refusals = [
    {
      provider: "openai",
      code: PROVIDER_SETUP_ERROR_CODE.openaiInsufficientQuota,
      ...failure(429, {
        type: "insufficient_quota",
        code: "insufficient_quota",
      }),
    },
    {
      provider: "openai",
      code: PROVIDER_SETUP_ERROR_CODE.openaiInsufficientQuota,
      ...failure(429, { code: "api_key_spend_limit_exceeded" }),
    },
    {
      provider: "openai",
      code: undefined,
      ...failure(401, { code: "invalid_api_key", message: `Bad ${API_KEY}` }),
    },
    {
      provider: "openrouter",
      code: PROVIDER_SETUP_ERROR_CODE.openrouterNoCredits,
      ...failure(402, { code: 402, message: "Insufficient credits" }),
    },
    {
      provider: "openrouter",
      code: PROVIDER_SETUP_ERROR_CODE.openrouterNoCredits,
      ...failure(200, { code: 402, message: "Insufficient credits" }),
    },
    {
      provider: "openrouter",
      code: undefined,
      ...failure(401, { code: 401, message: `Bad ${API_KEY}` }),
    },
    ...OPENROUTER_LIMIT_SOURCES.map(
      (source) =>
        ({
          provider: "openrouter",
          code: PROVIDER_SETUP_ERROR_CODE.openrouterNoCredits,
          ...spentLimit(source, null),
        }) as const,
    ),
  ] as const;
  test.each(refusals)(
    "$provider refusing with $name refuses the key",
    async ({ code, provider, reply }) => {
      answer = reply;
      const result = await send(provider);
      expect(result).toMatchObject({ valid: false });
      expect("code" in result ? result.code : undefined).toBe(code);
      expect(JSON.stringify(result)).not.toContain(API_KEY);
      expect(received).toHaveLength(1);
    },
  );

  const passing = [
    { provider: "openai", ...failure(429, { code: "rate_limit_exceeded" }) },
    { provider: "openai", ...failure(404, { code: "model_not_found" }) },
    {
      provider: "openai",
      ...failure(403, { code: "unsupported_country_region_territory" }),
    },
    { provider: "openai", ...failure(403, { code: "model_not_found" }) },
    { provider: "openrouter", ...failure(403, { code: 403 }) },
    { provider: "openai", ...failure(400, { code: "unsupported_parameter" }) },
    { provider: "openai", ...failure(500, { type: "server_error" }) },
    { provider: "openrouter", ...failure(429, { code: 429 }) },
    { provider: "openrouter", ...failure(502, { code: 502 }) },
    { provider: "openrouter", ...failure(503, { code: 503 }) },
    {
      provider: "openrouter",
      ...failure(402, { code: 402 }, { "retry-after": "5" }),
    },
    {
      provider: "openrouter",
      ...failure(402, {
        code: 402,
        metadata: { limit_source: "openrouter_in_flight_budget" },
      }),
    },
    ...OPENROUTER_LIMIT_SOURCES.map(
      (source) =>
        ({
          provider: "openrouter",
          ...spentLimit(source, "2026-10-12T00:00:00.000Z"),
        }) as const,
    ),
  ] as const;
  test.each(passing)(
    "$provider answering $name leaves the key accepted, sent once",
    async ({ provider, reply }) => {
      answer = reply;
      expect(await send(provider)).toEqual({ valid: true });
      expect(received).toHaveLength(1);
    },
  );

  test("no answer in time leaves the key accepted, sent once", async () => {
    const release = Promise.withResolvers<undefined>();
    answer = async () => {
      await release.promise;
      return Response.json({});
    };
    for (const provider of PROVIDERS) {
      received.length = 0;
      expect(await send(provider, 200)).toEqual({ valid: true });
      expect(received).toHaveLength(1);
    }
    release.resolve(undefined);
  });
});

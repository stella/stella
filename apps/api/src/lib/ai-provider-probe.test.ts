import { Result } from "better-result";
import { beforeEach, describe, expect, test } from "bun:test";

import {
  probeProvider as probeProviderImpl,
  type ProbeProviderOptions,
} from "@/api/lib/ai-provider-probe";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { SafeOutboundFetchError } from "@/api/lib/safe-outbound-fetch";
import type {
  BoundedMetadataTransferPolicy,
  SafeOutboundFetchBody,
  SafeOutboundFetchResponse,
  SafeOutboundHeaders,
} from "@/api/lib/safe-outbound-fetch";
import { PROVIDER_SETUP_ERROR_FIXTURES } from "@/api/tests/fixtures/provider-setup-errors";

type SafeOutboundFetchCall = {
  url: URL;
  headers: Headers;
  method: string;
  maxBytes: number;
  transfer: BoundedMetadataTransferPolicy | undefined;
  body: unknown;
};

type MockResponse =
  | {
      kind: "ok";
      status: number;
      body: unknown;
      headers?: Record<string, string>;
    }
  | { kind: "error"; message: string };

/** Answers by URL when a test needs different replies per endpoint. */
let respondTo: ((url: URL) => MockResponse) | undefined;

let nextResponse: MockResponse = {
  kind: "ok",
  status: 200,
  body: { object: "list", data: [] },
};
const calls: SafeOutboundFetchCall[] = [];

const parseRequestBody = (text: string): unknown => JSON.parse(text);

/** The fixed body cap of a bounded-metadata transfer. */
const BOUNDED_METADATA_MAX_BYTES = 64 * 1024;

const mockSafeOutboundFetchBytes = async (
  opts: {
    body?: SafeOutboundFetchBody;
    headers?: SafeOutboundHeaders;
    method?: string;
    url: string | URL;
  } & (
    | { maxBytes: number; timeoutMs: number; transfer?: never }
    | {
        maxBytes?: never;
        timeoutMs?: never;
        transfer: BoundedMetadataTransferPolicy;
      }
  ),
): Promise<Result<SafeOutboundFetchResponse, SafeOutboundFetchError>> => {
  const url = opts.url instanceof URL ? opts.url : new URL(opts.url);
  const headers = new Headers(opts.headers);
  const maxBytes = opts.maxBytes ?? BOUNDED_METADATA_MAX_BYTES;
  calls.push({
    url,
    headers,
    method: opts.method ?? "GET",
    maxBytes,
    transfer: opts.transfer,
    body:
      typeof opts.body === "string" ? parseRequestBody(opts.body) : undefined,
  });

  const response = respondTo?.(url) ?? nextResponse;
  if (response.kind === "error") {
    return Result.err(
      new SafeOutboundFetchError({ message: response.message }),
    );
  }

  const bodyBytes = new TextEncoder().encode(
    typeof response.body === "string"
      ? response.body
      : JSON.stringify(response.body),
  );
  if (bodyBytes.byteLength > maxBytes) {
    return Result.err(
      new SafeOutboundFetchError({
        message: "Response exceeds transport limit",
      }),
    );
  }
  return Result.ok({
    body: bodyBytes.buffer.slice(
      bodyBytes.byteOffset,
      bodyBytes.byteOffset + bodyBytes.byteLength,
    ),
    headers: new Headers({
      "content-type": "application/json",
      ...response.headers,
    }),
    ok: response.status >= 200 && response.status < 300,
    status: response.status,
  });
};

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

/** The keyed providers' options; the fake transport answers their probes. */
type KeyedProbeOptions = DistributiveOmit<
  Extract<ProbeProviderOptions, { apiKey: string }>,
  "fetchBytes" | "permit"
>;

const probeProvider = async (options: KeyedProbeOptions) =>
  await probeProviderImpl({
    ...options,
    fetchBytes: mockSafeOutboundFetchBytes,
    permit: grantThirdPartyOutboundPermit(),
  });

beforeEach(() => {
  calls.length = 0;
  respondTo = undefined;
  nextResponse = {
    kind: "ok",
    status: 200,
    body: { object: "list", data: [] },
  };
});

describe("probeProvider", () => {
  test("probes OpenRouter authentication through the EU endpoint", async () => {
    expect(
      await probeProvider({
        provider: "openrouter",
        apiKey: "test-org-key",
      }),
    ).toEqual({
      valid: true,
    });
    expect(calls).toHaveLength(1);
    expect(calls.at(0)?.url.href).toBe(
      "https://eu.openrouter.ai/api/v1/auth/key",
    );
    expect(calls.at(0)?.headers.get("authorization")).toBe(
      "Bearer test-org-key",
    );
  });

  const OPENAI_CHAT = { name: "chat-prod", family: "openai" } as const;
  const OPENAI_FAST = { name: "fast-prod", family: "openai" } as const;
  const CLAUDE = { name: "claude-review", family: "anthropic" } as const;

  test("Azure probe makes one Responses call per OpenAI deployment and records the served model", async () => {
    nextResponse = {
      kind: "ok",
      status: 200,
      // The Responses body names the deployment; the header names the model.
      body: { object: "response", status: "completed", model: "chat-prod" },
      headers: { "x-ms-served-model": "gpt-5.4-mini-2026-03-17" },
    };

    const result = await probeProvider({
      provider: "azure_foundry",
      apiKey: "azure-key",
      endpoint: "https://example.openai.azure.com/openai/v1",
      azureDeployments: [OPENAI_CHAT, OPENAI_FAST],
    });

    expect(result).toEqual({
      valid: true,
      azureDeployments: [
        { ...OPENAI_CHAT, servedModel: "gpt-5.4-mini-2026-03-17" },
        { ...OPENAI_FAST, servedModel: "gpt-5.4-mini-2026-03-17" },
      ],
    });
    expect(
      calls.map(({ url, method, headers, body }) => ({
        url: url.toString(),
        method,
        apiKey: headers.get("api-key"),
        body,
      })),
    ).toEqual(
      ["chat-prod", "fast-prod"].map((deployment) => ({
        url: "https://example.openai.azure.com/openai/v1/responses?api-version=v1",
        method: "POST",
        apiKey: "azure-key",
        body: {
          model: deployment,
          input: "Reply with OK.",
          max_output_tokens: 16,
          store: false,
        },
      })),
    );
  });

  test("Azure probe sends one Messages call per Claude deployment to the resource's Foundry host", async () => {
    nextResponse = {
      kind: "ok",
      status: 200,
      body: { type: "message", model: "claude-opus-5-5" },
    };

    const result = await probeProvider({
      provider: "azure_foundry",
      apiKey: "azure-key",
      endpoint: "https://example.cognitiveservices.azure.com/openai/v1",
      azureDeployments: [CLAUDE],
    });

    expect(result).toEqual({
      valid: true,
      azureDeployments: [{ ...CLAUDE, servedModel: "claude-opus-5-5" }],
    });
    expect(
      calls.map(({ url, method, headers, body }) => ({
        url: url.toString(),
        method,
        apiKey: headers.get("x-api-key"),
        version: headers.get("anthropic-version"),
        body,
      })),
    ).toEqual([
      {
        url: "https://example.services.ai.azure.com/anthropic/v1/messages",
        method: "POST",
        apiKey: "azure-key",
        version: "2023-06-01",
        body: {
          model: "claude-review",
          max_tokens: 1,
          messages: [{ role: "user", content: "Reply with OK." }],
        },
      },
    ]);
  });

  test("Azure probe calls a project endpoint's resource with api-version v1", async () => {
    const result = await probeProvider({
      provider: "azure_foundry",
      apiKey: "azure-key",
      endpoint: "https://example.services.ai.azure.com/api/projects/contracts",
      azureDeployments: [OPENAI_CHAT],
    });

    expect(result).toMatchObject({ valid: true });
    expect(calls.at(0)?.url.toString()).toBe(
      "https://example.services.ai.azure.com/openai/v1/responses?api-version=v1",
    );
  });

  test("Azure probe needs a deployment to call", async () => {
    const result = await probeProvider({
      provider: "azure_foundry",
      apiKey: "azure-key",
      endpoint: "https://example.openai.azure.com/openai/v1",
    });

    expect(result).toEqual({
      valid: false,
      error: "Add at least one Azure AI Foundry deployment",
    });
    expect(calls).toHaveLength(0);
  });

  test("Azure probe refuses a host outside Azure before any request", async () => {
    const result = await probeProvider({
      provider: "azure_foundry",
      apiKey: "azure-key",
      endpoint: "https://gateway.example.com/openai/v1",
      azureDeployments: [OPENAI_CHAT, CLAUDE],
    });

    expect(result).toMatchObject({
      valid: false,
      error: expect.stringContaining(
        "Endpoint must be an Azure OpenAI or Azure AI Foundry host",
      ),
    });
    expect(calls).toHaveLength(0);
  });

  test("Azure probe names the deployment Azure does not know, on either API", async () => {
    nextResponse = {
      kind: "ok",
      status: 404,
      body: {
        error: {
          type: "not_found_error",
          code: "DeploymentNotFound",
          message: "The API deployment typo-deployment does not exist.",
        },
      },
    };

    for (const family of ["openai", "anthropic"] as const) {
      const result = await probeProvider({
        provider: "azure_foundry",
        apiKey: "azure-key",
        endpoint: "https://example.openai.azure.com",
        azureDeployments: [{ name: "typo-deployment", family }],
      });

      expect(result).toEqual({
        valid: false,
        code: "ai_config_azure_model_not_enabled",
        error:
          'Deployment "typo-deployment": Azure AI Foundry rejected the key, ' +
          "endpoint or deployment (HTTP 404): The API deployment " +
          "typo-deployment does not exist.",
      });
    }
  });

  test("Azure probe names a deployment whose model the Responses API does not serve", async () => {
    nextResponse = {
      kind: "ok",
      status: 400,
      body: {
        error: {
          code: "OperationNotSupported",
          message:
            "The responses operation does not work with the specified model, mistral-large. Please choose different model and try again.",
        },
      },
    };

    const result = await probeProvider({
      provider: "azure_foundry",
      apiKey: "azure-key",
      endpoint: "https://example.services.ai.azure.com",
      azureDeployments: [{ name: "mistral-large", family: "openai" }],
    });

    expect(result).toMatchObject({
      valid: false,
      code: "ai_config_azure_model_not_enabled",
      error: expect.stringContaining('Deployment "mistral-large"'),
    });
  });

  // What the resource answers live: the Claude endpoint refuses an OpenAI
  // deployment with the 401 it gives a wrong key.
  const WRONG_ENDPOINT: MockResponse = {
    kind: "ok",
    status: 401,
    body: {
      error: {
        type: "authentication_error",
        code: "401",
        message:
          "Access denied due to invalid subscription key or wrong API endpoint.",
      },
    },
  };

  test("Azure probe says a deployment listed under the wrong family belongs to the other", async () => {
    respondTo = (url) =>
      url.pathname.startsWith("/anthropic/")
        ? WRONG_ENDPOINT
        : { kind: "ok", status: 200, body: { model: "chat-prod" } };

    const asClaude = await probeProvider({
      provider: "azure_foundry",
      apiKey: "azure-key",
      endpoint: "https://example.openai.azure.com",
      azureDeployments: [{ name: "chat-prod", family: "anthropic" }],
    });
    expect(asClaude).toEqual({
      valid: false,
      error:
        'Deployment "chat-prod" is not a Claude model: it answers as an ' +
        "OpenAI model. Choose OpenAI as its model family.",
    });

    respondTo = (url) =>
      url.pathname.startsWith("/openai/")
        ? {
            kind: "ok",
            status: 400,
            body: {
              error: {
                code: "OperationNotSupported",
                message:
                  "The responses operation does not work with the specified model.",
              },
            },
          }
        : { kind: "ok", status: 200, body: { model: "claude-review" } };
    const asOpenAI = await probeProvider({
      provider: "azure_foundry",
      apiKey: "azure-key",
      endpoint: "https://example.openai.azure.com",
      azureDeployments: [{ name: "claude-review", family: "openai" }],
    });
    expect(asOpenAI).toEqual({
      valid: false,
      error:
        'Deployment "claude-review" is not an OpenAI model: it answers as ' +
        "a Claude model. Choose Claude as its model family.",
    });
  });

  test("Azure probe keeps a wrong key a rejected setting when no family answers", async () => {
    nextResponse = WRONG_ENDPOINT;

    const result = await probeProvider({
      provider: "azure_foundry",
      apiKey: "azure-key",
      endpoint: "https://example.openai.azure.com",
      azureDeployments: [CLAUDE],
    });

    expect(result).toMatchObject({
      valid: false,
      error: expect.stringContaining(
        'Deployment "claude-review": Azure AI Foundry rejected the key, ' +
          "endpoint or deployment (HTTP 401)",
      ),
    });
    // The chosen family, then each other family once.
    expect(calls.map(({ url }) => url.pathname)).toEqual([
      "/anthropic/v1/messages",
      "/openai/v1/responses",
    ]);
  });

  test("Azure probe accepts a deployment at its rate limit, with no served model", async () => {
    // Azure checks the key and resolves the deployment before it rate limits.
    nextResponse = {
      kind: "ok",
      status: 429,
      body: {
        error: {
          code: "429",
          message:
            "Your requests to gpt-4.1-mini for chat-prod in swedencentral have exceeded request rate limit.",
        },
      },
    };

    const result = await probeProvider({
      provider: "azure_foundry",
      apiKey: "azure-key",
      endpoint: "https://example.openai.azure.com",
      azureDeployments: [OPENAI_CHAT, CLAUDE],
    });

    expect(result).toEqual({
      valid: true,
      azureDeployments: [OPENAI_CHAT, CLAUDE],
    });
  });

  test("Azure probe refuses a Responses reply that failed, and accepts one cut at its output limit", async () => {
    nextResponse = {
      kind: "ok",
      status: 200,
      body: {
        object: "response",
        status: "failed",
        error: {
          code: "server_error",
          message: "The model failed to respond.",
        },
      },
    };

    const failed = await probeProvider({
      provider: "azure_foundry",
      apiKey: "azure-key",
      endpoint: "https://example.openai.azure.com",
      azureDeployments: [OPENAI_CHAT],
    });

    expect(failed).toEqual({
      valid: false,
      error:
        'Deployment "chat-prod": Azure AI Foundry returned no reply: The model failed to respond.',
    });

    nextResponse = {
      kind: "ok",
      status: 200,
      body: {
        object: "response",
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
      },
    };

    const cut = await probeProvider({
      provider: "azure_foundry",
      apiKey: "azure-key",
      endpoint: "https://example.openai.azure.com",
      azureDeployments: [OPENAI_CHAT],
    });

    expect(cut).toEqual({ valid: true, azureDeployments: [OPENAI_CHAT] });
  });

  test("Azure endpoint policy refusals do not suggest retrying", async () => {
    nextResponse = { kind: "error", message: "URL host is not allowed" };
    expect(
      await probeProvider({
        provider: "azure_foundry",
        apiKey: "azure-key",
        endpoint: "https://example.openai.azure.com/openai/v1",
        azureDeployments: [OPENAI_CHAT],
      }),
    ).toEqual({
      valid: false,
      error: "The provider endpoint or response failed validation.",
    });
  });

  test.each([408, 425, 429, 500, 503])(
    "temporary HTTP %i omits the provider response",
    async (status) => {
      nextResponse = {
        kind: "ok",
        status,
        body: { error: { message: "private diagnostic" } },
      };
      const result = await probeProvider({
        provider: "openai",
        apiKey: "fixture-key",
      });
      expect(result).toMatchObject({
        valid: false,
        code: "ai_config_provider_unavailable",
      });
      expect(JSON.stringify(result)).not.toContain("private diagnostic");
    },
  );

  test("an exhausted account retains its setup code on HTTP 429", async () => {
    nextResponse = {
      kind: "ok",
      status: 429,
      body: { error: { code: "insufficient_quota", message: "No quota" } },
    };
    expect(
      await probeProvider({ provider: "openai", apiKey: "fixture-key" }),
    ).toMatchObject({
      valid: false,
      code: "ai_config_openai_insufficient_quota",
    });
  });

  test("Hugging Face probe calls the endpoint models route with bearer auth", async () => {
    const result = await probeProvider({
      provider: "huggingface",
      apiKey: "hf-test",
      endpoint: "https://example.endpoints.huggingface.cloud/v1/",
    });

    expect(result).toEqual({ valid: true });
    const call = calls.at(0);
    if (!call) {
      throw new Error("expected a captured request");
    }
    expect(call.url.toString()).toBe(
      "https://example.endpoints.huggingface.cloud/v1/models",
    );
    expect(call.headers.get("authorization")).toBe("Bearer hf-test");
  });

  test("Hugging Face probe rejects missing endpoint", async () => {
    const result = await probeProvider({
      provider: "huggingface",
      apiKey: "hf-test",
    });

    expect(result).toEqual({
      valid: false,
      error: "Hugging Face endpoint is required",
    });
  });

  test("Hugging Face probe rejects unsafe endpoint shape before fetch", async () => {
    const result = await probeProvider({
      provider: "huggingface",
      apiKey: "hf-test",
      endpoint: "http://localhost:8080/v1",
    });

    expect(result).toEqual({
      valid: false,
      error: "Hugging Face endpoint must use HTTPS",
    });
    expect(calls).toHaveLength(0);
  });

  test("Hugging Face probe surfaces a non-2xx response with upstream detail", async () => {
    nextResponse = {
      kind: "ok",
      status: 401,
      body: { error: { message: "Invalid token" } },
    };

    const result = await probeProvider({
      provider: "huggingface",
      apiKey: "hf-test",
      endpoint: "https://example.endpoints.huggingface.cloud/v1",
    });

    expect(result).toEqual({
      valid: false,
      error:
        "Hugging Face rejected the key or endpoint (HTTP 401): Invalid token",
    });
  });

  test("Bearer provider returns valid on 2xx", async () => {
    const result = await probeProvider({
      provider: "openai",
      apiKey: "sk-test",
    });

    expect(result).toEqual({ valid: true });
    const call = calls.at(0);
    if (!call) {
      throw new Error("expected a captured request");
    }
    expect(call.url.toString()).toBe("https://api.openai.com/v1/models");
    expect(call.headers.get("authorization")).toBe("Bearer sk-test");
  });

  test("Bearer provider surfaces a non-2xx response with the upstream detail", async () => {
    nextResponse = {
      kind: "ok",
      status: 401,
      body: { error: "invalid_api_key" },
    };

    const result = await probeProvider({
      provider: "anthropic",
      apiKey: "bad-key",
    });

    expect(result).toEqual({
      valid: false,
      error: "Anthropic rejected the key (HTTP 401): invalid_api_key",
    });
  });
});

describe("Anthropic workspace-scoped provider checks", () => {
  test("checks a user key with the workspace header without generation", async () => {
    expect(
      await probeProvider({
        provider: "anthropic",
        apiKey: "sk-ant-usr-fixture",
        anthropicWorkspaceId: "wrk_fixture",
      }),
    ).toEqual({ valid: true });
    expect(calls).toHaveLength(1);
    expect(calls.at(0)?.url.pathname).toBe("/v1/models");
    expect(calls.at(0)?.method).toBe("GET");
    expect(calls.at(0)?.headers.get("anthropic-workspace-id")).toBe(
      "wrk_fixture",
    );
    expect(calls.at(0)?.headers.get("x-api-key")).toBe("sk-ant-usr-fixture");
  });

  test("returns the full provider diagnostic and typed workspace guidance", async () => {
    const message =
      "This API key is not scoped to a workspace, so this request must include the anthropic-workspace-id header with the ID of the workspace to use.";
    nextResponse = {
      kind: "ok",
      status: 400,
      body: {
        type: "error",
        error: { type: "invalid_request_error", message },
      },
    };
    expect(
      await probeProvider({
        provider: "anthropic",
        apiKey: "sk-ant-usr-fixture",
      }),
    ).toEqual({
      valid: false,
      code: "ai_config_anthropic_workspace_required",
      error: `Anthropic rejected the key (HTTP 400): ${message}`,
    });
    expect(calls.at(0)?.url.pathname).toBe("/v1/models");
  });

  test("keeps workspace-scoped keys unchanged", async () => {
    expect(
      await probeProvider({
        provider: "anthropic",
        apiKey: "sk-ant-api03-fixture",
      }),
    ).toEqual({ valid: true });
    expect(calls.at(0)?.headers.has("anthropic-workspace-id")).toBe(false);
  });

  test("keeps long unknown provider diagnostics in full", async () => {
    const message = "Provider diagnostic ".repeat(40);
    nextResponse = {
      kind: "ok",
      status: 401,
      body: { error: { type: "authentication_error", message } },
    };
    expect(
      await probeProvider({
        provider: "anthropic",
        apiKey: "sk-ant-api03-fixture",
      }),
    ).toEqual({
      valid: false,
      error: `Anthropic rejected the key (HTTP 401): ${message}`,
    });
  });

  test("sends Google keys in a header rather than the URL", async () => {
    await probeProvider({ provider: "google", apiKey: "google-fixture-key" });
    expect(calls.at(0)?.url.search).toBe("");
    expect(calls.at(0)?.headers.get("x-goog-api-key")).toBe(
      "google-fixture-key",
    );
  });
});

test("provider diagnostics retain their full reason while echoed keys are removed", async () => {
  const apiKey = "fixture-key-without-provider-prefix";
  const message = `Key ${apiKey} rejected. ${"Provider reason ".repeat(40)}`;
  nextResponse = {
    kind: "ok",
    status: 401,
    body: { error: { type: "authentication_error", message } },
  };
  const result = await probeProvider({ provider: "anthropic", apiKey });
  expect(result).toEqual({
    valid: false,
    error: `Anthropic rejected the key (HTTP 401): ${message.replace(apiKey, "[redacted-secret]")}`,
  });
});

test("provider transport is bounded without shortening accepted diagnostic text", async () => {
  const message = "Neutral full provider diagnostic ".repeat(1000);
  nextResponse = { kind: "ok", status: 400, body: { error: { message } } };
  const result = await probeProvider({
    provider: "openai",
    apiKey: "fixture-key",
  });
  expect(calls.at(0)?.maxBytes).toBe(1_000_000);
  expect(result).toMatchObject({
    valid: false,
    error: expect.stringContaining(message),
  });
});

const largeModelListOptions = [
  { provider: "openai", apiKey: "fixture-key" },
  { provider: "google", apiKey: "fixture-key" },
  { provider: "bedrock", apiKey: "fixture-key" },
  { provider: "mistral", apiKey: "fixture-key" },
  { provider: "anthropic", apiKey: "fixture-key" },
  { provider: "openrouter", apiKey: "fixture-key" },
  {
    provider: "huggingface",
    apiKey: "fixture-key",
    endpoint: "https://example.endpoints.huggingface.cloud/v1",
  },
] as const satisfies readonly KeyedProbeOptions[];

const assertLargeModelList = async (options: KeyedProbeOptions) => {
  const body = {
    data: [
      {
        id: "fixture-deployment",
        description: "Model details ".repeat(10_000),
      },
    ],
  };
  expect(
    new TextEncoder().encode(JSON.stringify(body)).byteLength,
  ).toBeGreaterThan(64 * 1024);
  nextResponse = { kind: "ok", status: 200, body };
  expect(await probeProvider(options)).toMatchObject({ valid: true });
  expect(calls.at(0)?.maxBytes).toBe(1_000_000);
};

const assertOversizedError = async (options: KeyedProbeOptions) => {
  const message = "Neutral provider diagnostic ".repeat(3000);
  nextResponse = { kind: "ok", status: 400, body: { error: { message } } };
  const result = await probeProvider(options);
  expect(JSON.stringify(result)).not.toContain("Neutral provider diagnostic");
  expect(result).toMatchObject({
    valid: false,
    error: expect.stringContaining("exceeding the 64 KiB diagnostic limit"),
  });
};

for (const options of largeModelListOptions) {
  test(`accepts successful model lists above 64 KiB for ${options.provider}`, async () =>
    assertLargeModelList(options));
  test(`refuses oversized error diagnostics without truncation for ${options.provider}`, async () =>
    assertOversizedError(options));
}

test("bounds an Azure deployment probe whole, as metadata", async () => {
  const options = {
    provider: "azure_foundry",
    apiKey: "fixture-key",
    endpoint: "https://example.openai.azure.com/openai/v1",
    azureDeployments: [{ name: "fixture-deployment", family: "openai" }],
  } as const;
  nextResponse = {
    kind: "ok",
    status: 200,
    body: { status: "completed", output: [] },
  };
  expect(await probeProvider(options)).toMatchObject({ valid: true });
  expect(calls.at(0)?.transfer).toEqual({
    type: "bounded-metadata",
    totalTimeoutMs: 5000,
  });
  // A reply of a few tokens never nears the cap; one past it fails the
  // transfer.
  nextResponse = {
    kind: "ok",
    status: 200,
    body: { status: "completed", padding: "x".repeat(70 * 1024) },
  };
  expect(await probeProvider(options)).toEqual({
    valid: false,
    error: "The provider endpoint or response failed validation.",
  });
});

test("retains a full short diagnostic from a large error response", async () => {
  const message = "The configured project does not have access to this model.";
  const body = {
    error: { message, metadata: "Neutral error metadata ".repeat(5000) },
  };
  expect(
    new TextEncoder().encode(JSON.stringify(body)).byteLength,
  ).toBeGreaterThan(64 * 1024);
  nextResponse = { kind: "ok", status: 403, body };
  expect(
    await probeProvider({ provider: "openai", apiKey: "fixture-key" }),
  ).toEqual({
    valid: false,
    error: `OpenAI rejected the key (HTTP 403): ${message}`,
  });
});

type ProbeCatalogueFixture =
  (typeof PROVIDER_SETUP_ERROR_FIXTURES)[keyof typeof PROVIDER_SETUP_ERROR_FIXTURES];

const assertCatalogueProbe = async (
  code: string,
  fixture: ProbeCatalogueFixture,
) => {
  nextResponse = {
    kind: "ok",
    status: 400,
    body:
      fixture.provider === "bedrock" ? fixture.error : { error: fixture.error },
  };
  const result = await probeProvider({
    provider: fixture.provider,
    apiKey:
      code === "ai_config_anthropic_subscription_token"
        ? "sk-ant-oat-fixture"
        : "fixture-key",
    ...(fixture.provider === "azure_foundry"
      ? {
          endpoint: "https://fixture.openai.azure.com",
          azureDeployments: [{ name: "fixture-deployment", family: "openai" }],
        }
      : {}),
  });
  expect(result).toMatchObject({ valid: false, code });
  if (result.valid) {
    throw new TypeError("Expected fixture rejection");
  }
  if (code !== "ai_config_anthropic_subscription_token") {
    expect(result.error).toContain(fixture.error.message);
  }
};

for (const [code, fixture] of Object.entries(PROVIDER_SETUP_ERROR_FIXTURES)) {
  test(`probe returns catalogue code ${code} with its full provider reason`, async () => {
    await assertCatalogueProbe(code, fixture);
  });
}

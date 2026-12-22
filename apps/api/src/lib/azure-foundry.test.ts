import { describe, expect, test } from "bun:test";

import { AZURE_FOUNDRY_MODEL_FAMILIES } from "@stll/ai-catalog/deployment-capabilities";

import {
  AZURE_FOUNDRY_API_VERSION,
  azureFoundryConfigState,
  azureFoundryDeploymentModel,
  azureFoundryResource,
  normalizeAzureFoundryBaseURL,
} from "@/api/lib/azure-foundry";
import { AZURE_FOUNDRY_FAMILY_RUNTIME } from "@/api/lib/tanstack-ai-models";

const resourceOf = (endpoint: string) => {
  const resource = azureFoundryResource(endpoint);
  if (!resource.ok) {
    throw new TypeError(resource.error);
  }
  return resource.resource;
};

/**
 * The URL a Responses request ends up at: the adapter posts to
 * `<baseURL>/responses` and appends `?api-version=<version>`.
 */
const finalRequestURL = (endpoint: string): string =>
  `${AZURE_FOUNDRY_FAMILY_RUNTIME.openai.baseURL(resourceOf(endpoint))}/responses?api-version=${AZURE_FOUNDRY_API_VERSION}`;

/** The URL a Messages request ends up at: `<baseURL>/v1/messages`. */
const finalMessagesURL = (endpoint: string): string =>
  `${AZURE_FOUNDRY_FAMILY_RUNTIME.anthropic.baseURL(resourceOf(endpoint))}/v1/messages`;

describe("Azure AI Foundry request URL", () => {
  // Every shape the Azure portal shows, and every shape stored by an older
  // config, reaches the resource's own `/openai/v1` surface: the only one
  // that accepts the `api-version` the adapter always sends.
  test.each([
    ["resource root", "https://contoso.openai.azure.com"],
    ["resource root, trailing slash", "https://contoso.openai.azure.com/"],
    [
      "resource /openai (stored shape)",
      "https://contoso.openai.azure.com/openai",
    ],
    ["resource /openai/v1", "https://contoso.openai.azure.com/openai/v1/"],
    ["upper-case host", "https://CONTOSO.OpenAI.Azure.com/openai/v1"],
  ])("%s", (_shape, endpoint) => {
    expect(finalRequestURL(endpoint)).toBe(
      "https://contoso.openai.azure.com/openai/v1/responses?api-version=v1",
    );
  });

  test.each([
    ["cognitiveservices root", "https://contoso.cognitiveservices.azure.com"],
    [
      "cognitiveservices /openai/v1",
      "https://contoso.cognitiveservices.azure.com/openai/v1",
    ],
  ])("%s", (_shape, endpoint) => {
    expect(finalRequestURL(endpoint)).toBe(
      "https://contoso.cognitiveservices.azure.com/openai/v1/responses?api-version=v1",
    );
  });

  // A project endpoint is served by its resource: the project's own
  // `/openai/v1` path refuses any `api-version`, and its `/openai` path
  // refuses `v1`.
  test.each([
    ["Foundry resource root", "https://contoso.services.ai.azure.com"],
    [
      "Foundry resource /openai/v1",
      "https://contoso.services.ai.azure.com/openai/v1",
    ],
    [
      "project endpoint",
      "https://contoso.services.ai.azure.com/api/projects/contracts",
    ],
    [
      "project endpoint /openai (stored by older configs)",
      "https://contoso.services.ai.azure.com/api/projects/contracts/openai",
    ],
    [
      "project endpoint /openai/v1",
      "https://contoso.services.ai.azure.com/api/projects/contracts/openai/v1/",
    ],
  ])("%s", (_shape, endpoint) => {
    expect(finalRequestURL(endpoint)).toBe(
      "https://contoso.services.ai.azure.com/openai/v1/responses?api-version=v1",
    );
  });

  test("stores every accepted shape as the resource's /openai", () => {
    expect(
      normalizeAzureFoundryBaseURL(
        "https://contoso.services.ai.azure.com/api/projects/contracts/openai/v1",
      ),
    ).toEqual({
      ok: true,
      baseURL: "https://contoso.services.ai.azure.com/openai",
    });
  });
});

describe("Azure AI Foundry endpoint rules", () => {
  const HOST_ERROR = {
    ok: false as const,
    error:
      "Endpoint must be an Azure OpenAI or Azure AI Foundry host " +
      "(*.openai.azure.com, *.cognitiveservices.azure.com or " +
      "*.services.ai.azure.com)",
  };

  test.each([
    "https://example.com/openai/v1",
    "https://gateway.internal.example/openai/v1",
    // The zone itself is not a resource, and a lookalike is not the zone.
    "https://openai.azure.com/openai/v1",
    "https://contoso.openai.azure.com.attacker.example/openai/v1",
    "https://contoso-openai.azure.com/openai/v1",
    // Sovereign clouds are out of scope.
    "https://contoso.openai.azure.us/openai/v1",
  ])("refuses a host outside Azure's zones: %s", (endpoint) => {
    expect(normalizeAzureFoundryBaseURL(endpoint)).toEqual(HOST_ERROR);
  });

  test("refuses plain HTTP, queries, ports and unknown paths", () => {
    expect(
      normalizeAzureFoundryBaseURL("http://contoso.openai.azure.com/openai/v1"),
    ).toEqual({ ok: false, error: "Endpoint must use HTTPS" });
    expect(
      normalizeAzureFoundryBaseURL(
        "https://contoso.openai.azure.com/openai/v1?api-version=v1",
      ),
    ).toEqual({
      ok: false,
      error: "Endpoint must not include query parameters or fragments",
    });
    expect(
      normalizeAzureFoundryBaseURL("https://contoso.openai.azure.com:8443"),
    ).toEqual({ ok: false, error: "Endpoint must not include a port" });
    const pathError = {
      ok: false as const,
      error:
        "Endpoint must be an Azure OpenAI resource endpoint or an Azure AI " +
        "Foundry project endpoint",
    };
    for (const endpoint of [
      "https://contoso.openai.azure.com/models",
      "https://contoso.openai.azure.com/openai/deployments/chat",
      // Project endpoints live on the Foundry host only.
      "https://contoso.openai.azure.com/api/projects/contracts",
      "https://contoso.services.ai.azure.com/api/projects/",
      "https://contoso.services.ai.azure.com/api/projects/a/b",
    ]) {
      expect(normalizeAzureFoundryBaseURL(endpoint)).toEqual(pathError);
    }
  });
});

describe("Claude deployments on the resource's Foundry host", () => {
  // `/anthropic` answers only on `<resource>.services.ai.azure.com`; every
  // endpoint shape of the same resource reaches it there.
  test.each([
    "https://contoso.openai.azure.com",
    "https://contoso.openai.azure.com/openai/v1",
    "https://contoso.cognitiveservices.azure.com/openai",
    "https://contoso.services.ai.azure.com",
    "https://contoso.services.ai.azure.com/api/projects/contracts/openai/v1",
  ])("%s", (endpoint) => {
    expect(finalMessagesURL(endpoint)).toBe(
      "https://contoso.services.ai.azure.com/anthropic/v1/messages",
    );
  });

  test("every family's base URL stays on an Azure host of the resource", () => {
    const resource = resourceOf("https://contoso.openai.azure.com");
    for (const family of AZURE_FOUNDRY_MODEL_FAMILIES) {
      const url = new URL(
        AZURE_FOUNDRY_FAMILY_RUNTIME[family].baseURL(resource),
      );
      expect(url.protocol).toBe("https:");
      expect(url.hostname.startsWith("contoso.")).toBe(true);
      expect(normalizeAzureFoundryBaseURL(url.origin).ok).toBe(true);
    }
  });
});

describe("Azure AI Foundry config state", () => {
  const RESOURCE = "https://contoso.openai.azure.com/openai";
  const CHAT = { name: "chat-prod", family: "openai" } as const;
  const CLAUDE = { name: "claude", family: "anthropic" } as const;

  test("validated deployments run on their resource", () => {
    expect(
      azureFoundryConfigState({
        baseURL: RESOURCE,
        deployments: [CHAT, CLAUDE],
      }),
    ).toEqual({
      status: "validated",
      deployments: [CHAT, CLAUDE],
      resource: { host: "contoso.openai.azure.com", name: "contoso" },
    });
  });

  test("a stored project endpoint runs on its resource", () => {
    expect(
      azureFoundryConfigState({
        baseURL:
          "https://contoso.services.ai.azure.com/api/projects/contracts/openai",
        deployments: [CHAT],
      }),
    ).toMatchObject({
      status: "validated",
      resource: { host: "contoso.services.ai.azure.com", name: "contoso" },
    });
  });

  test("a config saved before deployments were validated needs validation", () => {
    expect(azureFoundryConfigState({ baseURL: RESOURCE })).toEqual({
      status: "needs-validation",
      reason: "deployments-missing",
    });
    expect(
      azureFoundryConfigState({ baseURL: RESOURCE, deployments: [] }),
    ).toEqual({ status: "needs-validation", reason: "deployments-missing" });
  });

  test("a stored host outside Azure fails closed", () => {
    expect(
      azureFoundryConfigState({
        baseURL: "https://gateway.example.com/openai",
        deployments: [CHAT],
      }),
    ).toEqual({ status: "needs-validation", reason: "endpoint-invalid" });
  });
});

describe("a deployment's underlying model", () => {
  test("a served model Azure names maps to the family's catalog, date stamp or not", () => {
    expect(
      azureFoundryDeploymentModel({
        name: "chat-prod",
        family: "openai",
        servedModel: "gpt-5.4-mini-2026-03-17",
      }),
    ).toEqual({
      provider: "azure_foundry",
      family: "openai",
      catalogModelId: "gpt-5.4-mini",
    });
    expect(
      azureFoundryDeploymentModel({
        name: "reviewer",
        family: "anthropic",
        servedModel: "claude-opus-5-5",
      }),
    ).toEqual({
      provider: "azure_foundry",
      family: "anthropic",
      catalogModelId: "claude-opus-5-5",
    });
  });

  test("a report that repeats the deployment name, or names no catalog model, is no model", () => {
    for (const deployment of [
      // The Responses API body names the deployment, not the model.
      {
        name: "claude-opus-5-5",
        family: "anthropic",
        servedModel: "claude-opus-5-5",
      },
      // Not in the family's catalog (or in another family's).
      {
        name: "chat",
        family: "openai",
        servedModel: "gpt-4.1-mini-2025-04-14",
      },
      { name: "chat", family: "openai", servedModel: "claude-opus-5-5" },
      // Nothing reported (a validation answered 429).
      { name: "chat", family: "openai" },
    ] as const) {
      expect(azureFoundryDeploymentModel(deployment).catalogModelId).toBe(
        undefined,
      );
    }
  });
});

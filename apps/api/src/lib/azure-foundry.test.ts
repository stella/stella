import { describe, expect, test } from "bun:test";

import {
  AZURE_FOUNDRY_API_VERSION,
  azureFoundryConfigState,
  azureFoundryResponsesBaseURL,
  normalizeAzureFoundryBaseURL,
} from "@/api/lib/azure-foundry";

/**
 * The URL a Responses request ends up at: the adapter posts to
 * `<baseURL>/responses` and appends `?api-version=<version>`.
 */
const finalRequestURL = (endpoint: string): string => {
  const base = azureFoundryResponsesBaseURL(endpoint);
  if (!base.ok) {
    throw new TypeError(base.error);
  }
  return `${base.baseURL}/responses?api-version=${AZURE_FOUNDRY_API_VERSION}`;
};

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

describe("Azure AI Foundry config state", () => {
  const RESOURCE = "https://contoso.openai.azure.com/openai";

  test("validated deployments on an Azure host run on the resource's /openai/v1", () => {
    expect(
      azureFoundryConfigState({
        baseURL: RESOURCE,
        deployments: ["chat-prod", "fast"],
      }),
    ).toEqual({
      status: "validated",
      deployments: ["chat-prod", "fast"],
      responsesBaseURL: "https://contoso.openai.azure.com/openai/v1",
    });
  });

  test("a stored project endpoint runs on its resource", () => {
    expect(
      azureFoundryConfigState({
        baseURL:
          "https://contoso.services.ai.azure.com/api/projects/contracts/openai",
        deployments: ["chat-prod"],
      }),
    ).toMatchObject({
      status: "validated",
      responsesBaseURL: "https://contoso.services.ai.azure.com/openai/v1",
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
        deployments: ["chat-prod"],
      }),
    ).toEqual({ status: "needs-validation", reason: "endpoint-invalid" });
  });
});

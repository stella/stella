import { describe, expect, test } from "bun:test";

import {
  azureFoundryDeploymentState,
  azureFoundryResponsesBaseURL,
  normalizeAzureFoundryBaseURL,
  resolveAzureFoundryApiVersion,
} from "@/api/lib/azure-foundry";

describe("Azure Foundry endpoint normalization", () => {
  test("normalizes Azure OpenAI resource endpoints for saved provider config", () => {
    expect(
      normalizeAzureFoundryBaseURL(
        "https://example.openai.azure.com/openai/v1/",
      ),
    ).toEqual({
      ok: true,
      baseURL: "https://example.openai.azure.com/openai",
    });

    expect(
      normalizeAzureFoundryBaseURL("https://example.openai.azure.com/"),
    ).toEqual({
      ok: true,
      baseURL: "https://example.openai.azure.com/openai",
    });

    expect(
      normalizeAzureFoundryBaseURL(
        "https://example.cognitiveservices.azure.com",
      ),
    ).toEqual({
      ok: true,
      baseURL: "https://example.cognitiveservices.azure.com/openai",
    });
  });

  test("normalizes Azure Foundry project endpoints", () => {
    expect(
      normalizeAzureFoundryBaseURL(
        "https://example.services.ai.azure.com/api/projects/customer-matter",
      ),
    ).toEqual({
      ok: true,
      baseURL:
        "https://example.services.ai.azure.com/api/projects/customer-matter/openai",
    });
  });

  test("rejects unsafe or unrelated endpoints", () => {
    expect(
      normalizeAzureFoundryBaseURL("http://example.openai.azure.com/openai/v1"),
    ).toEqual({
      ok: false,
      error: "Endpoint must use HTTPS",
    });
    expect(
      normalizeAzureFoundryBaseURL("https://example.openai.azure.com/models"),
    ).toEqual({
      ok: false,
      error:
        "Endpoint must be an Azure OpenAI /openai/v1 endpoint or an Azure Foundry project endpoint",
    });
  });

  test("accepts only hosts under Azure's OpenAI zones", () => {
    const hostError = {
      ok: false as const,
      error:
        "Endpoint must be an Azure OpenAI or Azure AI Foundry host " +
        "(*.openai.azure.com, *.cognitiveservices.azure.com or " +
        "*.services.ai.azure.com)",
    };
    for (const endpoint of [
      "https://example.com/openai/v1",
      "https://gateway.internal.example/openai/v1",
      // The zone itself is not a resource, and a lookalike suffix is not it.
      "https://openai.azure.com/openai/v1",
      "https://example.openai.azure.com.attacker.example/openai/v1",
      "https://example-openai.azure.com/openai/v1",
    ]) {
      expect(normalizeAzureFoundryBaseURL(endpoint)).toEqual(hostError);
    }
  });
});

describe("Azure Foundry request base URL", () => {
  test("adds the v1 API path to a stored endpoint", () => {
    expect(
      azureFoundryResponsesBaseURL("https://example.openai.azure.com/openai"),
    ).toEqual({
      ok: true,
      baseURL: "https://example.openai.azure.com/openai/v1",
    });
    expect(
      azureFoundryResponsesBaseURL(
        "https://example.services.ai.azure.com/api/projects/contracts/openai",
      ),
    ).toEqual({
      ok: true,
      baseURL:
        "https://example.services.ai.azure.com/api/projects/contracts/openai/v1",
    });
  });

  test("refuses a stored endpoint that no longer passes the host rule", () => {
    expect(
      azureFoundryResponsesBaseURL("https://gateway.example.com/openai"),
    ).toMatchObject({ ok: false });
  });

  test("defaults the API version to v1", () => {
    expect(resolveAzureFoundryApiVersion(undefined)).toBe("v1");
    expect(resolveAzureFoundryApiVersion("  ")).toBe("v1");
    expect(resolveAzureFoundryApiVersion("2025-04-01-preview")).toBe(
      "2025-04-01-preview",
    );
  });
});

describe("Azure Foundry deployment state", () => {
  test("a config saved before deployments were validated needs validation", () => {
    expect(azureFoundryDeploymentState({})).toEqual({
      status: "needs-validation",
    });
    expect(azureFoundryDeploymentState({ deployments: [] })).toEqual({
      status: "needs-validation",
    });
  });

  test("validated deployments are the ones the organization may run", () => {
    expect(
      azureFoundryDeploymentState({ deployments: ["chat-prod", "fast"] }),
    ).toEqual({ status: "validated", deployments: ["chat-prod", "fast"] });
  });
});

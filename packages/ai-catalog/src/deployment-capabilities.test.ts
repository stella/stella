import { describe, expect, test } from "bun:test";

import {
  AZURE_FOUNDRY_FAMILIES,
  AZURE_FOUNDRY_MODEL_FAMILIES,
  azureFoundryCatalogModelId,
  azureFoundryDeploymentServesRole,
  resolveAzureFoundryCapability,
  RUNTIME_CAPABILITIES,
} from "./deployment-capabilities";
import { getModelReasoningEfforts, MODEL_OVERRIDE_GROUPS } from "./index";

describe("Azure AI Foundry family declarations", () => {
  test("every family decides every capability", () => {
    for (const family of AZURE_FOUNDRY_MODEL_FAMILIES) {
      expect(
        Object.keys(AZURE_FOUNDRY_FAMILIES[family].capabilities).toSorted(),
      ).toEqual([...RUNTIME_CAPABILITIES].toSorted());
    }
  });

  test("a deployment of no known model gets each family's conservative answer", () => {
    const unknown = (family: "openai" | "anthropic") =>
      Object.fromEntries(
        RUNTIME_CAPABILITIES.map((capability) => [
          capability,
          resolveAzureFoundryCapability(
            { family, catalogModelId: undefined },
            capability,
          ),
        ]),
      );
    expect(unknown("openai")).toEqual({
      "streaming-tool-use": "supported",
      "structured-output": "supported",
      "image-input": "unknown",
      "pdf-input": "unsupported",
      "textual-document-input": "unsupported",
      "reasoning-effort": "unsupported",
      "reasoning-replay": "unsupported",
      temperature: "unsupported",
      "prompt-caching": "supported",
      "deferred-service-tier": "unsupported",
      "catalog-output-limit": "unsupported",
    });
    expect(unknown("anthropic")).toEqual({
      "streaming-tool-use": "supported",
      "structured-output": "supported",
      "image-input": "supported",
      "pdf-input": "supported",
      "textual-document-input": "supported",
      "reasoning-effort": "unsupported",
      "reasoning-replay": "unsupported",
      temperature: "unsupported",
      "prompt-caching": "supported",
      "deferred-service-tier": "unsupported",
      "catalog-output-limit": "unsupported",
    });
  });

  test("a deployment of a catalogued model reads that model's catalog row", () => {
    const claude = {
      family: "anthropic",
      catalogModelId: "claude-opus-5-5",
    } as const;
    expect(getModelReasoningEfforts("claude-opus-5-5")?.length).toBeGreaterThan(
      0,
    );
    expect(resolveAzureFoundryCapability(claude, "reasoning-effort")).toBe(
      "supported",
    );
    expect(resolveAzureFoundryCapability(claude, "catalog-output-limit")).toBe(
      "supported",
    );
    // Fixed declarations do not change with the model.
    expect(resolveAzureFoundryCapability(claude, "reasoning-replay")).toBe(
      "unsupported",
    );
    expect(
      resolveAzureFoundryCapability(
        { family: "openai", catalogModelId: "gpt-5.4-mini" },
        "pdf-input",
      ),
    ).toBe("unsupported");
  });

  test("only Claude deployments serve the PDF role; every deployment serves the others", () => {
    for (const role of MODEL_OVERRIDE_GROUPS) {
      expect(
        azureFoundryDeploymentServesRole(
          { family: "anthropic", catalogModelId: undefined },
          role,
        ),
      ).toBe(true);
      expect(
        azureFoundryDeploymentServesRole(
          { family: "openai", catalogModelId: "gpt-5.4" },
          role,
        ),
      ).toBe(role !== "pdf");
    }
  });
});

describe("a deployment's catalog model", () => {
  test.each([
    ["openai", "gpt-5.4-mini-2026-03-17", "gpt-5.4-mini"],
    ["openai", "gpt-5.4", "gpt-5.4"],
    ["anthropic", "claude-opus-5-5", "claude-opus-5-5"],
    ["anthropic", "claude-sonnet-5-5-20261001", "claude-sonnet-5-5"],
  ] as const)("%s %s is %s", (family, servedModel, expected) => {
    expect(
      azureFoundryCatalogModelId({
        family,
        deploymentName: "named-by-the-admin",
        servedModel,
      }),
    ).toBe(expected);
  });

  test.each([
    // Repeats the deployment name: the name is the admin's, not the model's.
    ["anthropic", "claude-opus-5-5", "claude-opus-5-5"],
    // Another family's model, or one outside the catalog.
    ["openai", "chat", "claude-opus-5-5"],
    ["openai", "chat", "gpt-4.1-mini-2025-04-14"],
    ["anthropic", "claude", undefined],
  ] as const)(
    "%s %s serving %s is no catalog model",
    (family, deploymentName, servedModel) => {
      expect(
        azureFoundryCatalogModelId({ family, deploymentName, servedModel }),
      ).toBeUndefined();
    },
  );
});

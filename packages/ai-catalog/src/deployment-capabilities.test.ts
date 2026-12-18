import { describe, expect, test } from "bun:test";

import {
  AZURE_FOUNDRY_FAMILIES,
  AZURE_FOUNDRY_MODEL_FAMILIES,
  azureFoundryCatalogModelId,
  deploymentServesRole,
  OPENAI_COMPATIBLE_REPLY_STARTS,
  OPENAI_COMPATIBLE_TOOL_CALLING,
  resolveDeploymentCapability,
  RUNTIME_CAPABILITIES,
} from "./deployment-capabilities";
import {
  BYOK_DOCUMENT_INPUT_MODEL_OPTIONS,
  getModelReasoningEfforts,
  MODEL_OVERRIDE_GROUPS,
} from "./index";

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
          resolveDeploymentCapability(
            { provider: "azure_foundry", family, catalogModelId: undefined },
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
      provider: "azure_foundry",
      family: "anthropic",
      catalogModelId: "claude-opus-5-5",
    } as const;
    expect(getModelReasoningEfforts("claude-opus-5-5")?.length).toBeGreaterThan(
      0,
    );
    expect(resolveDeploymentCapability(claude, "reasoning-effort")).toBe(
      "supported",
    );
    expect(resolveDeploymentCapability(claude, "catalog-output-limit")).toBe(
      "supported",
    );
    // Fixed declarations do not change with the model.
    expect(resolveDeploymentCapability(claude, "reasoning-replay")).toBe(
      "unsupported",
    );
    // An OpenAI deployment reads PDFs as its catalog model
    // does, and never takes a textual `document` part.
    const gpt = {
      provider: "azure_foundry",
      family: "openai",
      catalogModelId: "gpt-5.4-mini",
    } as const;
    expect(
      BYOK_DOCUMENT_INPUT_MODEL_OPTIONS.openai.some(
        (modelId) => modelId === gpt.catalogModelId,
      ),
    ).toBe(true);
    expect(resolveDeploymentCapability(gpt, "pdf-input")).toBe("supported");
    expect(resolveDeploymentCapability(gpt, "textual-document-input")).toBe(
      "unsupported",
    );
  });

  test("Claude deployments and OpenAI deployments of a known model serve the PDF role; every deployment serves the others", () => {
    for (const role of MODEL_OVERRIDE_GROUPS) {
      expect(
        deploymentServesRole(
          {
            provider: "azure_foundry",
            family: "anthropic",
            catalogModelId: undefined,
          },
          role,
        ),
      ).toBe(true);
      for (const modelId of BYOK_DOCUMENT_INPUT_MODEL_OPTIONS.openai) {
        expect(
          deploymentServesRole(
            {
              provider: "azure_foundry",
              family: "openai",
              catalogModelId: modelId,
            },
            role,
          ),
        ).toBe(true);
      }
      expect(
        deploymentServesRole(
          {
            provider: "azure_foundry",
            family: "openai",
            catalogModelId: undefined,
          },
          role,
        ),
      ).toBe(role !== "pdf");
    }
  });
});

describe("OpenAI-compatible server models", () => {
  const model = (
    toolCalling: (typeof OPENAI_COMPATIBLE_TOOL_CALLING)[number],
    replyStart: (typeof OPENAI_COMPATIBLE_REPLY_STARTS)[number],
  ) =>
    ({
      provider: "openai_compatible",
      toolCalling,
      replyStart,
      contextWindowTokens: 32_768,
    }) as const;

  test("tool calling is the admin's declaration; the rest is fixed", () => {
    for (const toolCalling of OPENAI_COMPATIBLE_TOOL_CALLING) {
      for (const replyStart of OPENAI_COMPATIBLE_REPLY_STARTS) {
        expect(
          Object.fromEntries(
            RUNTIME_CAPABILITIES.map((capability) => [
              capability,
              resolveDeploymentCapability(
                model(toolCalling, replyStart),
                capability,
              ),
            ]),
          ),
        ).toEqual({
          "streaming-tool-use": toolCalling,
          "structured-output": "unknown",
          "image-input": "unknown",
          "pdf-input": "unsupported",
          "textual-document-input": "unsupported",
          "reasoning-effort": "unsupported",
          "reasoning-replay": "unsupported",
          temperature: "supported",
          "prompt-caching": "supported",
          "deferred-service-tier": "unsupported",
          "catalog-output-limit": "unsupported",
        });
      }
    }
  });

  test("serves every role but PDF", () => {
    for (const role of MODEL_OVERRIDE_GROUPS) {
      expect(deploymentServesRole(model("supported", "answer"), role)).toBe(
        role !== "pdf",
      );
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

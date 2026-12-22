import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "registry-configuration-required",
  capability: "Refusing a registry lookup that has no configured credential",
  owner: ["apps/api/src/lib/business-registries/dispatch.ts"],
  summary:
    "One factory builds the typed answer for a register whose credential " +
    "nobody configured, with its status, message and hint, so registry " +
    "lookups, desktop registry search, template previews, template fill and " +
    "the MCP tool all say the same thing. Other modules may read the code to " +
    "branch on it but never build the refusal themselves.",
  enforcement: {
    kind: "literal-pattern",
    pattern: "^registry_configuration_required$",
    allowed: [
      {
        path: "scripts/ownership/registry-configuration-required.ts",
        reason: "Declares the confined code.",
      },
      {
        path: "packages/api-contract/src/refusal-codes.ts",
        reason: "Declares the code in the public refusal contract.",
      },
      {
        path: "packages/docx-engine/src/template-warnings.ts",
        reason:
          "A template authoring warning with the same code, raised before any lookup runs.",
      },
      {
        path: "apps/api/src/lib/business-registries/sanctions-check.ts",
        reason: "Reads the code to report an unconfigured register.",
      },
      {
        path: "apps/api/src/mcp/error-codes.ts",
        reason: "Classifies the code for the MCP error envelope.",
      },
      {
        path: "apps/web/src/lib/browser-v0.9.136.type-test.ts",
        reason:
          "Pins the released refusal code for browser compatibility tests.",
      },
      {
        path: "apps/web/src/components/company-registry-preview.tsx",
        reason: "Reads the code to offer credential setup.",
      },
      {
        path: "apps/web/src/components/company-specification.tsx",
        reason: "Reads the code to offer credential setup.",
      },
      {
        path: "apps/api/src/lib/business-registries/dispatch.test.ts",
        reason: "Asserts the answer each credentialed register gives.",
      },
      {
        path: "apps/api/src/lib/docx/template-warnings.test.ts",
        reason: "Asserts the template authoring warning.",
      },
      {
        path: "apps/api/src/mcp/tools.test.ts",
        reason: "Asserts the MCP envelope for an unconfigured register.",
      },
      {
        path: "apps/api/src/mcp/error-codes.test.ts",
        reason: "Asserts the envelope classification.",
      },
    ],
  },
} as const satisfies OwnershipEntry;

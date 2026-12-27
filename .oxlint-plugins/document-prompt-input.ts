import type { Plugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  canonicalModuleId,
  filenameForContext,
  getImportedName,
  getImportLocalName,
  getPropertyName,
  repoRelativeFilename,
} from "./utils.ts";

export default {
  meta: { name: "document-prompt-input" },
  rules: {
    "document-prompt-input": {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          input:
            "Check document generation input with satisfies {{type}} from prompt-safety.",
        },
      },
      createOnce(context) {
        const types = new Map<string, string>();
        return {
          before() {
            types.clear();
          },
          ImportDeclaration(node) {
            if (
              canonicalModuleId(
                node.source.value,
                repoRelativeFilename(context),
              ) !== "apps/api/src/lib/prompt-safety"
            ) {
              return;
            }
            for (const specifier of node.specifiers) {
              const local = getImportLocalName(specifier);
              const imported = getImportedName(specifier);
              if (local && imported) {
                types.set(local, imported);
              }
            }
          },
          ObjectExpression(node) {
            if (
              !node.properties.some(
                (entry) =>
                  entry.type === "Property" &&
                  (getPropertyName(entry.key) === "system" ||
                    getPropertyName(entry.key) === "systemSafe"),
              )
            ) {
              return;
            }
            for (const entry of node.properties) {
              if (entry.type !== "Property") {
                continue;
              }
              const name = getPropertyName(entry.key);
              if (name !== "prompt" && name !== "messages") {
                continue;
              }
              const type =
                name === "prompt" ? "DocumentPrompt" : "DocumentMessages";
              const annotation =
                entry.value.type === "TSSatisfiesExpression"
                  ? entry.value.typeAnnotation
                  : undefined;
              const binding =
                annotation?.type === "TSTypeReference" &&
                annotation.typeName.type === "Identifier"
                  ? types.get(annotation.typeName.name)
                  : undefined;
              if (binding !== type) {
                if (
                  !guardEnforcesLine({
                    guard: "document-prompt-input",
                    file: filenameForContext(context),
                    line: context.sourceCode.getLocFromIndex(entry.range[0])
                      .line,
                  })
                ) {
                  continue;
                }
                context.report({
                  node: entry,
                  messageId: "input",
                  data: { type },
                });
              }
            }
          },
        };
      },
    },
  },
} satisfies Plugin;

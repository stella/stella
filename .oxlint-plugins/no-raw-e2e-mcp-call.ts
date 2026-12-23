/**
 * Browser specs call MCP through `apps/web/e2e/helpers/mcp.ts`. A tool that
 * fails still answers with HTTP 200, so a spec that posts to the endpoint
 * itself and checks the status proves nothing about the tool. The owner
 * returns the parsed result and fails on `isError`.
 *
 * Syntax only: a string or template that ends in the path segment `/mcp`. An
 * endpoint put together from shorter pieces is not seen.
 */
import type { Plugin } from "@oxlint/plugins";

import { isStringLiteral, templateElementRaw } from "./utils.ts";

const ENDPOINT = /\/mcp\/?$/u;

export default {
  meta: { name: "no-raw-e2e-mcp-call" },
  rules: {
    "no-raw-e2e-mcp-call": {
      meta: {
        type: "problem",
        messages: {
          useOwner:
            "Call MCP with callMcpTool() from apps/web/e2e/helpers/mcp.ts, which returns the parsed result and fails when the tool reports an error, or with refusedMcpTool() when the call must be refused.",
        },
      },
      createOnce(context) {
        return {
          Literal(node) {
            const parentType = node.parent?.type;
            if (
              isStringLiteral(node) &&
              parentType !== "ImportDeclaration" &&
              parentType !== "ExportNamedDeclaration" &&
              parentType !== "ExportAllDeclaration" &&
              ENDPOINT.test(node.value)
            ) {
              context.report({ node, messageId: "useOwner" });
            }
          },
          TemplateLiteral(node) {
            if (ENDPOINT.test(templateElementRaw(node.quasis.at(-1)) ?? "")) {
              context.report({ node, messageId: "useOwner" });
            }
          },
        };
      },
    },
  },
} satisfies Plugin;

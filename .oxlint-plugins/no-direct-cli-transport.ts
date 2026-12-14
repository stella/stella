/**
 * CLI commands never call REST endpoints directly through `fetch` or `apiFetch`.
 *
 * `stella auth login` issues an MCP-audience OAuth token, which REST `/v1/*`
 * routes intentionally reject with 401. Every CLI command must invoke MCP
 * capabilities (and, for binary payloads, the presigned-transfer owners
 * `upload-document.ts` and `save-download.ts`) instead of calling HTTP directly.
 *
 * Detection boundary:
 * - Flags value imports (and re-exports) of `api-fetch` outside
 *   `CLI_TRANSPORT_OWNERS`.
 * - Flags direct calls to `apiFetch(...)` and `fetch(...)` (including
 *   `globalThis.fetch`, `window.fetch`, `self.fetch`, and computed property
 *   access `globalThis["fetch"]`).
 * - Indirect aliases passed through function parameters or runtime wrappers are
 *   outside this syntactic guard.
 */
import { eslintCompatPlugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  filenameForContext,
  getPropertyName,
  isAstNode,
  isIdentifier,
} from "./utils.ts";

const GUARD_ID = "no-direct-cli-transport";

/**
 * Sanctioned HTTP transport owners inside `packages/cli/src`, as
 * repository-relative paths. Add an owner here only when the module owns
 * OAuth discovery/exchange, MCP JSON-RPC transport, compatibility probing,
 * or presigned object-storage transfer.
 */
export const CLI_TRANSPORT_OWNERS: readonly string[] = [
  "packages/cli/src/api-fetch.ts",
  "packages/cli/src/mcp-client.ts",
  "packages/cli/src/auth/token-exchange.ts",
  "packages/cli/src/auth/oauth-metadata.ts",
  "packages/cli/src/compatibility.ts",
  "packages/cli/src/upload-document.ts",
  "packages/cli/src/save-download.ts",
];

const API_FETCH_MODULE_PATTERN = /(?:^|\/)api-fetch(?:\.[cm]?[jt]s)?$/u;
const GLOBAL_FETCH_RECEIVERS = new Set(["globalThis", "window", "self"]);

const isCliTransportOwner = (filename: string): boolean => {
  const normalized = filename.replaceAll("\\", "/");
  return CLI_TRANSPORT_OWNERS.some(
    (owner) => normalized === owner || normalized.endsWith(`/${owner}`),
  );
};

const isDirectFetchCallee = (callee: unknown): boolean => {
  if (!isAstNode(callee)) {
    return false;
  }
  if (isIdentifier(callee, "fetch")) {
    return true;
  }
  if (
    callee.type === "MemberExpression" &&
    isAstNode(callee.object) &&
    callee.object.type === "Identifier" &&
    typeof callee.object.name === "string" &&
    GLOBAL_FETCH_RECEIVERS.has(callee.object.name) &&
    getPropertyName(callee.property) === "fetch"
  ) {
    return true;
  }
  return false;
};

const isApiFetchModuleSpecifier = (source: unknown): boolean =>
  isAstNode(source) &&
  source.type === "Literal" &&
  typeof source.value === "string" &&
  API_FETCH_MODULE_PATTERN.test(source.value);

export default eslintCompatPlugin({
  meta: { name: "no-direct-cli-transport" },
  rules: {
    "no-direct-cli-transport": {
      meta: {
        type: "problem",
        messages: {
          noDirectApiFetchImport:
            "CLI commands must not import api-fetch directly: CLI OAuth tokens carry the MCP audience and are rejected by REST routes. Use callTool / invokeCapabilityTool (or the presigned upload/download owners).",
          noDirectApiFetchCall:
            "CLI commands must not call apiFetch() directly. Route requests through MCP capabilities or a sanctioned CLI transport owner.",
          noDirectFetchCall:
            "CLI commands must not call fetch() directly. Route API calls through MCP capabilities and object-storage transfers through upload-document.ts or save-download.ts.",
        },
      },
      createOnce(context) {
        return {
          ImportDeclaration(node) {
            const filename = filenameForContext(context);
            if (isCliTransportOwner(filename)) {
              return;
            }
            if (
              node.importKind === "type" ||
              !isApiFetchModuleSpecifier(node.source)
            ) {
              return;
            }
            const line = node.loc.start.line;
            if (!guardEnforcesLine({ guard: GUARD_ID, file: filename, line })) {
              return;
            }
            context.report({ node, messageId: "noDirectApiFetchImport" });
          },
          ExportNamedDeclaration(node) {
            const filename = filenameForContext(context);
            if (isCliTransportOwner(filename)) {
              return;
            }
            if (
              node.exportKind === "type" ||
              !isApiFetchModuleSpecifier(node.source)
            ) {
              return;
            }
            const line = node.loc.start.line;
            if (!guardEnforcesLine({ guard: GUARD_ID, file: filename, line })) {
              return;
            }
            context.report({ node, messageId: "noDirectApiFetchImport" });
          },
          CallExpression(node) {
            const filename = filenameForContext(context);
            if (isCliTransportOwner(filename)) {
              return;
            }
            const line = node.loc.start.line;
            if (!guardEnforcesLine({ guard: GUARD_ID, file: filename, line })) {
              return;
            }
            if (isIdentifier(node.callee, "apiFetch")) {
              context.report({ node, messageId: "noDirectApiFetchCall" });
              return;
            }
            if (isDirectFetchCallee(node.callee)) {
              context.report({ node, messageId: "noDirectFetchCall" });
            }
          },
        };
      },
    },
  },
});

import { eslintCompatPlugin } from "@oxlint/plugins";
// Ban hand-written API URL strings in fetch() / new Request() / new URL(),
// and confine the two deployment API bases to their owning resolver.
//
// The browser API is deliberately routed through the web origin's `/api`
// prefix. The separately advertised API origin remains public for desktop,
// CLI, MCP, and integrations. A browser call that reaches directly for
// `env.VITE_API_URL` silently restores CORS preflights; a hand-written `/api`
// path bypasses the prefix/rewrite contract and can drift from it.
//
// Hardcoding `${env.VITE_API_URL}/v1/...` is the same latent bug a step
// removed: the API origin and the `/v1` version prefix get re-typed at
// every callsite instead of living in one place.
//
// Allowed:
//   - apiUrl(`/entities/...`) from `@/lib/api-url` (owns origin + `/v1`)
//   - the API client (`@/lib/api`) — compile-time route checking
//   - browserApiBaseUrl from `@/lib/api-origins`
//   - externalApiUrl()/externalApiOrigin for explicit non-browser handoffs
//   - other service bases (e.g. `${DESKTOP_BRIDGE_URL}/v1/...`)
//
// Flagged (first argument of fetch / new Request / new URL):
//   - a string literal starting with `/api` or `/v1`
//   - a template literal starting with `/api` or `/v1`
//   - a template literal starting with `${env.VITE_API_URL}` then `/v1`
//
// `no-api-media-url`: the page's credentialless embedder policy sends an
// element's own (no-cors) request to another origin without cookies, so an
// API URL in `<img src>`, `<video poster>` and the like fails on a
// cross-origin API. Such sources go through `useMediaSource`, which keeps the
// API URL on a same-origin API and loads the file's storage link otherwise.
// Flagged:
//   - a media element's source attribute, or an assigned `.src`/`.poster`,
//     whose value calls an API URL builder or a hand-written `/api`/`/v1`
//     path, directly or through a same-file binding or helper
//   - an API URL built for a user file rendition or a matter file thumbnail
//     outside their owner, `lib/files/api-file-source.ts`
import type { Context } from "@oxlint/plugins";

import {
  everyNode,
  getCalleeName,
  getPropertyName,
  isAstNode,
  isFileIn,
  isIdentifier,
  isIdentifierReference,
  isMemberAccess,
  isStringLiteral,
  jsxName,
  resolveVariable,
  stableInitializer,
} from "./utils.ts";
import type { AstNode } from "./utils.ts";

// `/api...` or `/v1...` — a relative path that must not be fetched
// directly, or a versioned path that belongs behind apiUrl().
const RELATIVE_API_PATH = /^\/(?:api|v1)(?:\/|$)/u;
const V1_PATH = /^\/v1(?:\/|$)/u;

const API_ENV_KEYS = ["VITE_API_URL", "VITE_BROWSER_API_URL"] as const;
const API_ENV_OWNERS = [
  "apps/web/src/env.ts",
  "apps/web/src/lib/api-origins.ts",
] as const;

const isDirectApiEnvAccess = (node: unknown): node is AstNode =>
  isAstNode(node) &&
  node.type === "MemberExpression" &&
  isIdentifier(node.object, "env") &&
  API_ENV_KEYS.some((key) => getPropertyName(node.property) === key);

// Raw text of a TemplateLiteral quasi (the static chunk between `${}`
// holes) at `index`. Returns null when the index or node shape is off.
const quasiText = (template: AstNode, index: number): string | null => {
  const quasis = template.quasis;
  if (!Array.isArray(quasis)) {
    return null;
  }
  const element = quasis[index];
  if (!isAstNode(element)) {
    return null;
  }
  const value = element.value;
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const raw = (value as { raw?: unknown }).raw;
  return typeof raw === "string" ? raw : null;
};

// True when `arg` is a URL that should be built with apiUrl() instead.
const isHandWrittenApiUrl = (arg: unknown): boolean => {
  if (isStringLiteral(arg)) {
    return RELATIVE_API_PATH.test(arg.value);
  }
  if (!isAstNode(arg) || arg.type !== "TemplateLiteral") {
    return false;
  }

  const head = quasiText(arg, 0);
  if (head !== null && RELATIVE_API_PATH.test(head)) {
    return true;
  }

  // `${env.VITE_API_URL}` is the leading interpolation; `/v1...` follows.
  const expressions = arg.expressions;
  if (head !== "" || !Array.isArray(expressions)) {
    return false;
  }
  if (!isMemberAccess(expressions[0], "env", "VITE_API_URL")) {
    return false;
  }
  const next = quasiText(arg, 1);
  return next !== null && V1_PATH.test(next);
};

// Functions whose result is an API URL the browser would request.
const API_URL_BUILDERS: ReadonlySet<string> = new Set([
  "apiUrl",
  "apiFileUrl",
  "browserApiBaseUrl",
  "browserApiRootUrl",
  "toBrowserApiUrl",
]);

// Intrinsic elements that fetch their own source, and the attributes naming it.
const MEDIA_SOURCE_ATTRIBUTES: Readonly<Record<string, readonly string[]>> = {
  audio: ["src"],
  embed: ["src"],
  iframe: ["src"],
  image: ["href", "xlinkHref"],
  img: ["src", "srcSet"],
  input: ["src"],
  source: ["src", "srcSet"],
  track: ["src"],
  video: ["src", "poster"],
};
const MEDIA_SOURCE_PROPERTIES: ReadonlySet<string> = new Set([
  "poster",
  "src",
  "srcset",
]);

const API_FILE_OWNER = "apps/web/src/lib/files/api-file-source.ts";
// `apiUrl` paths of the files `useMediaSource` loads, with each
// interpolation read as one segment.
const API_FILE_PATH =
  /^\/(?:user-files\/[^/]+\/(?:content|thumbnail)|files\/[^/]+\/thumbnail\/[^/]+)(?:[?#]|$)/u;

// A template's static shape: quasis joined with `*` for each interpolation.
const pathShape = (node: unknown): string | null => {
  if (isStringLiteral(node)) {
    return node.value;
  }
  if (!isAstNode(node) || node.type !== "TemplateLiteral") {
    return null;
  }
  const quasis = node.quasis;
  if (!Array.isArray(quasis)) {
    return null;
  }
  const parts: string[] = [];
  for (let index = 0; index < quasis.length; index++) {
    const text = quasiText(node, index);
    if (text === null) {
      return null;
    }
    parts.push(text);
  }
  return parts.join("*");
};

const isApiUrlValue = (node: AstNode): boolean => {
  if (node.type === "CallExpression") {
    const name = getCalleeName(node.callee);
    return name !== null && API_URL_BUILDERS.has(name.split(".").at(-1) ?? "");
  }
  const shape = pathShape(node);
  return shape !== null && RELATIVE_API_PATH.test(shape);
};

// Whether `value` yields an API URL, following identifiers (values and
// called helpers) declared once in this file.
const yieldsApiUrl = (context: Context, value: unknown): boolean => {
  const seen = new Set<unknown>();
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const root = pending.pop();
    if (seen.has(root)) {
      continue;
    }
    seen.add(root);
    for (const node of everyNode(root)) {
      if (isApiUrlValue(node)) {
        return true;
      }
      if (isIdentifierReference(node)) {
        const variable = resolveVariable(context, node);
        const init = variable === null ? null : stableInitializer(variable);
        if (init !== null) {
          pending.push(init);
        }
      }
    }
  }
  return false;
};

const mediaSourceValue = (attribute: AstNode, element: string): unknown => {
  const names = MEDIA_SOURCE_ATTRIBUTES[element];
  const name = jsxName(attribute.name);
  if (names === undefined || name === null || !names.includes(name)) {
    return null;
  }
  const value = attribute.value;
  return isAstNode(value) && value.type === "JSXExpressionContainer"
    ? value.expression
    : value;
};

export default eslintCompatPlugin({
  meta: { name: "no-raw-api-url" },
  rules: {
    "no-direct-api-env": {
      meta: {
        type: "problem",
        messages: {
          directApiEnv:
            "Read API deployment bases through '@/lib/api-origins'. The " +
            "browser and externally advertised API endpoints have different " +
            "security and transport contracts.",
        },
      },
      createOnce(context) {
        return {
          before() {
            return !isFileIn(context, API_ENV_OWNERS);
          },
          MemberExpression(node: unknown) {
            if (isDirectApiEnvAccess(node)) {
              context.report({ node, messageId: "directApiEnv" });
            }
          },
        };
      },
    },
    "no-api-media-url": {
      meta: {
        type: "problem",
        messages: {
          apiMediaUrl:
            "Load an API file in a media element through useMediaSource from " +
            "'@/lib/files/api-file-source'. An element's own request to a " +
            "cross-origin API carries no session cookie.",
          apiFilePath:
            "Build a user file or matter file thumbnail URL with apiFileUrl " +
            "from '@/lib/files/api-file-source', and load it in an element " +
            "through useMediaSource.",
        },
      },
      createOnce(context) {
        let ownsApiFiles = false;
        return {
          before() {
            ownsApiFiles = isFileIn(context, [API_FILE_OWNER]);
          },
          CallExpression(node: unknown) {
            if (ownsApiFiles || !isAstNode(node)) {
              return;
            }
            const name = getCalleeName(node.callee);
            if (name !== "apiUrl" && name !== "browserApiRootUrl") {
              return;
            }
            const path = Array.isArray(node.arguments)
              ? pathShape(node.arguments[0])
              : null;
            if (path !== null && API_FILE_PATH.test(path)) {
              context.report({ node, messageId: "apiFilePath" });
            }
          },
          JSXOpeningElement(node: unknown) {
            if (!isAstNode(node) || !Array.isArray(node.attributes)) {
              return;
            }
            const element = jsxName(node.name);
            if (element === null) {
              return;
            }
            for (const attribute of node.attributes) {
              if (!isAstNode(attribute) || attribute.type !== "JSXAttribute") {
                continue;
              }
              const value = mediaSourceValue(attribute, element);
              if (value !== null && yieldsApiUrl(context, value)) {
                context.report({ node: attribute, messageId: "apiMediaUrl" });
              }
            }
          },
          AssignmentExpression(node: unknown) {
            if (
              isAstNode(node) &&
              isAstNode(node.left) &&
              node.left.type === "MemberExpression" &&
              MEDIA_SOURCE_PROPERTIES.has(
                (getPropertyName(node.left.property) ?? "").toLowerCase(),
              ) &&
              yieldsApiUrl(context, node.right)
            ) {
              context.report({ node, messageId: "apiMediaUrl" });
            }
          },
        };
      },
    },
    "no-raw-api-url": {
      meta: {
        type: "problem",
        messages: {
          rawApiUrl:
            "Build API URLs with apiUrl() or call the API client. The " +
            "shared resolver owns the same-origin `/api` prefix.",
        },
      },
      createOnce(context) {
        const checkFirstArg = (args: unknown) => {
          if (!Array.isArray(args) || args.length === 0) {
            return;
          }
          if (isHandWrittenApiUrl(args[0])) {
            context.report({ node: args[0], messageId: "rawApiUrl" });
          }
        };

        return {
          CallExpression(node: unknown) {
            if (isAstNode(node) && isIdentifier(node.callee, "fetch")) {
              checkFirstArg(node.arguments);
            }
          },
          NewExpression(node: unknown) {
            if (!isAstNode(node)) {
              return;
            }
            if (
              isIdentifier(node.callee, "Request") ||
              isIdentifier(node.callee, "URL")
            ) {
              checkFirstArg(node.arguments);
            }
          },
        };
      },
    },
  },
});

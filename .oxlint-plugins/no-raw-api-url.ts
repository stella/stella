import type { Context, Plugin } from "@oxlint/plugins";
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
//   - a media element's source attribute (JSX or `createElement` props) or
//     an assigned `.src`/`.poster`/`.srcset` whose value is an API URL: an
//     API URL builder's result (`externalApiOrigin` included, imported under
//     any name; `toBrowserApiUrl` whatever it is given, since the API's
//     origin is configured at run time), a hand-written `/api`/`/v1`
//     path, a string led by either or by `env.VITE_API_URL`, or a `new URL`
//     against one. The value is followed
//     through what can become it within the file: bindings and functions,
//     the property read from an object literal, conditional and logical
//     branches; every candidate of a `srcset` is checked
//     (the effective one: a later attribute or property, or a spread object
//     known to supply it, hides an earlier one); a `.src` assignment unless
//     its receiver is a plain object or array literal
//   - such a URL handed to `urlMediaSource`, the only way to build a
//     `{ type: "url" }` media source
//   - an API URL built for a user file rendition or a matter file thumbnail
//     outside their owner, `lib/files/api-file-source.ts`
import { panic } from "better-result";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  filenameForContext,
  getCalleeName,
  getPropertyName,
  isAstNode,
  isFileIn,
  isIdentifier,
  isIdentifierReference,
  isMemberAccess,
  isSingleAssignment,
  isStringLiteral,
  jsxName,
  resolveImport,
  resolveVariable,
  stableInitializer,
  unwrapExpression,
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
  "externalApiOrigin",
  "toBrowserApiUrl",
]);
// Builders that take an API path, whose chat file and matter thumbnail paths
// belong to `apiFileUrl`.
const API_PATH_BUILDERS: ReadonlySet<string> = new Set([
  "apiUrl",
  "browserApiRootUrl",
]);

// Intrinsic elements that fetch their own source, and the attributes naming
// it. A map, so a tag such as `constructor` finds nothing inherited.
const MEDIA_SOURCE_ATTRIBUTES: ReadonlyMap<string, readonly string[]> = new Map(
  [
    ["audio", ["src"]],
    ["embed", ["src"]],
    ["iframe", ["src"]],
    ["image", ["href", "xlinkHref"]],
    ["img", ["src", "srcSet"]],
    ["input", ["src"]],
    ["source", ["src", "srcSet"]],
    ["track", ["src"]],
    ["video", ["src", "poster"]],
  ],
);
const MEDIA_SOURCE_PROPERTIES: ReadonlySet<string> = new Set([
  "poster",
  "src",
  "srcset",
]);

const API_FILE_OWNER = "apps/web/src/lib/files/api-file-source.ts";
// `apiUrl` paths (or `browserApiRootUrl` paths with their version) of the
// files `useMediaSource` loads, with each interpolation read as one segment
// (`*`); an interpolated rendition may be either.
const API_FILE_PATH =
  /^(?:\/v1)?\/(?:user-files\/[^/]+\/(?:content|thumbnail|\*)|files\/[^/]+\/thumbnail\/[^/]+)(?:[?#]|$)/u;

// Modules that own the API URL builders; an import from one of them under
// another name is still that builder.
const API_URL_MODULE =
  /(?:^|\/)lib\/(?:api-url|api-origins|files\/api-file-source)$/u;

// The builder `callee` may be: the export it is imported as from its owner,
// a same-file alias of one, or, unresolved, the name it is spelled with
// (`apiUrl`, `api.apiUrl`). An import from another module or a same-file
// function is not one, whatever its name.
const builderName = (
  context: Context,
  callee: unknown,
  seen = new Set<unknown>(),
): string | null => {
  const expression = unwrapExpression(callee);
  if (expression === null || seen.has(expression)) {
    return null;
  }
  seen.add(expression);
  const imported = resolveImport(context, expression);
  if (imported !== null) {
    return API_URL_MODULE.test(imported.moduleId) ? imported.imported : null;
  }
  if (isIdentifierReference(expression)) {
    const variable = resolveVariable(context, expression);
    const init = variable === null ? null : stableInitializer(variable);
    if (init !== null) {
      return builderName(context, init, seen);
    }
    if (localFunction(context, expression) !== null) {
      return null;
    }
  }
  return getCalleeName(expression)?.split(".").at(-1) ?? null;
};

const calleeIsOneOf = (
  context: Context,
  callee: unknown,
  names: ReadonlySet<string>,
): boolean => names.has(builderName(context, callee) ?? "");

// The value a same-file binding holds, followed through its stable
// initializers; any other expression is its own value.
const boundValue = (context: Context, node: unknown): AstNode | null => {
  let current = unwrapExpression(node);
  const seen = new Set<unknown>();
  while (isIdentifierReference(current) && !seen.has(current)) {
    seen.add(current);
    const variable = resolveVariable(context, current);
    current = unwrapExpression(
      variable === null ? null : stableInitializer(variable),
    );
  }
  return current;
};

const FUNCTION_TYPES: ReadonlySet<string> = new Set([
  "ArrowFunctionExpression",
  "FunctionDeclaration",
  "FunctionExpression",
]);

// The function a called name is bound to once in this file: a function
// declaration, or a binding initialized with a function.
const localFunction = (context: Context, callee: unknown): AstNode | null => {
  const expression = unwrapExpression(callee);
  if (!isIdentifierReference(expression)) {
    return null;
  }
  const variable = resolveVariable(context, expression);
  if (variable === null) {
    return null;
  }
  const definition = variable.defs.at(0);
  if (
    variable.defs.length === 1 &&
    definition?.type === "FunctionName" &&
    isAstNode(definition.node) &&
    isSingleAssignment(variable)
  ) {
    return definition.node;
  }
  const init = stableInitializer(variable);
  return init !== null && FUNCTION_TYPES.has(init.type) ? init : null;
};

// What a function can return: its expression body, or the argument of each
// `return` in its own body (not in a nested function).
const returnedValues = (fn: AstNode): unknown[] => {
  if (isAstNode(fn.body) && fn.body.type !== "BlockStatement") {
    return [fn.body];
  }
  const values: unknown[] = [];
  const pending: unknown[] = [fn.body];
  while (pending.length > 0) {
    const current = pending.pop();
    if (Array.isArray(current)) {
      for (const item of current) {
        pending.push(item);
      }
      continue;
    }
    if (!isAstNode(current) || FUNCTION_TYPES.has(current.type)) {
      continue;
    }
    if (current.type === "ReturnStatement") {
      values.push(current.argument);
      continue;
    }
    for (const [key, value] of Object.entries(current)) {
      if (key !== "parent" && typeof value === "object") {
        pending.push(value);
      }
    }
  }
  return values;
};

// The values `object.key` can hold when `object` is an object literal,
// directly or through a same-file binding: the property spelled `key`, or
// that property of an object it spreads. Read right to left, so a later
// property that is known to supply `key` hides everything before it; a spread
// of an object not known here may or may not, so reading goes on past it.
// Each value comes with the entry of the outermost literal that supplies it:
// the property itself, or the spread it comes through.
type PropertyValue = { value: unknown; entry: AstNode };

// The key a property or member names: its identifier, or a string literal
// (`["src"]`); null for a computed key not known here.
const propertyKey = (node: AstNode): string | null => {
  const key = node.type === "Property" ? node.key : node.property;
  if (node.computed !== true) {
    return getPropertyName(key);
  }
  return isStringLiteral(key) ? key.value : null;
};
type PropertyRead = { values: PropertyValue[]; supplied: boolean };

const propertyRead = (
  context: Context,
  object: unknown,
  key: string,
  seen = new Set<unknown>(),
): PropertyRead => {
  const value = boundValue(context, object);
  if (value?.type !== "ObjectExpression" || seen.has(value)) {
    return { values: [], supplied: false };
  }
  seen.add(value);
  const properties = Array.isArray(value.properties) ? value.properties : [];
  const values: PropertyValue[] = [];
  for (const property of properties.toReversed()) {
    if (!isAstNode(property)) {
      continue;
    }
    if (property.type === "SpreadElement") {
      const spread = propertyRead(context, property.argument, key, seen);
      for (const { value: spreadValue } of spread.values) {
        values.push({ value: spreadValue, entry: property });
      }
      if (spread.supplied) {
        return { values, supplied: true };
      }
      continue;
    }
    if (property.type === "Property" && propertyKey(property) === key) {
      values.push({ value: property.value, entry: property });
      return { values, supplied: true };
    }
  }
  return { values, supplied: false };
};

type ConcatPart =
  { type: "text"; text: string } | { type: "value"; node: unknown };

// A string built by a literal, a template or `+`, as its static text and its
// interpolated values in order (a value bound to a string literal is text);
// null for any other expression.
const concatParts = (context: Context, node: AstNode): ConcatPart[] | null => {
  const valuePart = (value: unknown): ConcatPart => {
    const known = boundValue(context, value);
    return isStringLiteral(known)
      ? { type: "text", text: known.value }
      : { type: "value", node: value };
  };
  if (isStringLiteral(node)) {
    return [{ type: "text", text: node.value }];
  }
  if (node.type === "TemplateLiteral") {
    const quasis = Array.isArray(node.quasis) ? node.quasis : [];
    const expressions = Array.isArray(node.expressions) ? node.expressions : [];
    const parts: ConcatPart[] = [];
    for (let index = 0; index < quasis.length; index++) {
      const text = quasiText(node, index);
      if (text === null) {
        return null;
      }
      parts.push({ type: "text", text });
      if (index < expressions.length) {
        parts.push(valuePart(expressions.at(index)));
      }
    }
    return parts;
  }
  if (node.type === "BinaryExpression" && node.operator === "+") {
    const operand = (side: unknown): ConcatPart[] => {
      const inner = unwrapExpression(side);
      return (
        (inner === null ? null : concatParts(context, inner)) ?? [
          valuePart(side),
        ]
      );
    };
    return [...operand(node.left), ...operand(node.right)];
  }
  return null;
};

// A path's static shape, `*` for each interpolation not known here.
const pathShape = (context: Context, node: unknown): string | null => {
  const value = boundValue(context, node);
  const parts = value === null ? null : concatParts(context, value);
  return (
    parts?.map((part) => (part.type === "text" ? part.text : "*")).join("") ??
    null
  );
};

// HTML's ASCII whitespace, which alone separates `srcset` URLs.
const HTML_SPACE: ReadonlySet<string> = new Set(["\t", "\n", "\f", "\r", " "]);

// The start of each `srcset` candidate, as the HTML parser splits them: a
// URL runs to whitespace (a comma inside it is part of it; trailing commas
// end the candidate), then descriptors run to a comma outside parentheses.
// A candidate starts with its URL's text (`*` for each interpolation in it),
// or with the value it is led by.
const srcsetCandidateStarts = (parts: readonly ConcatPart[]): ConcatPart[] => {
  const starts: ConcatPart[] = [];
  let state: "between" | "url" | "descriptors" = "between";
  let url = "";
  let valueLed = false;
  let inParentheses = false;
  // Ends the URL and says whether its trailing comma also ends the candidate.
  const endUrl = (): boolean => {
    if (!valueLed) {
      let end = url.length;
      while (end > 0 && url.at(end - 1) === ",") {
        end--;
      }
      starts.push({ type: "text", text: url.slice(0, end) });
    }
    const endsCandidate = url.endsWith(",");
    url = "";
    valueLed = false;
    return endsCandidate;
  };
  for (const part of parts) {
    if (part.type === "value") {
      if (state === "between") {
        starts.push(part);
        valueLed = true;
        state = "url";
      } else if (state === "url") {
        url += "*";
      }
      continue;
    }
    for (const char of part.text) {
      const space = HTML_SPACE.has(char);
      switch (state) {
        case "between":
          if (!space && char !== ",") {
            url = char;
            state = "url";
          }
          break;
        case "url":
          if (space) {
            state = endUrl() ? "between" : "descriptors";
          } else {
            url += char;
          }
          break;
        case "descriptors":
          if (char === "(") {
            inParentheses = true;
          } else if (char === ")") {
            inParentheses = false;
          } else if (char === "," && !inParentheses) {
            state = "between";
          }
          break;
        default:
          state satisfies never;
          return panic("Unhandled srcset parser state");
      }
    }
  }
  if (state === "url") {
    endUrl();
  }
  return starts;
};

// Whether a URL string brings its own host (`https://…`, `//host/…`), so a
// base it is resolved against does not apply to it. `https:a.png` takes the
// host of a base with the same scheme.
const OWN_HOST = /^(?:[a-z][a-z\d+.-]*:)?\/\//iu;
const LEADING_SPACE = /^[\t\n\f\r ]+/u;
const suppliesOwnOrigin = (context: Context, node: unknown): boolean => {
  const value = boundValue(context, node);
  const lead = value === null ? null : concatParts(context, value)?.at(0);
  return (
    lead?.type === "text" && OWN_HOST.test(lead.text.replace(LEADING_SPACE, ""))
  );
};

const isApiUrlValue = (context: Context, node: AstNode): boolean =>
  (node.type === "CallExpression" &&
    calleeIsOneOf(context, node.callee, API_URL_BUILDERS)) ||
  isDirectApiEnvAccess(node) ||
  isHandWrittenApiUrl(node);

// The values a call passes through: a same-file function's returns, the
// URL behind `.toString()`, the entries of an array literal's `.join()`, and
// the argument of `String()` or `encodeURI()`.
const followCall = (
  context: Context,
  call: AstNode,
  follow: (next: unknown) => void,
) => {
  const fn = localFunction(context, call.callee);
  if (fn !== null) {
    for (const value of returnedValues(fn)) {
      follow(value);
    }
    return;
  }
  const callee = unwrapExpression(call.callee);
  const args: unknown[] = Array.isArray(call.arguments) ? call.arguments : [];
  if (isIdentifier(callee, "String") || isIdentifier(callee, "encodeURI")) {
    follow(args.at(0));
    return;
  }
  if (callee?.type !== "MemberExpression" || callee.computed === true) {
    return;
  }
  const method = getPropertyName(callee.property);
  if (method === "toString") {
    follow(callee.object);
  }
  const array = boundValue(context, callee.object);
  if (
    method === "join" &&
    array?.type === "ArrayExpression" &&
    Array.isArray(array.elements)
  ) {
    for (const element of array.elements) {
      follow(element);
    }
  }
};

// How a value is read: one URL, or a `srcset` list whose every candidate is
// fetched.
type ValueMode = "url" | "srcset";

type PendingValue =
  | { type: "value"; node: unknown; mode: ValueMode }
  | { type: "property"; object: unknown; key: string; mode: ValueMode };

// Whether `value` yields an API URL. Follows only what can become the value:
// a binding's initializer, a same-file function's returns, the property read
// from an object literal, both branches of a conditional or logical
// expression, and the text a string starts with (every candidate's start for
// a `srcset`). A call to any other function is not followed: what it returns
// is not its argument.
const yieldsApiUrl = (
  context: Context,
  value: unknown,
  mode: ValueMode = "url",
): boolean => {
  const seen = {
    url: new Set<unknown>(),
    srcset: new Set<unknown>(),
  } satisfies Record<ValueMode, Set<unknown>>;
  const pending: PendingValue[] = [{ type: "value", node: value, mode }];
  const follow = (node: unknown, nextMode: ValueMode) => {
    pending.push({ type: "value", node, mode: nextMode });
  };
  while (pending.length > 0) {
    const item = pending.pop();
    if (item === undefined) {
      break;
    }
    if (item.type === "property") {
      for (const { value: next } of propertyRead(context, item.object, item.key)
        .values) {
        follow(next, item.mode);
      }
      continue;
    }
    const node = unwrapExpression(item.node);
    if (node === null) {
      continue;
    }
    if (seen[item.mode].has(node)) {
      continue;
    }
    seen[item.mode].add(node);
    if (isApiUrlValue(context, node)) {
      return true;
    }
    const parts = concatParts(context, node);
    if (parts !== null) {
      if (item.mode === "srcset") {
        for (const start of srcsetCandidateStarts(parts)) {
          if (start.type === "value") {
            follow(start.node, "url");
          } else if (RELATIVE_API_PATH.test(start.text)) {
            return true;
          }
        }
        continue;
      }
      const shape = parts
        .map((part) => (part.type === "text" ? part.text : "*"))
        .join("");
      if (RELATIVE_API_PATH.test(shape)) {
        return true;
      }
      const lead = parts.find(
        (part) => part.type === "value" || part.text !== "",
      );
      if (lead?.type === "value") {
        follow(lead.node, "url");
      }
      continue;
    }
    switch (node.type) {
      case "ConditionalExpression":
        follow(node.consequent, item.mode);
        follow(node.alternate, item.mode);
        break;
      case "LogicalExpression":
        follow(node.left, item.mode);
        follow(node.right, item.mode);
        break;
      case "SequenceExpression":
        follow(
          Array.isArray(node.expressions) ? node.expressions.at(-1) : null,
          item.mode,
        );
        break;
      case "AwaitExpression":
        follow(node.argument, item.mode);
        break;
      case "Identifier":
        follow(boundValue(context, node), item.mode);
        break;
      case "MemberExpression": {
        const key = propertyKey(node);
        if (key !== null) {
          pending.push({
            type: "property",
            object: node.object,
            key,
            mode: item.mode,
          });
        }
        // A URL object's `href` is the URL it was built from.
        if (
          key === "href" &&
          boundValue(context, node.object)?.type !== "ObjectExpression"
        ) {
          follow(node.object, item.mode);
        }
        break;
      }
      case "NewExpression":
        // `new URL(path, base)` is on the API when the path is, or when the
        // base is and the path takes its origin.
        if (isIdentifier(node.callee, "URL") && Array.isArray(node.arguments)) {
          follow(node.arguments.at(0), "url");
          if (!suppliesOwnOrigin(context, node.arguments.at(0))) {
            follow(node.arguments.at(1), "url");
          }
        }
        break;
      case "CallExpression":
        followCall(context, node, (next) => follow(next, item.mode));
        break;
      default:
        break;
    }
  }
  return false;
};

// A `srcset` names a candidate list; every other source attribute one URL.
const sourceMode = (name: string): ValueMode =>
  name.toLowerCase() === "srcset" ? "srcset" : "url";

// The value of a JSX attribute: its expression, or its literal.
const attributeValue = (attribute: AstNode): unknown => {
  const value = attribute.value;
  return isAstNode(value) && value.type === "JSXExpressionContainer"
    ? value.expression
    : value;
};

// What sets a media element's source attribute `name`: the attribute itself,
// or the property of a spread object. Read right to left, so a later
// attribute or a spread known to supply it hides what comes before.
const jsxSourceValues = (
  context: Context,
  attributes: readonly unknown[],
  name: string,
): { node: AstNode; value: unknown }[] => {
  const found: { node: AstNode; value: unknown }[] = [];
  for (const attribute of attributes.toReversed()) {
    if (!isAstNode(attribute)) {
      continue;
    }
    if (attribute.type === "JSXAttribute") {
      if (jsxName(attribute.name) === name) {
        found.push({ node: attribute, value: attributeValue(attribute) });
        return found;
      }
      continue;
    }
    if (attribute.type === "JSXSpreadAttribute") {
      const spread = propertyRead(context, attribute.argument, name);
      for (const { value } of spread.values) {
        found.push({ node: attribute, value });
      }
      if (spread.supplied) {
        return found;
      }
    }
  }
  return found;
};

// Builds a `{ type: "url" }` media source: what its argument names, the
// element loads as it is.
const URL_MEDIA_SOURCE: ReadonlySet<string> = new Set(["urlMediaSource"]);

// Receivers whose `.src` is a plain field, not a media element's: an object
// or array literal, directly or through a same-file binding. Any other
// receiver may be an element.
const isPlainRecord = (context: Context, receiver: unknown): boolean => {
  const value = boundValue(context, receiver);
  return (
    value?.type === "ObjectExpression" || value?.type === "ArrayExpression"
  );
};

export default {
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
        let namesBuilder = false;
        // A dated changed-lines rollout (scripts/guard-rollouts).
        const report = (
          node: AstNode,
          messageId: "apiMediaUrl" | "apiFilePath",
        ) => {
          if (
            guardEnforcesLine({
              guard: "no-api-media-url",
              file: filenameForContext(context),
              line: context.sourceCode.getLocFromIndex(node.range[0]).line,
            })
          ) {
            context.report({ node, messageId });
          }
        };
        // `createElement("img", props)`: the same source as `<img {...props}>`.
        const reportCreatedMediaSource = (call: AstNode) => {
          const [type, props] = Array.isArray(call.arguments)
            ? call.arguments
            : [];
          const element = isStringLiteral(type) ? type.value : null;
          if (!isAstNode(props)) {
            return;
          }
          // Written in the call, the diagnostic is on the entry that sets
          // the source, the line an edit touches; read through a binding,
          // on the props argument. One per node.
          const literal = unwrapExpression(props)?.type === "ObjectExpression";
          const reported = new Set<AstNode>();
          for (const name of (element === null
            ? undefined
            : MEDIA_SOURCE_ATTRIBUTES.get(element)) ?? []) {
            for (const { value, entry } of propertyRead(context, props, name)
              .values) {
              const node = literal ? entry : props;
              if (
                !reported.has(node) &&
                yieldsApiUrl(context, value, sourceMode(name))
              ) {
                reported.add(node);
                report(node, "apiMediaUrl");
              }
            }
          }
        };
        return {
          before() {
            ownsApiFiles = isFileIn(context, [API_FILE_OWNER]);
            // An alias still spells the builder in its import or initializer.
            const { text } = context.sourceCode;
            namesBuilder = [...URL_MEDIA_SOURCE, ...API_PATH_BUILDERS].some(
              (name) => text.includes(name),
            );
          },
          CallExpression(node: unknown) {
            if (!isAstNode(node)) {
              return;
            }
            const name = getCalleeName(node.callee);
            if (name?.split(".").at(-1) === "createElement") {
              reportCreatedMediaSource(node);
            }
            const args: unknown[] = Array.isArray(node.arguments)
              ? node.arguments
              : [];
            if (!namesBuilder) {
              return;
            }
            const builder = builderName(context, node.callee) ?? "";
            if (
              URL_MEDIA_SOURCE.has(builder) &&
              yieldsApiUrl(context, args.at(0))
            ) {
              report(node, "apiMediaUrl");
            }
            if (ownsApiFiles || !API_PATH_BUILDERS.has(builder)) {
              return;
            }
            const path = pathShape(context, args.at(0));
            if (path !== null && API_FILE_PATH.test(path)) {
              report(node, "apiFilePath");
            }
          },
          JSXOpeningElement(node: unknown) {
            if (!isAstNode(node) || !Array.isArray(node.attributes)) {
              return;
            }
            // An intrinsic tag; `<Widgets.img>` is a component.
            const element =
              isAstNode(node.name) && node.name.type === "JSXIdentifier"
                ? jsxName(node.name)
                : null;
            const names =
              element === null
                ? undefined
                : MEDIA_SOURCE_ATTRIBUTES.get(element);
            for (const name of names ?? []) {
              for (const { node: source, value } of jsxSourceValues(
                context,
                node.attributes,
                name,
              )) {
                if (yieldsApiUrl(context, value, sourceMode(name))) {
                  report(source, "apiMediaUrl");
                }
              }
            }
          },
          AssignmentExpression(node: unknown) {
            if (
              !isAstNode(node) ||
              !isAstNode(node.left) ||
              node.left.type !== "MemberExpression" ||
              !isAstNode(node.right)
            ) {
              return;
            }
            const key = propertyKey(node.left) ?? "";
            // On the value, the line an edit of a wrapped assignment touches.
            if (
              MEDIA_SOURCE_PROPERTIES.has(key.toLowerCase()) &&
              !isPlainRecord(context, node.left.object) &&
              yieldsApiUrl(context, node.right, sourceMode(key))
            ) {
              report(node.right, "apiMediaUrl");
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
} satisfies Plugin;

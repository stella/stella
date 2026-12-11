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
//   - a media element's source attribute (JSX or `createElement` props) or
//     an assigned `.src`/`.poster`/`.srcset` whose value is an API URL: an
//     API URL builder's result (`externalApiOrigin` included, imported under
//     any name), a hand-written `/api`/`/v1` path, a string led by either or
//     by `env.VITE_API_URL`, or a `new URL` against one. The value is
//     followed through what can become it: same-file bindings and functions,
//     the property read from an object literal, conditional and logical
//     branches; every candidate of a `srcset` is checked
//   - a `{ type: "url", url }` object with such a `url` where it is a
//     `MediaSource`: handed to `useMediaSource`, passed as a component prop,
//     or declared, asserted or returned as `MediaSource`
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
// `apiUrl` paths (or `browserApiRootUrl` paths with their version) of the
// files `useMediaSource` loads, with each interpolation read as one segment.
const API_FILE_PATH =
  /^(?:\/v1)?\/(?:user-files\/[^/]+\/(?:content|thumbnail)|files\/[^/]+\/thumbnail\/[^/]+)(?:[?#]|$)/u;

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

// Modules that own the API URL builders; an import from one of them under
// another name is still that builder.
const API_URL_MODULE =
  /(?:^|\/)lib\/(?:api-url|api-origins|files\/api-file-source)$/u;

// Whether `callee` is one of the `names` builders: spelled so (`apiUrl`,
// `api.apiUrl`), imported under another name, or a same-file alias of one.
const calleeIsOneOf = (
  context: Context,
  callee: unknown,
  names: ReadonlySet<string>,
  seen = new Set<unknown>(),
): boolean => {
  const expression = unwrapExpression(callee);
  if (expression === null || seen.has(expression)) {
    return false;
  }
  seen.add(expression);
  const name = getCalleeName(expression);
  if (name !== null && names.has(name.split(".").at(-1) ?? "")) {
    return true;
  }
  const imported = resolveImport(context, expression);
  if (imported !== null) {
    return (
      names.has(imported.imported) && API_URL_MODULE.test(imported.moduleId)
    );
  }
  if (!isIdentifierReference(expression)) {
    return false;
  }
  const variable = resolveVariable(context, expression);
  const init = variable === null ? null : stableInitializer(variable);
  return init !== null && calleeIsOneOf(context, init, names, seen);
};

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
      pending.push(...current);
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
// that property of an object it spreads. A URL object's `href` is the URL it
// was built from. Any other object yields nothing to inspect.
const propertyValues = (
  context: Context,
  object: unknown,
  key: string,
  seen = new Set<unknown>(),
): unknown[] => {
  const value = boundValue(context, object);
  if (value === null || seen.has(value)) {
    return [];
  }
  seen.add(value);
  if (value.type !== "ObjectExpression") {
    return key === "href" ? [value] : [];
  }
  const properties = Array.isArray(value.properties) ? value.properties : [];
  return properties.flatMap((property: unknown) => {
    if (!isAstNode(property)) {
      return [];
    }
    if (property.type === "SpreadElement") {
      return propertyValues(context, property.argument, key, seen);
    }
    return property.type === "Property" &&
      property.computed !== true &&
      getPropertyName(property.key) === key
      ? [property.value]
      : [];
  });
};

type ConcatPart =
  { type: "text"; text: string } | { type: "value"; node: unknown };

// A string built by a literal, a template or `+`, as its static text and its
// interpolated values in order; null for any other expression.
const concatParts = (node: AstNode): ConcatPart[] | null => {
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
        parts.push({ type: "value", node: expressions.at(index) });
      }
    }
    return parts;
  }
  if (node.type === "BinaryExpression" && node.operator === "+") {
    const operand = (side: unknown): ConcatPart[] => {
      const inner = unwrapExpression(side);
      return (
        (inner === null ? null : concatParts(inner)) ?? [
          { type: "value", node: side },
        ]
      );
    };
    return [...operand(node.left), ...operand(node.right)];
  }
  return null;
};

// The start of each comma-separated `srcset` candidate: the URL text it
// begins with (`*` for an interpolation right after it), or the value it
// begins with.
const srcsetCandidateStarts = (parts: readonly ConcatPart[]): ConcatPart[] => {
  const starts: ConcatPart[] = [];
  let atStart = true;
  for (const [partIndex, part] of parts.entries()) {
    if (part.type === "value") {
      if (atStart) {
        starts.push(part);
        atStart = false;
      }
      continue;
    }
    const segments = part.text.split(",");
    for (const [index, segment] of segments.entries()) {
      if (index > 0) {
        atStart = true;
      }
      const trimmed = segment.trimStart();
      if (!atStart || trimmed === "") {
        continue;
      }
      const interpolated =
        index === segments.length - 1 &&
        parts.at(partIndex + 1)?.type === "value";
      const url =
        (interpolated ? `${trimmed}*` : trimmed).split(/\s/u).at(0) ?? "";
      starts.push({ type: "text", text: url });
      atStart = false;
    }
  }
  return starts;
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
      for (const next of propertyValues(context, item.object, item.key)) {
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
    const parts = concatParts(node);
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
        const key =
          node.computed === true ? null : getPropertyName(node.property);
        if (key !== null) {
          pending.push({
            type: "property",
            object: node.object,
            key,
            mode: item.mode,
          });
        }
        break;
      }
      case "NewExpression":
        // `new URL(path, base)` is on the API when either is.
        if (isIdentifier(node.callee, "URL") && Array.isArray(node.arguments)) {
          follow(node.arguments.at(0), "url");
          follow(node.arguments.at(1), "url");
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

// Whether a type annotation names `MediaSource`.
const namesMediaSource = (annotation: unknown): boolean =>
  everyNode(annotation).some(
    (node) =>
      node.type === "TSTypeReference" &&
      isIdentifier(node.typeName, "MediaSource"),
  );

// A component (`<Card>`, `<Chat.Card>`), not an intrinsic element.
const isComponentElement = (opening: unknown): boolean =>
  isAstNode(opening) &&
  isAstNode(opening.name) &&
  (opening.name.type === "JSXMemberExpression" ||
    /^[A-Z]/u.test(jsxName(opening.name) ?? ""));

// Whether a value at `node` is used as a `MediaSource`: handed to
// `useMediaSource`, passed as a component prop, or typed `MediaSource` where
// it is declared, asserted or returned. A binding is followed to its reads.
const flowsIntoMediaSource = (
  context: Context,
  node: AstNode,
  seen = new Set<unknown>(),
): boolean => {
  let current = node;
  for (;;) {
    const parent = current.parent;
    if (!isAstNode(parent) || seen.has(parent)) {
      return false;
    }
    seen.add(parent);
    switch (parent.type) {
      case "AwaitExpression":
      case "ChainExpression":
      case "LogicalExpression":
      case "ParenthesizedExpression":
      case "TSNonNullExpression":
        break;
      case "ConditionalExpression":
        if (parent.test === current) {
          return false;
        }
        break;
      case "TSAsExpression":
      case "TSSatisfiesExpression":
        if (namesMediaSource(parent.typeAnnotation)) {
          return true;
        }
        break;
      case "CallExpression":
        return (
          parent.callee !== current &&
          getCalleeName(parent.callee)?.split(".").at(-1) === "useMediaSource"
        );
      case "JSXExpressionContainer":
        return (
          isAstNode(parent.parent) &&
          parent.parent.type === "JSXAttribute" &&
          isComponentElement(parent.parent.parent)
        );
      case "ArrowFunctionExpression":
        return parent.body === current && namesMediaSource(parent.returnType);
      case "ReturnStatement": {
        let fn: unknown = parent.parent;
        while (isAstNode(fn) && !FUNCTION_TYPES.has(fn.type)) {
          fn = fn.parent;
        }
        return isAstNode(fn) && namesMediaSource(fn.returnType);
      }
      case "VariableDeclarator": {
        if (parent.init !== current || !isIdentifierReference(parent.id)) {
          return false;
        }
        if (namesMediaSource(parent.id.typeAnnotation)) {
          return true;
        }
        const variable = resolveVariable(context, parent.id);
        return (
          variable?.references.some(
            (reference) =>
              !reference.isWrite() &&
              isAstNode(reference.identifier) &&
              flowsIntoMediaSource(context, reference.identifier, seen),
          ) ?? false
        );
      }
      default:
        return false;
    }
    current = parent;
  }
};

// The property `key` of an object literal, or null when it has none spelled
// statically.
const objectProperty = (object: unknown, key: string): AstNode | null => {
  if (!isAstNode(object) || object.type !== "ObjectExpression") {
    return null;
  }
  const properties = Array.isArray(object.properties) ? object.properties : [];
  for (const property of properties) {
    if (
      isAstNode(property) &&
      property.type === "Property" &&
      property.computed !== true &&
      getPropertyName(property.key) === key
    ) {
      return property;
    }
  }
  return null;
};

// A `srcset` names a candidate list; every other source attribute one URL.
const sourceMode = (name: string): ValueMode =>
  name.toLowerCase() === "srcset" ? "srcset" : "url";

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
        // `createElement("img", { src })`: the same source as `<img src>`.
        const reportCreatedMediaSource = (call: AstNode) => {
          const [type, props] = Array.isArray(call.arguments)
            ? call.arguments
            : [];
          const element = isStringLiteral(type) ? type.value : null;
          const names =
            element === null ? undefined : MEDIA_SOURCE_ATTRIBUTES[element];
          for (const name of names ?? []) {
            const property = objectProperty(props, name);
            if (
              property !== null &&
              yieldsApiUrl(context, property.value, sourceMode(name))
            ) {
              context.report({ node: property, messageId: "apiMediaUrl" });
            }
          }
        };
        return {
          before() {
            ownsApiFiles = isFileIn(context, [API_FILE_OWNER]);
          },
          CallExpression(node: unknown) {
            if (!isAstNode(node)) {
              return;
            }
            const name = getCalleeName(node.callee);
            if (name?.split(".").at(-1) === "createElement") {
              reportCreatedMediaSource(node);
            }
            if (ownsApiFiles) {
              return;
            }
            if (!calleeIsOneOf(context, node.callee, API_PATH_BUILDERS)) {
              return;
            }
            const path = Array.isArray(node.arguments)
              ? pathShape(boundValue(context, node.arguments.at(0)))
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
              const name = jsxName(attribute.name) ?? "";
              if (
                value !== null &&
                yieldsApiUrl(context, value, sourceMode(name))
              ) {
                context.report({ node: attribute, messageId: "apiMediaUrl" });
              }
            }
          },
          // A `{ type: "url", url }` media source loads `url` as it is.
          ObjectExpression(node: unknown) {
            const type = objectProperty(node, "type");
            const url = objectProperty(node, "url");
            if (
              isAstNode(node) &&
              type !== null &&
              url !== null &&
              isStringLiteral(type.value) &&
              type.value.value === "url" &&
              yieldsApiUrl(context, url.value) &&
              flowsIntoMediaSource(context, node)
            ) {
              context.report({ node: url, messageId: "apiMediaUrl" });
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
              yieldsApiUrl(
                context,
                node.right,
                sourceMode(getPropertyName(node.left.property) ?? ""),
              )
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

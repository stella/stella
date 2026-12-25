import { Glob } from "bun";
import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

import {
  identifierKeyName,
  isKeyValueProperty,
  type Node,
  parseSource,
  templateElementText,
  type TSImportType,
  type TSTypeReference,
  walk,
} from "@stll/scripts/src/syntax-tree";

// `handleMcpToolCall` takes a registered tool's name with exactly the input
// it advertises, or an `UncheckedMcpToolName`; a plain string fails
// typecheck. Tests also reach a handler through `mcpToolHandler(<SET>, name)`
// from the owner below, typed the same way. What the types cannot see is held
// here: a raw handler read around both; each unchecked or resolved name
// with its count and reason, each called in place; a tool name type imported
// into a test, or McpCallToolName used other than as a constraint; and a
// cast, type argument or predicate that mints a tool name type outside the
// two places that make one (this last across api sources too).
// The `mcp-tool-handler-maps` and `unchecked-mcp-tool-*` ownership rows hold
// source files to the first two; confine-owner skips tests, so this census
// holds the api's test files to them.

const API_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const OWNER = "src/tests/helpers/mcp-tool-args.ts";
/** The two modules that may mint a tool name type: the guard and the helper. */
const NAME_TYPE_OWNERS = new Set([OWNER, "src/mcp/static-tool-definitions.ts"]);
const NAME_TYPES = new Set([
  "McpCallToolName",
  "RegisteredMcpToolName",
  "UncheckedMcpToolName",
]);
/** The name type a generic wrapper may constrain its `TName` to. */
const CALL_NAME_TYPE = "McpCallToolName";
/** The helpers a test must call in place, so each call is counted. */
const COUNTED_HELPERS = new Set([
  "resolveMcpToolName",
  "uncheckedMcpToolHandler",
  "uncheckedMcpToolName",
]);
const HANDLER_MAP_ROW = "../../scripts/ownership/mcp-tool-handler-maps.ts";
const TEST_FILE_PATTERNS = [
  "src/**/*.test.{ts,tsx}",
  "src/tests/**/*.{ts,tsx}",
  "evals/**/*.test.{ts,tsx}",
  "scripts/**/*.test.{ts,tsx}",
];
const SOURCE_FILE_PATTERNS = [
  "src/**/*.{ts,tsx}",
  "evals/**/*.{ts,tsx}",
  "scripts/**/*.{ts,tsx}",
];
const HANDLER_MAP_SUFFIX = "_TOOL_HANDLERS";

const RULES = {
  "handler-map":
    "reads a raw *_TOOL_HANDLERS map; call mcpToolHandler(<SET>, name) instead.",
  "handlers-access":
    "reads a tool set's handlers; call mcpToolHandler(<SET>, name) instead.",
  "static-handler-lookup":
    "looks a handler up by name; call mcpToolHandler(<SET>, name) instead.",
  "unchecked-tool-name":
    "widens a tool name with uncheckedMcpToolName; send the advertised input instead.",
  "unchecked-tool-handler":
    "calls uncheckedMcpToolHandler; send the advertised input instead.",
  "unchecked-without-reason":
    "calls an unchecked helper without a literal, non-empty reason.",
  "resolve-tool-name":
    "calls resolveMcpToolName, which reads a request's name; send a literal name or uncheckedMcpToolName(...) instead.",
  "helper-reference":
    "names resolveMcpToolName or an unchecked helper other than by calling it, so its calls go uncounted; call it in place.",
  "tool-name-type-import":
    "imports a tool name type, which can mint a name past the census; take the name from a literal or uncheckedMcpToolName instead.",
  "call-name-annotation":
    "types a value as McpCallToolName, which drops the literal name; use it only as a type parameter's constraint.",
  "tool-name-cast":
    "mints a tool name type by a cast, a type argument or a type predicate; take the name from resolveMcpToolName or uncheckedMcpToolName instead.",
} as const;
type Rule = keyof typeof RULES;

type Allowance = {
  readonly file: string;
  readonly rule: Rule;
  /** How many sites of `rule` the file holds; any other count fails. */
  readonly count: number;
  readonly reason: string;
};

// Every exemption, per file and rule, with the exact number of sites. A
// handler map read, a call without a reason, and a tool name cast have no
// entries: nothing needs them.
const ALLOWED: readonly Allowance[] = [
  {
    file: "evals/lib/playbook-authoring-score.test.ts",
    rule: "unchecked-tool-name",
    count: 1,
    reason:
      "Sends save_playbook an ask key on a graded position, which its schema refuses, to confirm the scorer rejects an unplanted validation refusal.",
  },
  {
    file: "src/handlers/chat/tools/execute/chat-legal-verification-reads.test.ts",
    rule: "static-handler-lookup",
    count: 1,
    reason:
      "Reads each fixture tool's handler from the static registry the chat verification path uses.",
  },
  {
    file: "src/handlers/chat/tools/registry-adapter/registry-projection-contract.test.ts",
    rule: "handlers-access",
    count: 2,
    reason:
      "Reads the outbound permit mark, which sits on the set's own handler and not on the accessor's wrapper.",
  },
  {
    file: "src/handlers/chat/tools/registry-adapter/registry-projection-contract.test.ts",
    rule: "unchecked-tool-handler",
    count: 2,
    reason:
      "Sends the contract corpus fixture's buildArgs output, which is Record<string, unknown> because one corpus serves every read tool.",
  },
  {
    file: "src/handlers/lists/verifications/get.db.test.ts",
    rule: "unchecked-tool-name",
    count: 1,
    reason:
      "A stubbed MCP endpoint forwards the tool name the request it receives carries.",
  },
  {
    file: "src/handlers/time-billing-feature-access.test.ts",
    rule: "unchecked-tool-name",
    count: 1,
    reason:
      "Sends {} to each time-billing tool the mode lists, which is refused before its input is read.",
  },
  {
    file: "src/mcp/anonymized-output-census.test.ts",
    rule: "unchecked-tool-name",
    count: 1,
    reason:
      "Makes the dispatcher refuse a call in each way it knows, among them a tool that does not exist and an argument no schema declares.",
  },
  {
    file: "src/mcp/capability-tools.test.ts",
    rule: "tool-name-type-import",
    count: 1,
    reason:
      "Imports McpCallToolName only to constrain a generic call wrapper's TName, which call-name-annotation holds it to.",
  },
  {
    file: "src/mcp/capability-tools.test.ts",
    rule: "unchecked-tool-name",
    count: 5,
    reason:
      "Dispatches to the executor a capability id picks at run time, unknown ids included; sends limit as a string and a numeric capability id; names the retired invoke_capability; sends confirm to the read executor.",
  },
  {
    file: "src/mcp/case-law-results-app-search.test.ts",
    rule: "unchecked-tool-name",
    count: 1,
    reason:
      "Replays MODEL_CALLS rows, which carry unknown_model_key and countries the schema does not declare but the tool tolerates.",
  },
  {
    file: "src/mcp/document-file-upload.test.ts",
    rule: "unchecked-tool-handler",
    count: 1,
    reason: "Omits file, which the upload_document_version schema requires.",
  },
  {
    file: "src/mcp/external-source-output-contract.test.ts",
    rule: "static-handler-lookup",
    count: 1,
    reason:
      "Loops over every external-source definition to check its output contract.",
  },
  {
    file: "src/mcp/feature-access.test.ts",
    rule: "unchecked-tool-name",
    count: 1,
    reason:
      "Sends list_matters a status outside its enum, to show the tool is reached.",
  },
  {
    file: "src/mcp/feedback-tools.test.ts",
    rule: "unchecked-tool-handler",
    count: 3,
    reason:
      'Sends area "invoicing" outside the area enum, and replays reports prepare_feedback\'s payload types only as objects.',
  },
  {
    file: "src/mcp/gateway/list-tools.test.ts",
    rule: "unchecked-tool-name",
    count: 2,
    reason:
      "Calls a skill tool, which only the gateway registers, and calls every tool by name on each surface that does not serve it.",
  },
  {
    file: "src/mcp/gateway/skill-tool-contract.integration.test.ts",
    rule: "unchecked-tool-name",
    count: 5,
    reason:
      "Calls skill tools, which only the gateway registers at run time, including a collision-suffixed one and a built-in skill's tool it does not expose.",
  },
  {
    file: "src/mcp/gateway/skills.integration.test.ts",
    rule: "unchecked-tool-name",
    count: 2,
    reason:
      "Names skill tools, which the gateway registers per skill at run time, built-in skills included.",
  },
  {
    file: "src/mcp/gateway/tool-projection-cache.test.ts",
    rule: "unchecked-tool-name",
    count: 1,
    reason:
      "Sends lookup_business_registry the key unexpected, which its schema refuses, to show no register is contacted.",
  },
  {
    file: "src/mcp/knowledge-tools.test.ts",
    rule: "unchecked-tool-name",
    count: 3,
    reason:
      'Sends save_clause a camelCase listKind body key and the removed listLevel and list_level depth keys, and save_playbook a null guidance and the unnormalized answer_type "INT ".',
  },
  {
    file: "src/mcp/legal-resolve-tools.test.ts",
    rule: "unchecked-tool-handler",
    count: 5,
    reason:
      "Sends normalizeObjectInputAtBoundary's output, Record<string, unknown> for any tool's schema, and source and identifier shapes the schemas refuse.",
  },
  {
    file: "src/mcp/list-selection.db.test.ts",
    rule: "tool-name-type-import",
    count: 1,
    reason:
      "Imports McpCallToolName only to constrain a generic call wrapper's TName, which call-name-annotation holds it to.",
  },
  {
    file: "src/mcp/list-selection.db.test.ts",
    rule: "unchecked-tool-name",
    count: 1,
    reason:
      "Sends the earlier single-id input to each list tool, which the alias layer reads as ids.",
  },
  {
    file: "src/mcp/null-tolerance.test.ts",
    rule: "tool-name-type-import",
    count: 1,
    reason:
      "Imports McpCallToolName only to constrain a generic call wrapper's TName, which call-name-annotation holds it to.",
  },
  {
    file: "src/mcp/null-tolerance.test.ts",
    rule: "unchecked-tool-name",
    count: 1,
    reason:
      "Sends null on plain optional fields, which the schema reads as omission.",
  },
  {
    file: "src/mcp/onboarding.test.ts",
    rule: "unchecked-tool-name",
    count: 4,
    reason:
      "Sends set_practice_jurisdictions the unknown country code ZZZ, camelCase countryCode and isPrimary keys, no jurisdictions, and jurisdictions as a string.",
  },
  {
    file: "src/mcp/generated-refusals.test.ts",
    rule: "unchecked-tool-name",
    count: 1,
    reason:
      "Sends every served tool the missing, mistyped, empty and unknown arguments its schema refuses.",
  },
  {
    file: "src/mcp/registry-quality.test.ts",
    rule: "handlers-access",
    count: 1,
    reason:
      "Lists each tool set's handler keys to compare them with its definitions.",
  },
  {
    file: "src/mcp/registry-quality.test.ts",
    rule: "unchecked-tool-name",
    count: 1,
    reason:
      "Sends {} to each tool, which is refused for its permission before its input is read.",
  },
  {
    file: "src/mcp/registry.test.ts",
    rule: "static-handler-lookup",
    count: 2,
    reason:
      "Compares the law and default handlers registered under one tool name.",
  },
  {
    file: "src/mcp/research-admin-tools.test.ts",
    rule: "unchecked-tool-handler",
    count: 4,
    reason:
      "Sends the member tools no user_id, prompt_caching_enabled and action; add_matter_member reassign_to and confirm; update_organization_settings ai_instructions, matter_id and an out-of-enum document_processing_mode.",
  },
  {
    file: "src/mcp/search-index-unavailable.test.ts",
    rule: "tool-name-type-import",
    count: 1,
    reason:
      "Imports McpCallToolName only to constrain a generic call wrapper's TName, which call-name-annotation holds it to.",
  },
  {
    file: "src/mcp/search-index-unavailable.test.ts",
    rule: "unchecked-tool-name",
    count: 1,
    reason:
      "Sends {} to each corpus tool, so dispatch admits it under its class budget whatever its input.",
  },
  {
    file: "src/mcp/template-tools.test.ts",
    rule: "unchecked-tool-name",
    count: 11,
    reason:
      "Sends the retired template_id (three reads) and visibleWhen aliases, strict clients' nulls, and entries carrying parts, format, options_from and date_format objects the template schemas refuse or drop.",
  },
  {
    file: "src/mcp/tool-call-outcome.test.ts",
    rule: "unchecked-tool-name",
    count: 7,
    reason:
      "Sends list_matters a query key it refuses, and names skill and external MCP tools only the gateway dispatches.",
  },
  {
    file: "src/mcp/tools.test.ts",
    rule: "tool-name-type-import",
    count: 1,
    reason:
      "Imports McpCallToolName only to constrain a generic call wrapper's TName, which call-name-annotation holds it to.",
  },
  {
    file: "src/mcp/tools.test.ts",
    rule: "unchecked-tool-name",
    count: 24,
    reason:
      "Sends deprecated aliases (document_id, entity_id, q, resume_after, range bounds, the matter_id single read), the retired continuation_token, values outside an enum or type (including a section spelled with a space), one batch entry's fields beside items[], keys a schema refuses (matter_id and document_id with a disagreeing entity_id to a switched-off save_time_entry), a name no set registers, and a name law mode does not serve.",
  },
  {
    file: "src/mcp/web-handoff-links.test.ts",
    rule: "static-handler-lookup",
    count: 1,
    reason: "Checks the app handler is registered in the static registry.",
  },
  {
    file: "src/mcp/web-handoff-links.test.ts",
    rule: "unchecked-tool-handler",
    count: 1,
    reason:
      "Sends no url, a numeric url and an extra key, which the schema refuses.",
  },
  {
    file: "src/mcp/write-tool-authority.test.ts",
    rule: "resolve-tool-name",
    count: 3,
    reason:
      "Checks that the guard returns every name unchanged, and that an unknown name it resolves gets the raw name's answer.",
  },
  {
    file: "src/mcp/write-tool-authority.test.ts",
    rule: "tool-name-type-import",
    count: 1,
    reason:
      "Imports McpCallToolName only to constrain a generic call wrapper's TName, which call-name-annotation holds it to.",
  },
  {
    file: "src/mcp/write-tool-authority.test.ts",
    rule: "unchecked-tool-name",
    count: 2,
    reason:
      "Dispatches an unknown name raw, as dispatch took it before resolveMcpToolName, to compare the two answers, and sends one over HTTP, where the server reads it from the request.",
  },
  {
    file: "src/mcp/write-tool-role-matrix.test.ts",
    rule: "unchecked-tool-name",
    count: 3,
    reason:
      "Probes each write tool by name with arguments its case picks, and sends the gate-probe key no schema declares, to read where dispatch stops.",
  },
  {
    file: "src/tests/helpers/mcp-http-tool-call.ts",
    rule: "tool-name-type-import",
    count: 1,
    reason:
      "Imports McpCallToolName only to constrain a generic call wrapper's TName, which call-name-annotation holds it to.",
  },
  {
    file: "src/tests/helpers/mcp-tool-args.test.ts",
    rule: "unchecked-tool-handler",
    count: 2,
    reason: "Tests the unchecked accessor itself.",
  },
  {
    file: "src/tests/security/mcp-adversarial-isolation.db.test.ts",
    rule: "tool-name-type-import",
    count: 1,
    reason:
      "Imports McpCallToolName only to constrain a generic call wrapper's TName, which call-name-annotation holds it to.",
  },
  {
    file: "src/tests/security/multipart-json-fields.test.ts",
    rule: "handlers-access",
    count: 1,
    reason:
      "Destructures the HTTP route handlers loadMultipartHandlers finds, which are no tool set.",
  },
  {
    file: "src/tests/security/rls-agent-skill-binding.test.ts",
    rule: "unchecked-tool-name",
    count: 1,
    reason:
      "Calls a skill tool, which the gateway registers per skill at run time.",
  },
];

type SourceFile = { readonly path: string; readonly source: string };

const parse = ({ path, source }: SourceFile) => parseSource(path, source);

const exportName = (name: Node) =>
  name.type === "Literal" ? String(name.value) : textName(name);

const textName = (node: Node): string =>
  node.type === "Identifier" || node.type === "JSXIdentifier" ? node.name : "";

/** Every `*_TOOL_HANDLERS` name a module exports, declared or re-exported. */
const exportedHandlerMapNames = (file: SourceFile): readonly string[] =>
  parse(file).program.body.flatMap((statement) => {
    if (statement.type !== "ExportNamedDeclaration") {
      return [];
    }
    const { declaration } = statement;
    if (declaration?.type === "VariableDeclaration") {
      return declaration.declarations.flatMap(({ id }) =>
        id.type === "Identifier" && id.name.endsWith(HANDLER_MAP_SUFFIX)
          ? [id.name]
          : [],
      );
    }
    return statement.specifiers
      .map(({ exported }) => exportName(exported))
      .filter((name) => name.endsWith(HANDLER_MAP_SUFFIX));
  });

/** The value of a string literal or a template without substitutions. */
const stringLike = (node: Node | null | undefined): string | undefined => {
  if (node?.type === "Literal") {
    return typeof node.value === "string" ? node.value : undefined;
  }
  return node?.type === "TemplateLiteral" && node.expressions.length === 0
    ? node.quasis.map(templateElementText).join("")
    : undefined;
};

/** The string array under `key` in an ownership row's source. */
const rowStrings = (file: SourceFile, key: string): readonly string[] => {
  const found: string[] = [];
  walk(parse(file).program, (node, ancestors) => {
    if (
      isKeyValueProperty(node, ancestors.at(-1)) &&
      identifierKeyName(node) === key &&
      node.value.type === "ArrayExpression"
    ) {
      for (const element of node.value.elements) {
        const text = stringLike(element);
        if (text !== undefined) {
          found.push(text);
        }
      }
    }
  });
  return found;
};

const calleeName = (callee: Node) => {
  if (callee.type === "Identifier") {
    return callee.name;
  }
  if (callee.type !== "MemberExpression" || callee.computed) {
    return undefined;
  }
  return callee.property.type === "PrivateIdentifier"
    ? `#${callee.property.name}`
    : callee.property.name;
};

const isLiteralReason = (node: Node | undefined) => {
  const text = stringLike(node);
  return text !== undefined && text.trim() !== "";
};

type Use = { readonly rule: Rule; readonly line: number };

/** The last name of a type name or an import type qualifier: `X` in `m.X`. */
const lastName = (name: Node): string =>
  name.type === "TSQualifiedName" ? lastName(name.right) : textName(name);

/** The name a type reference resolves by: `X`, or `X` in `module.X`. */
const typeReferenceName = ({ typeName }: TSTypeReference) => lastName(typeName);

const importTypeName = ({ qualifier }: TSImportType) =>
  qualifier === null ? undefined : lastName(qualifier);

/** `typeof import(…)` is one type in TypeScript, starting at `typeof`. */
const importTypeSite = (node: TSImportType, parent: Node | undefined): Node =>
  parent?.type === "TSTypeQuery" && parent.exprName === node ? parent : node;

/**
 * Whether naming a counted helper here is a call to it or a plain import of
 * it. An alias, a re-export, a type query, or the bare function passed or
 * bound as a value would let its calls go uncounted.
 */
const isCallOrImport = (node: Node, ancestors: readonly Node[]) => {
  const parent = ancestors.at(-1);
  if (parent?.type === "ImportSpecifier") {
    // `import { helper }`, not `import { helper as alias }`.
    return parent.imported.start === parent.local.start;
  }
  // `helpers.uncheckedMcpToolName(...)` is a call through a namespace.
  const viaNamespace =
    parent?.type === "MemberExpression" &&
    !parent.computed &&
    parent.property === node;
  const callee = viaNamespace ? parent : node;
  const call = ancestors.at(viaNamespace ? -2 : -1);
  return call?.type === "CallExpression" && call.callee === callee;
};

/**
 * Whether an object pattern binds names (`const { a } = o`, a parameter), as
 * TypeScript's binding patterns do, rather than assigning to them
 * (`({ a } = o)`), which TypeScript reads as an object literal.
 */
const isBindingPattern = (ancestors: readonly Node[]): boolean => {
  let child: Node | undefined;
  for (let index = ancestors.length - 1; index >= 0; index -= 1) {
    const ancestor = ancestors[index];
    if (ancestor === undefined) {
      break;
    }
    if (
      (ancestor.type === "AssignmentExpression" && ancestor.left === child) ||
      ((ancestor.type === "ForOfStatement" ||
        ancestor.type === "ForInStatement") &&
        ancestor.left === child)
    ) {
      return false;
    }
    if (
      ancestor.type !== "ObjectPattern" &&
      ancestor.type !== "ArrayPattern" &&
      ancestor.type !== "Property" &&
      ancestor.type !== "AssignmentPattern" &&
      ancestor.type !== "RestElement"
    ) {
      return true;
    }
    child = ancestor;
  }
  return true;
};

const usesIn = (file: SourceFile, mapNames: ReadonlySet<string>) => {
  const uses: Use[] = [];
  if (
    ![HANDLER_MAP_SUFFIX, "handlers", "McpTool", "ToolName"].some((needle) =>
      file.source.includes(needle),
    )
  ) {
    return uses;
  }
  const { program, locate, sourceText } = parse(file);
  const record = (rule: Rule, node: Node) =>
    uses.push({ rule, line: locate(node.start).line });
  // A shorthand property or an `import { name }` holds one name in two nodes.
  let previousIdentifier = -1;
  walk(program, (node, ancestors) => {
    const parent = ancestors.at(-1);
    if (node.type === "Identifier" || node.type === "JSXIdentifier") {
      if (
        node.start === previousIdentifier ||
        (parent?.type === "MetaProperty" && parent.meta === node)
      ) {
        return undefined;
      }
      previousIdentifier = node.start;
      if (mapNames.has(node.name)) {
        record("handler-map", node);
      } else if (
        COUNTED_HELPERS.has(node.name) &&
        !isCallOrImport(node, ancestors)
      ) {
        record("helper-reference", node);
      }
    } else if (
      node.type === "ImportSpecifier" &&
      NAME_TYPES.has(exportName(node.imported))
    ) {
      record("tool-name-type-import", node);
    } else if (node.type === "TSImportType") {
      const name = importTypeName(node);
      if (name !== undefined && NAME_TYPES.has(name)) {
        record("tool-name-type-import", importTypeSite(node, parent));
      }
    } else if (node.type === "TSTypeReference") {
      if (
        typeReferenceName(node) === CALL_NAME_TYPE &&
        !(parent?.type === "TSTypeParameter" && parent.constraint === node)
      ) {
        record("call-name-annotation", node);
      }
    } else if (
      node.type === "Property" &&
      parent?.type === "ObjectPattern" &&
      !node.computed &&
      sourceText.slice(node.key.start, node.key.end) === "handlers" &&
      isBindingPattern(ancestors)
    ) {
      // `const { handlers } = set`: whatever the initializer, a tool set's
      // raw handler map is bound by this name.
      record("handlers-access", node);
    } else if (
      node.type === "RestElement" &&
      parent?.type === "ObjectPattern" &&
      node.argument.type === "Identifier" &&
      node.argument.name === "handlers" &&
      isBindingPattern(ancestors)
    ) {
      record("handlers-access", node);
    } else if (node.type === "MemberExpression" && node.computed) {
      const key = stringLike(node.property);
      if (key !== undefined && mapNames.has(key)) {
        record("handler-map", node);
      } else if (key === "handlers") {
        record("handlers-access", node);
      }
    } else if (
      ((node.type === "MemberExpression" ||
        node.type === "JSXMemberExpression") &&
        textName(node.property) === "handlers") ||
      (node.type === "TSQualifiedName" && textName(node.right) === "handlers")
    ) {
      record("handlers-access", node);
    } else if (node.type === "CallExpression") {
      const callee = calleeName(node.callee);
      if (callee === "getStaticMcpToolHandler") {
        record("static-handler-lookup", node);
      } else if (callee === "uncheckedMcpToolName") {
        record("unchecked-tool-name", node);
        if (!isLiteralReason(node.arguments[1])) {
          record("unchecked-without-reason", node);
        }
      } else if (callee === "uncheckedMcpToolHandler") {
        record("unchecked-tool-handler", node);
        if (!isLiteralReason(node.arguments[2])) {
          record("unchecked-without-reason", node);
        }
      } else if (callee === "resolveMcpToolName") {
        record("resolve-tool-name", node);
      }
    }
    return undefined;
  });
  return uses;
};

/** Whether `type` names a tool name type anywhere, as in `X | undefined`. */
const namesToolNameType = (type: Node): boolean => {
  let found = false;
  walk(type, (node) => {
    found ||=
      (node.type === "TSTypeReference" &&
        NAME_TYPES.has(typeReferenceName(node))) ||
      (node.type === "TSImportType" &&
        NAME_TYPES.has(importTypeName(node) ?? ""));
    return found ? "skip-children" : undefined;
  });
  return found;
};

/**
 * Each place `file` mints a tool name type: an `as` or `<...>` cast to one,
 * or a type predicate or assertion that narrows to one.
 */
const nameTypeCastsIn = (file: SourceFile): readonly Use[] => {
  if (![...NAME_TYPES].some((name) => file.source.includes(name))) {
    return [];
  }
  const { program, locate } = parse(file);
  const casts: Use[] = [];
  walk(program, (node) => {
    if (
      ((node.type === "TSAsExpression" || node.type === "TSTypeAssertion") &&
        namesToolNameType(node.typeAnnotation)) ||
      (node.type === "TSTypePredicate" &&
        node.typeAnnotation !== null &&
        namesToolNameType(node.typeAnnotation)) ||
      // `asTestRaw<UncheckedMcpToolName>(name)`: a type argument mints too.
      ((node.type === "CallExpression" || node.type === "NewExpression") &&
        node.typeArguments?.params.some(namesToolNameType) === true)
    ) {
      casts.push({ rule: "tool-name-cast", line: locate(node.start).line });
    }
  });
  return casts;
};

const sameSet = (left: readonly string[], right: readonly string[]) =>
  JSON.stringify([...new Set(left)].toSorted()) ===
  JSON.stringify([...new Set(right)].toSorted());

const censusProblems = ({
  allowed,
  mapNames,
  testFiles,
}: {
  allowed: readonly Allowance[];
  mapNames: readonly string[];
  testFiles: readonly SourceFile[];
}): readonly string[] => {
  const problems: string[] = [];
  if (testFiles.length === 0) {
    problems.push("The census found no test files to scan.");
  }
  if (mapNames.length === 0) {
    problems.push(`The census found no exported *${HANDLER_MAP_SUFFIX} map.`);
  }
  const names = new Set(mapNames);
  const scanned = new Set(testFiles.map(({ path }) => path));
  const counted = new Map<string, number>();
  for (const file of testFiles) {
    if (file.path === OWNER) {
      continue;
    }
    for (const use of usesIn(file, names)) {
      const key = `${file.path}\u0000${use.rule}`;
      counted.set(key, (counted.get(key) ?? 0) + 1);
      if (
        !allowed.some(
          ({ rule, file: path }) => rule === use.rule && path === file.path,
        )
      ) {
        problems.push(`${file.path}:${use.line} ${RULES[use.rule]}`);
      }
    }
  }
  for (const { count, file, reason, rule } of allowed) {
    const found = counted.get(`${file}\u0000${rule}`) ?? 0;
    if (reason.trim() === "") {
      problems.push(`${file} is allowed ${rule} without a reason.`);
    }
    if (!scanned.has(file)) {
      problems.push(
        `${file} is allowed ${rule} but is not a scanned test file.`,
      );
    } else if (found !== count) {
      problems.push(
        `${file} is allowed ${count} ${rule} site(s) but holds ${found}; update the count and reason, or the call.`,
      );
    }
  }
  return problems;
};

/**
 * Casts to a tool name type outside its two owners. Each owner must hold one,
 * so a scan that stops seeing casts, or an owner that moved, fails here.
 */
const nameTypeCastProblems = (
  sourceFiles: readonly SourceFile[],
): readonly string[] => {
  const problems: string[] = [];
  const scanned = new Set(sourceFiles.map(({ path }) => path));
  for (const owner of NAME_TYPE_OWNERS) {
    if (!scanned.has(owner)) {
      problems.push(`${owner} mints tool name types but was not scanned.`);
    }
  }
  for (const file of sourceFiles) {
    const casts = nameTypeCastsIn(file);
    if (NAME_TYPE_OWNERS.has(file.path)) {
      if (casts.length === 0) {
        problems.push(
          `${file.path} mints tool name types but holds no mint; the census no longer sees them.`,
        );
      }
      continue;
    }
    for (const cast of casts) {
      problems.push(`${file.path}:${cast.line} ${RULES[cast.rule]}`);
    }
  }
  return problems;
};

const readFiles = async (
  patterns: readonly string[],
  keep: (path: string) => boolean,
): Promise<readonly SourceFile[]> => {
  const paths = new Set<string>();
  for (const pattern of patterns) {
    for await (const path of new Glob(pattern).scan({ cwd: API_ROOT })) {
      if (keep(path)) {
        paths.add(path);
      }
    }
  }
  return await Promise.all(
    [...paths].toSorted().map(async (path) => ({
      path,
      source: await Bun.file(`${API_ROOT}${path}`).text(),
    })),
  );
};

const isTestPath = (path: string) =>
  /\.(?:type-)?test\.tsx?$/u.test(path) || path.startsWith("src/tests/");

describe("direct tool handler census", () => {
  const MAP_NAMES = ["MATTER_TOOL_HANDLERS"];
  const census = (source: string, allowed: readonly Allowance[] = []) =>
    censusProblems({
      allowed,
      mapNames: MAP_NAMES,
      testFiles: [{ path: "src/mcp/sample.test.ts", source }],
    });
  const at = (line: number, rule: Rule) =>
    `src/mcp/sample.test.ts:${line} ${RULES[rule]}`;

  test("a raw handler map read is reported however it is reached", () => {
    expect(
      census(
        [
          'import { MATTER_TOOL_HANDLERS as tools } from "@/api/mcp/matter-tools";',
          'import * as matter from "@/api/mcp/matter-tools";',
          "matter.MATTER_TOOL_HANDLERS.list_tasks;",
          'const { MATTER_TOOL_HANDLERS } = await import("@/api/mcp/matter-tools");',
          'matter["MATTER_TOOL_HANDLERS"];',
          'export { MATTER_TOOL_HANDLERS } from "@/api/mcp/matter-tools";',
        ].join("\n"),
      ),
    ).toEqual([
      at(1, "handler-map"),
      at(3, "handler-map"),
      at(4, "handler-map"),
      at(5, "handler-map"),
      at(6, "handler-map"),
    ]);
  });

  test("a re-exported map counts as a map", () => {
    expect(
      exportedHandlerMapNames({
        path: "src/mcp/index.ts",
        source: [
          'export { MATTER_TOOL_HANDLERS } from "./matter-tools";',
          'export { handlers as BILLING_TOOL_HANDLERS } from "./billing";',
          "export const STELLA_TOOL_HANDLERS = {};",
          "const LOCAL_TOOL_HANDLERS = {};",
        ].join("\n"),
      }),
    ).toEqual([
      "MATTER_TOOL_HANDLERS",
      "BILLING_TOOL_HANDLERS",
      "STELLA_TOOL_HANDLERS",
    ]);
  });

  test("a tool set's handlers, read or destructured, and a static handler lookup are reported", () => {
    expect(
      census(
        [
          "MATTER_TOOL_SET.handlers.list_tasks({ args: {}, context });",
          'type Context = Parameters<typeof MATTER_TOOL_SET.handlers.list_tasks>[0]["context"];',
          'set["handlers"];',
          'getStaticMcpToolHandler("list_tasks");',
          "const { handlers } = MATTER_TOOL_SET;",
          "const { handlers: matterHandlers } = MATTER_TOOL_SET;",
          "const { definitions } = MATTER_TOOL_SET;",
          "const { handlers: routes } = await loadMultipartHandlers();",
          "const { handlers } = mcpToolSet(MATTER_TOOLS);",
          "const read = ({ handlers }: McpToolSet) => handlers;",
        ].join("\n"),
      ),
    ).toEqual([
      at(1, "handlers-access"),
      at(2, "handlers-access"),
      at(3, "handlers-access"),
      at(4, "static-handler-lookup"),
      at(5, "handlers-access"),
      at(6, "handlers-access"),
      at(8, "handlers-access"),
      at(9, "handlers-access"),
      at(10, "handlers-access"),
    ]);
  });

  test("a cast, type argument or predicate that mints a tool name type is reported outside its two owners", () => {
    const source = [
      'const name = "list_tasks" as RegisteredMcpToolName;',
      "const unchecked = <UncheckedMcpToolName>raw;",
      'const plain = "list_tasks" as string;',
      "const isName = (name: string): name is RegisteredMcpToolName => true;",
      "function mark(name: string): asserts name is UncheckedMcpToolName {}",
      "const maybe = raw as UncheckedMcpToolName | undefined;",
      "const raw = asTestRaw<UncheckedMcpToolName>(name);",
      "const boxed = new Box<McpCallToolName>(name);",
      'const typed = name as import("@/api/mcp/tools").McpCallToolName;',
      "const kept = asTestRaw<string>(name);",
    ].join("\n");
    expect(
      nameTypeCastProblems([
        { path: "src/mcp/sample.test.ts", source },
        { path: "src/mcp/static-tool-definitions.ts", source },
        { path: OWNER, source: "export {};" },
      ]),
    ).toEqual([
      `src/mcp/sample.test.ts:1 ${RULES["tool-name-cast"]}`,
      `src/mcp/sample.test.ts:2 ${RULES["tool-name-cast"]}`,
      `src/mcp/sample.test.ts:4 ${RULES["tool-name-cast"]}`,
      `src/mcp/sample.test.ts:5 ${RULES["tool-name-cast"]}`,
      `src/mcp/sample.test.ts:6 ${RULES["tool-name-cast"]}`,
      `src/mcp/sample.test.ts:7 ${RULES["tool-name-cast"]}`,
      `src/mcp/sample.test.ts:8 ${RULES["tool-name-cast"]}`,
      `src/mcp/sample.test.ts:9 ${RULES["tool-name-cast"]}`,
      `${OWNER} mints tool name types but holds no mint; the census no longer sees them.`,
    ]);
    expect(nameTypeCastProblems([])).toEqual([
      ...[...NAME_TYPE_OWNERS].map(
        (owner) => `${owner} mints tool name types but was not scanned.`,
      ),
    ]);
  });

  test("a tool name type import, a McpCallToolName annotation and a helper named but not called are reported", () => {
    expect(
      census(
        [
          'import type { UncheckedMcpToolName } from "@/api/mcp/static-tool-definitions";',
          'import { type McpCallToolName, type McpToolCall } from "@/api/mcp/tools";',
          'import { uncheckedMcpToolName as widen } from "@/api/tests/helpers/mcp-tool-args";',
          'import { uncheckedMcpToolHandler } from "@/api/tests/helpers/mcp-tool-args";',
          "const call = <const TName extends McpCallToolName>(toolName: TName) => toolName;",
          "const loose = (toolName: McpCallToolName) => toolName;",
          "let named: McpCallToolName | undefined;",
          "const name = (raw: string) => resolve(raw);",
          "const resolve = resolveMcpToolName;",
          "names.map(uncheckedMcpToolName);",
          "type Name = ReturnType<typeof uncheckedMcpToolName>;",
          'export { resolveMcpToolName } from "@/api/mcp/static-tool-definitions";',
          'type Unchecked = import("@/api/mcp/static-tool-definitions").UncheckedMcpToolName;',
        ].join("\n"),
      ),
    ).toEqual([
      at(1, "tool-name-type-import"),
      at(2, "tool-name-type-import"),
      at(3, "helper-reference"),
      at(6, "call-name-annotation"),
      at(7, "call-name-annotation"),
      at(9, "helper-reference"),
      at(10, "helper-reference"),
      at(11, "helper-reference"),
      at(12, "helper-reference"),
      at(13, "tool-name-type-import"),
    ]);
  });

  test("a resolved name is counted like an unchecked one", () => {
    const calls = [
      'resolveMcpToolName("list_tasks");',
      "helpers.resolveMcpToolName(name);",
    ].join("\n");
    expect(census(calls)).toEqual([
      at(1, "resolve-tool-name"),
      at(2, "resolve-tool-name"),
    ]);
    expect(
      census(calls, [
        {
          file: "src/mcp/sample.test.ts",
          rule: "resolve-tool-name",
          count: 2,
          reason: "Compares the guard with the raw name.",
        },
      ]),
    ).toEqual([]);
  });

  test("an unchecked call is held to its count and needs a literal reason", () => {
    const calls = [
      'uncheckedMcpToolHandler(SET, "list_tasks", "sends a key the schema refuses");',
      'uncheckedMcpToolName("list_tasks", reason);',
      'uncheckedMcpToolName("list_tasks", "");',
    ].join("\n");
    expect(census(calls)).toEqual([
      at(1, "unchecked-tool-handler"),
      at(2, "unchecked-tool-name"),
      at(2, "unchecked-without-reason"),
      at(3, "unchecked-tool-name"),
      at(3, "unchecked-without-reason"),
    ]);
    expect(
      census(calls, [
        {
          file: "src/mcp/sample.test.ts",
          rule: "unchecked-tool-handler",
          count: 1,
          reason: "Sends a key the schema refuses.",
        },
        {
          file: "src/mcp/sample.test.ts",
          rule: "unchecked-tool-name",
          count: 3,
          reason: "Sends keys the schema refuses.",
        },
      ]),
    ).toEqual([
      at(2, "unchecked-without-reason"),
      at(3, "unchecked-without-reason"),
      "src/mcp/sample.test.ts is allowed 3 unchecked-tool-name site(s) but holds 2; update the count and reason, or the call.",
    ]);
  });

  test("an allowance without a reason, for a missing file, or with no sites fails", () => {
    expect(
      census("export {};", [
        {
          file: "src/mcp/sample.test.ts",
          rule: "static-handler-lookup",
          count: 1,
          reason: " ",
        },
        {
          file: "src/mcp/gone.test.ts",
          rule: "handlers-access",
          count: 1,
          reason: "Lists the keys.",
        },
      ]),
    ).toEqual([
      "src/mcp/sample.test.ts is allowed static-handler-lookup without a reason.",
      "src/mcp/sample.test.ts is allowed 1 static-handler-lookup site(s) but holds 0; update the count and reason, or the call.",
      "src/mcp/gone.test.ts is allowed handlers-access but is not a scanned test file.",
    ]);
  });

  test("a scan with no test files or no handler maps fails", () => {
    expect(
      censusProblems({ allowed: [], mapNames: [], testFiles: [] }),
    ).toEqual([
      "The census found no test files to scan.",
      `The census found no exported *${HANDLER_MAP_SUFFIX} map.`,
    ]);
  });

  test("api tests reach tools only through the typed calls", async () => {
    const allSources = await readFiles(
      SOURCE_FILE_PATTERNS,
      (path) => !path.endsWith(".d.ts"),
    );
    expect(nameTypeCastProblems(allSources)).toEqual([]);
    const sources = allSources.filter(
      ({ path }) =>
        path.startsWith("src/") && path.endsWith(".ts") && !isTestPath(path),
    );
    const declaring = sources
      .filter(({ source }) => source.includes(HANDLER_MAP_SUFFIX))
      .map((file) => ({ file, names: exportedHandlerMapNames(file) }))
      .filter(({ names }) => names.length > 0);
    const mapNames = declaring.flatMap(({ names }) => names);
    const row = {
      path: HANDLER_MAP_ROW,
      source: await Bun.file(`${API_ROOT}${HANDLER_MAP_ROW}`).text(),
    };
    // The ownership row names the same maps and modules the source exports.
    expect(sameSet(rowStrings(row, "names"), mapNames)).toBe(true);
    expect(
      sameSet(
        rowStrings(row, "specifiers"),
        declaring.map(
          ({ file }) =>
            `@/api/${file.path.slice("src/".length, -".ts".length)}`,
        ),
      ),
    ).toBe(true);
    const testFiles = await readFiles(TEST_FILE_PATTERNS, () => true);
    expect(censusProblems({ allowed: ALLOWED, mapNames, testFiles })).toEqual(
      [],
    );
  });
});

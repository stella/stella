import { Glob } from "bun";
import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import ts from "typescript6";

// Tests reach a tool through `handleMcpToolCall` with a literal name, or
// through `mcpToolHandler(<SET>, name)` from the owner below; both type the
// call by the input that tool advertises. The `mcp-tool-handler-maps` and
// `unchecked-mcp-tool-*` ownership rows hold source files (`.type-test.ts`
// included) to that; confine-owner skips tests, so this census holds the api's
// test files to it, one rule per way around the typed call.

const API_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const OWNER = "src/tests/helpers/mcp-tool-args.ts";
const HANDLER_MAP_ROW = "../../scripts/ownership/mcp-tool-handler-maps.ts";
const TEST_FILE_PATTERNS = [
  "src/**/*.test.{ts,tsx}",
  "src/tests/**/*.{ts,tsx}",
  "evals/**/*.test.{ts,tsx}",
  "scripts/**/*.test.{ts,tsx}",
];
const HANDLER_MAP_SUFFIX = "_TOOL_HANDLERS";
// The dispatcher and the wrappers named after it (`dispatchMcpToolCall`,
// `callMcpToolOverHttp`, ...): a call to one types its arguments by its
// literal `toolName`.
const DISPATCHER_CALLEE = /^(?:handle|dispatch|call)\w*McpTool/u;
const DISPATCHER_NAMES = new Set(["handleMcpToolCall", "dispatchMcpToolCall"]);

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
  "dispatcher-parameters":
    "types a call as Parameters<typeof the dispatcher>, which widens its name to string; use McpToolCall<TName>.",
  "dispatcher-rebinding":
    "passes the dispatcher or an unchecked helper on as a value, which drops its literal name; wrap it generically instead.",
  "non-literal-tool-name":
    "sends a toolName that is neither a literal nor uncheckedMcpToolName(...), so its input is the open record.",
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
// handler map read, a call without a reason, and a re-bound dispatcher have
// no entries: nothing needs them.
const ALLOWED: readonly Allowance[] = [
  {
    file: "evals/lib/playbook-store.test.ts",
    rule: "non-literal-tool-name",
    count: 1,
    reason:
      "toolName is the literal union save_playbook | list_playbooks, so the call is typed.",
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
    rule: "unchecked-tool-handler",
    count: 2,
    reason:
      "Sends the contract corpus fixture's buildArgs output, which is Record<string, unknown> because one corpus serves every read tool.",
  },
  {
    file: "src/handlers/lists/verifications/get.db.test.ts",
    rule: "non-literal-tool-name",
    count: 1,
    reason:
      "A stubbed MCP endpoint forwards the name from the request it receives.",
  },
  {
    file: "src/handlers/time-billing-feature-access.test.ts",
    rule: "non-literal-tool-name",
    count: 1,
    reason: "Loops over every time-billing tool name the mode offers.",
  },
  {
    file: "src/mcp/caller-feature-projection.test.ts",
    rule: "non-literal-tool-name",
    count: 1,
    reason: "Loops over describe_capability and the executor, a literal union.",
  },
  {
    file: "src/mcp/capability-tools.test.ts",
    rule: "non-literal-tool-name",
    count: 3,
    reason:
      "call() takes any tool name for the catalog loops; one loop runs over Object.values(MCP_CAPABILITY_EXECUTORS), and one picks either executor per catalog entry.",
  },
  {
    file: "src/mcp/capability-tools.test.ts",
    rule: "unchecked-tool-name",
    count: 1,
    reason:
      "Dispatches to the executor the arguments' capability id picks at run time, including for unknown ids.",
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
    rule: "dispatcher-rebinding",
    count: 1,
    reason:
      "Hands the dispatcher to the HTTP server under test, which dispatches by the name a request carries.",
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
    count: 1,
    reason: "Calls a skill tool, which only the gateway registers.",
  },
  {
    file: "src/mcp/gateway/skill-tool-contract.integration.test.ts",
    rule: "non-literal-tool-name",
    count: 2,
    reason:
      "Calls skill tools whose names the gateway builds from each skill at run time.",
  },
  {
    file: "src/mcp/gateway/skill-tool-contract.integration.test.ts",
    rule: "unchecked-tool-name",
    count: 1,
    reason: "Calls a skill tool, which only the gateway registers.",
  },
  {
    file: "src/mcp/gateway/skills.integration.test.ts",
    rule: "non-literal-tool-name",
    count: 7,
    reason:
      "Calls skill tools whose names the gateway builds from each skill at run time.",
  },
  {
    file: "src/mcp/gateway/tool-projection-cache.test.ts",
    rule: "dispatcher-rebinding",
    count: 1,
    reason:
      "Hands the dispatcher to the HTTP server under test, which dispatches by the name a request carries.",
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
    rule: "non-literal-tool-name",
    count: 2,
    reason:
      "call() takes each list tool's name from the table the selection cases loop over.",
  },
  {
    file: "src/mcp/null-tolerance.test.ts",
    rule: "non-literal-tool-name",
    count: 1,
    reason: "Sends nulls to each tool the null-tolerance table names.",
  },
  {
    file: "src/mcp/onboarding.test.ts",
    rule: "unchecked-tool-name",
    count: 4,
    reason:
      "Sends set_practice_jurisdictions the unknown country code ZZZ, camelCase countryCode and isPrimary keys, no jurisdictions, and jurisdictions as a string.",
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
    rule: "non-literal-tool-name",
    count: 1,
    reason:
      "Loops over every registered definition to check its permission refusal.",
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
    rule: "non-literal-tool-name",
    count: 7,
    reason:
      "Loops over INDEX_BACKED_TOOLS and the corpus tool classes, one call per index-backed tool.",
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
    rule: "dispatcher-rebinding",
    count: 1,
    reason:
      "Hands the dispatcher to the HTTP server under test, which dispatches by the name a request carries.",
  },
  {
    file: "src/mcp/tool-call-outcome.test.ts",
    rule: "unchecked-tool-name",
    count: 7,
    reason:
      "Sends list_matters a query key it refuses, and names skill and external MCP tools only the gateway dispatches.",
  },
  {
    file: "src/mcp/tool-outputs.db.test.ts",
    rule: "non-literal-tool-name",
    count: 1,
    reason:
      "Runs each step of the seeded-organization table, one tool per step.",
  },
  {
    file: "src/mcp/tools.test.ts",
    rule: "non-literal-tool-name",
    count: 2,
    reason:
      "Loops over the two corpus search tools, and over write and capability tools law mode refuses.",
  },
  {
    file: "src/mcp/tools.test.ts",
    rule: "unchecked-tool-name",
    count: 20,
    reason:
      "Sends deprecated aliases (document_id, entity_id, q, resume_after, range bounds, the matter_id single read), values outside an enum or type, keys a schema refuses (entity_id to a switched-off save_time_entry), and a name no set registers.",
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
    file: "src/tests/helpers/mcp-http-tool-call.ts",
    rule: "dispatcher-rebinding",
    count: 1,
    reason:
      "Hands the dispatcher to the HTTP server it builds, which dispatches by the name a request carries.",
  },
  {
    file: "src/tests/helpers/mcp-tool-args.test.ts",
    rule: "handlers-access",
    count: 1,
    reason: "Checks the unchecked accessor returns the set's own handler.",
  },
  {
    file: "src/tests/helpers/mcp-tool-args.test.ts",
    rule: "unchecked-tool-handler",
    count: 2,
    reason: "Tests the unchecked accessor itself.",
  },
  {
    file: "src/tests/security/cross-member-time-entries.integration.test.ts",
    rule: "non-literal-tool-name",
    count: 2,
    reason: "Loops over the time-entry operations, one tool per operation.",
  },
  {
    file: "src/tests/security/mcp-adversarial-isolation.db.test.ts",
    rule: "non-literal-tool-name",
    count: 1,
    reason:
      "callTool() takes each tool the isolation cases send cross-tenant ids to.",
  },
  {
    file: "src/tests/security/rls-agent-skill-binding.test.ts",
    rule: "non-literal-tool-name",
    count: 1,
    reason: "Calls the skill tool the gateway names after a skill's slug.",
  },
];

type SourceFile = { readonly path: string; readonly source: string };

const parse = ({ path, source }: SourceFile) =>
  ts.createSourceFile(
    path,
    source,
    ts.ScriptTarget.Latest,
    true,
    path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );

const isExported = (statement: ts.Statement) =>
  ts.canHaveModifiers(statement) &&
  ts
    .getModifiers(statement)
    ?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ===
    true;

/** Every `*_TOOL_HANDLERS` name a module exports, declared or re-exported. */
const exportedHandlerMapNames = (file: SourceFile): readonly string[] =>
  parse(file).statements.flatMap((statement) => {
    if (ts.isVariableStatement(statement) && isExported(statement)) {
      return statement.declarationList.declarations.flatMap((declaration) =>
        ts.isIdentifier(declaration.name) &&
        declaration.name.text.endsWith(HANDLER_MAP_SUFFIX)
          ? [declaration.name.text]
          : [],
      );
    }
    if (
      ts.isExportDeclaration(statement) &&
      statement.exportClause !== undefined &&
      ts.isNamedExports(statement.exportClause)
    ) {
      return statement.exportClause.elements.flatMap(({ name }) =>
        name.text.endsWith(HANDLER_MAP_SUFFIX) ? [name.text] : [],
      );
    }
    return [];
  });

/** The string array under `key` in an ownership row's source. */
const rowStrings = (file: SourceFile, key: string): readonly string[] => {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === key &&
      ts.isArrayLiteralExpression(node.initializer)
    ) {
      for (const element of node.initializer.elements) {
        if (ts.isStringLiteralLike(element)) {
          found.push(element.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(parse(file));
  return found;
};

const calleeName = ({ expression }: ts.CallExpression) => {
  if (ts.isIdentifier(expression)) {
    return expression.text;
  }
  return ts.isPropertyAccessExpression(expression)
    ? expression.name.text
    : undefined;
};

// Name tables declared `as const`: reading one gives a literal tool name.
const LITERAL_NAME_TABLES = new Set(["MCP_CAPABILITY_EXECUTORS"]);

const isLiteralName = (value: ts.Expression): boolean =>
  ts.isStringLiteralLike(value) ||
  (ts.isParenthesizedExpression(value) && isLiteralName(value.expression)) ||
  (ts.isConditionalExpression(value) &&
    isLiteralName(value.whenTrue) &&
    isLiteralName(value.whenFalse)) ||
  (ts.isCallExpression(value) &&
    calleeName(value) === "uncheckedMcpToolName") ||
  ((ts.isPropertyAccessExpression(value) ||
    ts.isElementAccessExpression(value)) &&
    ts.isIdentifier(value.expression) &&
    LITERAL_NAME_TABLES.has(value.expression.text));

const isLiteralReason = (node: ts.Expression | undefined) =>
  node !== undefined &&
  (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
  node.text.trim() !== "";

// Where naming the dispatcher is not a use of it as a value.
const isNonValueMention = (node: ts.Identifier) => {
  const { parent } = node;
  return (
    ts.isImportSpecifier(parent) ||
    ts.isImportClause(parent) ||
    ts.isExportSpecifier(parent) ||
    ts.isTypeQueryNode(parent) ||
    ts.isQualifiedName(parent) ||
    (ts.isBindingElement(parent) &&
      (parent.name === node || parent.propertyName === node)) ||
    (ts.isVariableDeclaration(parent) && parent.name === node) ||
    // A key, as in a mocked module's `{ handleMcpToolCall: async () => ... }`.
    (ts.isPropertyAssignment(parent) && parent.name === node) ||
    (ts.isCallExpression(parent) && parent.expression === node) ||
    (ts.isPropertyAccessExpression(parent) &&
      parent.name === node &&
      ts.isCallExpression(parent.parent) &&
      parent.parent.expression === parent)
  );
};

type Use = { readonly rule: Rule; readonly line: number };

const usesIn = (file: SourceFile, mapNames: ReadonlySet<string>) => {
  const uses: Use[] = [];
  if (
    ![HANDLER_MAP_SUFFIX, "handlers", "McpTool"].some((needle) =>
      file.source.includes(needle),
    )
  ) {
    return uses;
  }
  const sourceFile = parse(file);
  const record = (rule: Rule, node: ts.Node) =>
    uses.push({
      rule,
      line:
        sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
          .line + 1,
    });
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) {
      if (mapNames.has(node.text)) {
        record("handler-map", node);
      } else if (
        (DISPATCHER_NAMES.has(node.text) ||
          node.text === "uncheckedMcpToolName" ||
          node.text === "uncheckedMcpToolHandler") &&
        !isNonValueMention(node)
      ) {
        record("dispatcher-rebinding", node);
      }
    } else if (
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteralLike(node.argumentExpression)
    ) {
      if (mapNames.has(node.argumentExpression.text)) {
        record("handler-map", node);
      } else if (node.argumentExpression.text === "handlers") {
        record("handlers-access", node);
      }
    } else if (
      (ts.isPropertyAccessExpression(node) || ts.isQualifiedName(node)) &&
      (ts.isPropertyAccessExpression(node) ? node.name : node.right).text ===
        "handlers"
    ) {
      record("handlers-access", node);
    } else if (
      ts.isTypeReferenceNode(node) &&
      ts.isIdentifier(node.typeName) &&
      node.typeName.text === "Parameters" &&
      node.typeArguments?.some(
        (argument) =>
          ts.isTypeQueryNode(argument) &&
          ts.isIdentifier(argument.exprName) &&
          DISPATCHER_NAMES.has(argument.exprName.text),
      ) === true
    ) {
      record("dispatcher-parameters", node);
    } else if (ts.isCallExpression(node)) {
      const callee = calleeName(node);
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
      } else if (callee !== undefined && DISPATCHER_CALLEE.test(callee)) {
        for (const argument of node.arguments) {
          if (!ts.isObjectLiteralExpression(argument)) {
            continue;
          }
          for (const property of argument.properties) {
            if (
              property.name === undefined ||
              !ts.isIdentifier(property.name) ||
              property.name.text !== "toolName"
            ) {
              continue;
            }
            const value = ts.isPropertyAssignment(property)
              ? property.initializer
              : undefined;
            if (value === undefined || !isLiteralName(value)) {
              record("non-literal-tool-name", property);
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return uses;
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

  test("a tool set's handlers and a static handler lookup are reported", () => {
    expect(
      census(
        [
          "MATTER_TOOL_SET.handlers.list_tasks({ args: {}, context });",
          'type Context = Parameters<typeof MATTER_TOOL_SET.handlers.list_tasks>[0]["context"];',
          'set["handlers"];',
          'getStaticMcpToolHandler("list_tasks");',
        ].join("\n"),
      ),
    ).toEqual([
      at(1, "handlers-access"),
      at(2, "handlers-access"),
      at(3, "handlers-access"),
      at(4, "static-handler-lookup"),
    ]);
  });

  test("widening the dispatcher is reported", () => {
    expect(
      census(
        [
          'import { handleMcpToolCall } from "@/api/mcp/tools";',
          "type Call = Parameters<typeof handleMcpToolCall>[0];",
          "const call: (options: Call) => unknown = handleMcpToolCall;",
          "const transports = { dispatch: handleMcpToolCall };",
          "await handleMcpToolCall({ args, context, toolName: definition.name });",
          "await callMcpToolOverHttp({ args, context, toolName });",
          'await handleMcpToolCall({ args: {}, context, toolName: "list_tasks" });',
          'await handleMcpToolCall({ args, context, toolName: uncheckedMcpToolName(name, "loops over every tool") });',
          "type Result = Awaited<ReturnType<typeof handleMcpToolCall>>;",
        ].join("\n"),
        [
          {
            file: "src/mcp/sample.test.ts",
            rule: "unchecked-tool-name",
            count: 1,
            reason: "Loops over every tool.",
          },
        ],
      ),
    ).toEqual([
      at(2, "dispatcher-parameters"),
      at(3, "dispatcher-rebinding"),
      at(4, "dispatcher-rebinding"),
      at(5, "non-literal-tool-name"),
      at(6, "non-literal-tool-name"),
    ]);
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
    const sources = await readFiles(
      ["src/**/*.ts"],
      (path) => !isTestPath(path) && !path.endsWith(".d.ts"),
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

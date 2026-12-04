import { Glob } from "bun";
import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import ts from "typescript6";

// Tests reach a tool handler through `mcpToolHandler(<SET>, name)` from the
// owner below, which types the call by the input that tool advertises. The
// `mcp-tool-handler-maps` and `unchecked-mcp-tool-*` ownership rows hold
// source files (`.type-test.ts` included) to that; confine-owner skips
// `*.test.ts` and `tests/**`, so this census holds those files to it.

const API_SRC = fileURLToPath(new URL("../../", import.meta.url));
const OWNER = "tests/helpers/mcp-tool-args.ts";
const TEST_FILE_PATTERNS = ["**/*.test.ts", "tests/**/*.ts"];
const HANDLER_MAP_SUFFIX = "_TOOL_HANDLERS";

type UncheckedHelper = "uncheckedMcpToolName" | "uncheckedMcpToolHandler";
const isUncheckedHelper = (text: string): text is UncheckedHelper =>
  text === "uncheckedMcpToolName" || text === "uncheckedMcpToolHandler";
type Allowlist = ReadonlyMap<UncheckedHelper, ReadonlyMap<string, string>>;

// Each entry names the file (relative to apps/api/src) and why its arguments
// cannot have the literal type the checked accessor demands.
const UNCHECKED_ALLOWED: Allowlist = new Map([
  [
    "uncheckedMcpToolName",
    new Map([
      [
        "mcp/capability-tools.test.ts",
        "Dispatches to the executor the arguments' capability id picks at run time, including for unknown ids.",
      ],
      [
        "mcp/case-law-results-app-search.test.ts",
        "Replays the results app's model calls, rows with keys and countries the schema does not declare but the tool tolerates.",
      ],
      [
        "mcp/feature-access.test.ts",
        "Sends a list_matters status the schema refuses, to show the tool is reached.",
      ],
      [
        "mcp/gateway/list-tools.test.ts",
        "Calls a skill tool, which only the gateway registers.",
      ],
      [
        "mcp/gateway/skill-tool-contract.integration.test.ts",
        "Calls a skill tool, which only the gateway registers.",
      ],
      [
        "mcp/gateway/tool-projection-cache.test.ts",
        "Sends a registry lookup key the schema refuses, to show no register is contacted.",
      ],
      [
        "mcp/knowledge-tools.test.ts",
        "Sends a camelCase key the schema refuses and nulls the tool tolerates.",
      ],
      [
        "mcp/onboarding.test.ts",
        "Sends jurisdiction inputs the schema refuses.",
      ],
      [
        "mcp/template-tools.test.ts",
        "Sends retired aliases, strict clients' nulls and entries the schema refuses.",
      ],
      [
        "mcp/tool-call-outcome.test.ts",
        "Sends a key list_matters refuses, and skill and external MCP tool names only the gateway dispatches.",
      ],
    ]),
  ],
  [
    "uncheckedMcpToolHandler",
    new Map([
      [
        "handlers/chat/tools/registry-adapter/registry-projection-contract.test.ts",
        "Sends the contract corpus's buildArgs output, which is Record<string, unknown> for every read tool.",
      ],
      [
        "mcp/document-file-upload.test.ts",
        "Omits the file the upload schema requires.",
      ],
      [
        "mcp/feedback-tools.test.ts",
        "Sends an unknown area, and replays reports prepare_feedback's payload types only as objects.",
      ],
      [
        "mcp/legal-resolve-tools.test.ts",
        "Sends the boundary normalizer's output, Record<string, unknown> for any tool's schema, and source shapes the schema refuses.",
      ],
      [
        "mcp/research-admin-tools.test.ts",
        "Sends settings and member inputs the schemas refuse.",
      ],
      [
        "tests/helpers/mcp-tool-args.test.ts",
        "Tests the unchecked accessor itself.",
      ],
    ]),
  ],
]);

type SourceFile = { readonly path: string; readonly source: string };

const parse = ({ path, source }: SourceFile) =>
  ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);

const exportedHandlerMapNames = (file: SourceFile): readonly string[] =>
  parse(file).statements.flatMap((statement) =>
    ts.isVariableStatement(statement) &&
    statement.modifiers?.some(
      (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
    ) === true
      ? statement.declarationList.declarations.flatMap((declaration) =>
          ts.isIdentifier(declaration.name) &&
          declaration.name.text.endsWith(HANDLER_MAP_SUFFIX)
            ? [declaration.name.text]
            : [],
        )
      : [],
  );

type Use = {
  readonly kind: "handler-map" | UncheckedHelper;
  readonly name: string;
  readonly line: number;
};

// Every identifier counts (imports, reads, destructured dynamic imports,
// property names on a namespace import), plus `module["NAME"]` reads.
const usesIn = (file: SourceFile, mapNames: ReadonlySet<string>) => {
  const uses: Use[] = [];
  if (
    !file.source.includes(HANDLER_MAP_SUFFIX) &&
    !file.source.includes("uncheckedMcpTool")
  ) {
    return uses;
  }
  const sourceFile = parse(file);
  const record = (kind: Use["kind"], name: string, node: ts.Node) =>
    uses.push({
      kind,
      name,
      line:
        sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
          .line + 1,
    });
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) {
      if (mapNames.has(node.text)) {
        record("handler-map", node.text, node);
      } else if (isUncheckedHelper(node.text)) {
        record(node.text, node.text, node);
      }
    } else if (
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      mapNames.has(node.argumentExpression.text)
    ) {
      record("handler-map", node.argumentExpression.text, node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return uses;
};

const censusProblems = ({
  allowed,
  mapNames,
  testFiles,
}: {
  allowed: Allowlist;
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
  const usedBy = new Map<UncheckedHelper, Set<string>>();
  for (const file of testFiles) {
    if (file.path === OWNER) {
      continue;
    }
    for (const use of usesIn(file, names)) {
      if (use.kind === "handler-map") {
        problems.push(
          `${file.path}:${use.line} reads ${use.name}; call mcpToolHandler(<SET>, name) from ${OWNER} instead.`,
        );
        continue;
      }
      const users = usedBy.get(use.kind) ?? new Set<string>();
      users.add(file.path);
      usedBy.set(use.kind, users);
      if (allowed.get(use.kind)?.has(file.path) !== true) {
        problems.push(
          `${file.path}:${use.line} calls ${use.kind} outside its allowlist; send the advertised input, or add the file with the reason its arguments cannot be typed.`,
        );
      }
    }
  }
  for (const [helper, files] of allowed) {
    for (const path of files.keys()) {
      if (usedBy.get(helper)?.has(path) !== true) {
        problems.push(
          `${path} is allowed ${helper} but no longer calls it; remove the entry.`,
        );
      }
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
    for await (const path of new Glob(pattern).scan({ cwd: API_SRC })) {
      if (keep(path)) {
        paths.add(path);
      }
    }
  }
  return await Promise.all(
    [...paths].toSorted().map(async (path) => ({
      path,
      source: await Bun.file(`${API_SRC}${path}`).text(),
    })),
  );
};

const isTestFile = (path: string) =>
  path.endsWith(".test.ts") ||
  path.endsWith(".type-test.ts") ||
  path.startsWith("tests/");

describe("direct tool handler census", () => {
  const MAP_NAMES = ["MATTER_TOOL_HANDLERS"];
  const onlyHandler: Allowlist = new Map([
    [
      "uncheckedMcpToolHandler",
      new Map([["mcp/allowed.test.ts", "Sends an input the schema refuses."]]),
    ],
  ]);

  test("a test that reads a raw handler map is reported", () => {
    expect(
      censusProblems({
        allowed: new Map(),
        mapNames: MAP_NAMES,
        testFiles: [
          {
            path: "mcp/reads-map.test.ts",
            source: [
              'import { MATTER_TOOL_HANDLERS } from "@/api/mcp/matter-tools";',
              'import * as tools from "@/api/mcp/matter-tools";',
              'tools["MATTER_TOOL_HANDLERS"];',
            ].join("\n"),
          },
          {
            path: OWNER,
            source: 'import { MATTER_TOOL_HANDLERS } from "@/api/mcp/x";',
          },
        ],
      }),
    ).toEqual([
      `mcp/reads-map.test.ts:1 reads MATTER_TOOL_HANDLERS; call mcpToolHandler(<SET>, name) from ${OWNER} instead.`,
      `mcp/reads-map.test.ts:3 reads MATTER_TOOL_HANDLERS; call mcpToolHandler(<SET>, name) from ${OWNER} instead.`,
    ]);
  });

  test("an unchecked call outside the allowlist is reported and an allowed one is not", () => {
    const call = [
      'import { uncheckedMcpToolHandler } from "@/api/tests/helpers/mcp-tool-args";',
      'uncheckedMcpToolHandler(SET, "list_tasks", "reason");',
    ].join("\n");
    expect(
      censusProblems({
        allowed: onlyHandler,
        mapNames: MAP_NAMES,
        testFiles: [
          { path: "mcp/allowed.test.ts", source: call },
          { path: "mcp/unlisted.test.ts", source: call },
          {
            path: "mcp/name.test.ts",
            source: 'uncheckedMcpToolName("list_tasks", "reason");',
          },
        ],
      }),
    ).toEqual([
      "mcp/unlisted.test.ts:1 calls uncheckedMcpToolHandler outside its allowlist; send the advertised input, or add the file with the reason its arguments cannot be typed.",
      "mcp/unlisted.test.ts:2 calls uncheckedMcpToolHandler outside its allowlist; send the advertised input, or add the file with the reason its arguments cannot be typed.",
      "mcp/name.test.ts:1 calls uncheckedMcpToolName outside its allowlist; send the advertised input, or add the file with the reason its arguments cannot be typed.",
    ]);
  });

  test("an allowlist entry whose file no longer calls the helper is reported", () => {
    expect(
      censusProblems({
        allowed: onlyHandler,
        mapNames: MAP_NAMES,
        testFiles: [{ path: "mcp/allowed.test.ts", source: "export {};" }],
      }),
    ).toEqual([
      "mcp/allowed.test.ts is allowed uncheckedMcpToolHandler but no longer calls it; remove the entry.",
    ]);
  });

  test("a scan with no test files or no handler maps fails", () => {
    expect(
      censusProblems({ allowed: new Map(), mapNames: [], testFiles: [] }),
    ).toEqual([
      "The census found no test files to scan.",
      `The census found no exported *${HANDLER_MAP_SUFFIX} map.`,
    ]);
  });

  test("api tests reach tool handlers only through the owner", async () => {
    const sources = await readFiles(
      ["**/*.ts"],
      (path) => !isTestFile(path) && !path.endsWith(".d.ts"),
    );
    const mapNames = sources
      .filter(({ source }) => source.includes(HANDLER_MAP_SUFFIX))
      .flatMap(exportedHandlerMapNames);
    const testFiles = await readFiles(TEST_FILE_PATTERNS, () => true);
    expect(
      censusProblems({ allowed: UNCHECKED_ALLOWED, mapNames, testFiles }),
    ).toEqual([]);
  });
});

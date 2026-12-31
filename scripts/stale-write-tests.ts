import { type Node, parseSource } from "../packages/scripts/src/syntax-tree.ts";

// Recognizes the test that proves a replacement route refuses a stale write:
// `apps/api/src/tests/stale-writes/<handler id>.postgres.test.ts`.

const HANDLERS = "apps/api/src/handlers";
const STALE_WRITE_TESTS = "apps/api/src/tests/stale-writes";
const STALE_WRITE_HELPER = {
  module: "@/api/tests/helpers/stale-write-proof",
  register: "testRefusesStaleWrite",
  gate: "STELLA_RUN_POSTGRES_TESTS",
} as const;

export type SourceLoader = (file: string) => string | undefined;

export const stringText = (node: Node): string | undefined => {
  if (node.type === "Literal") {
    return typeof node.value === "string" ? node.value : undefined;
  }
  return node.type === "TemplateLiteral" && node.expressions.length === 0
    ? (node.quasis.at(0)?.value.cooked ?? "")
    : undefined;
};

export const moduleExportName = (name: Node): string | undefined => {
  if (name.type === "Identifier") {
    return name.name;
  }
  return name.type === "Literal" && typeof name.value === "string"
    ? name.value
    : undefined;
};

/** The file that must hold the stale-write test of a handler's default export. */
export const staleWriteTest = (endpoint: string): string | undefined => {
  const id = /^apps\/api\/src\/handlers\/(.+)\.ts$/u.exec(endpoint)?.[1];
  return id === undefined
    ? undefined
    : `${STALE_WRITE_TESTS}/${id.replaceAll("/", ".")}.postgres.test.ts`;
};

/** The handler a stale-write test file is named after. */
const testedEndpoint = (file: string): string | undefined => {
  const id =
    /^apps\/api\/src\/tests\/stale-writes\/([^/]+)\.postgres\.test\.ts$/u.exec(
      file,
    )?.[1];
  return id === undefined
    ? undefined
    : `${HANDLERS}/${id.replaceAll(".", "/")}.ts`;
};

/**
 * Whether the file registers the default export of the handler it is named
 * after, unmocked and at the top level, with the shared stale-write helper.
 * The helper refuses a scenario it never verified.
 */
export const registersStaleWrite = (file: string, source: string): boolean => {
  const endpoint = testedEndpoint(file);
  if (endpoint === undefined || /\bmock\s*\.\s*module\b/u.test(source)) {
    return false;
  }
  const { program } = parseSource(file, source);
  const subject = endpoint
    .replace("apps/api/src/", "@/api/")
    .replace(/\.ts$/u, "");
  const subjects = new Set<string>();
  let importsHelper = false;
  for (const node of program.body) {
    if (node.type !== "ImportDeclaration" || node.importKind === "type") {
      continue;
    }
    for (const specifier of node.specifiers) {
      if (
        node.source.value === subject &&
        specifier.type === "ImportDefaultSpecifier"
      ) {
        subjects.add(specifier.local.name);
      }
      if (
        node.source.value === STALE_WRITE_HELPER.module &&
        specifier.type === "ImportSpecifier" &&
        moduleExportName(specifier.imported) === STALE_WRITE_HELPER.register &&
        specifier.local.name === STALE_WRITE_HELPER.register
      ) {
        importsHelper = true;
      }
    }
  }
  return (
    importsHelper &&
    program.body.some((node) => {
      if (
        node.type !== "ExpressionStatement" ||
        node.expression.type !== "CallExpression" ||
        node.expression.callee.type !== "Identifier" ||
        node.expression.callee.name !== STALE_WRITE_HELPER.register
      ) {
        return false;
      }
      const [tested, title, run, gate] = node.expression.arguments;
      return (
        tested?.type === "Identifier" &&
        subjects.has(tested.name) &&
        title !== undefined &&
        run?.type === "ArrowFunctionExpression" &&
        gate !== undefined &&
        stringText(gate) === STALE_WRITE_HELPER.gate
      );
    })
  );
};

/** Whether the handler has its stale-write test. */
export const hasStaleWriteTest = (
  load: SourceLoader,
  endpoint: string,
): boolean => {
  const file = staleWriteTest(endpoint);
  const source = file === undefined ? undefined : load(file);
  return (
    file !== undefined &&
    source !== undefined &&
    registersStaleWrite(file, source)
  );
};

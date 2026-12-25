// How a server workflow test names the write it covers: one file a capability,
// holding imports and a single registration.

import apiPackage from "../apps/api/package.json" with { type: "json" };
import { deriveCapabilityId } from "../apps/api/scripts/lib/capability-catalog";
import {
  type ArrowFunctionExpression,
  type AwaitExpression,
  type Node,
  parseSource,
  walk,
} from "../packages/scripts/src/syntax-tree";

export const WORKFLOW_TESTS = "apps/api/src/tests/workflows";
const helper = "@/api/tests/helpers/write-workflow";
const handlerPrefix = "@/api/handlers/";

export const workflowTest = (id: string, postgres = false) =>
  `${WORKFLOW_TESTS}/${id}${postgres ? ".postgres" : ""}.test.ts`;

const postgresFixture = (setup: ArrowFunctionExpression) => {
  const url = setup.params.at(1);
  const statements =
    setup.body.type === "BlockStatement" ? setup.body.body : [];
  const statement = statements.at(0);
  if (
    url?.type !== "Identifier" ||
    statements.length !== 1 ||
    statement?.type !== "ExpressionStatement" ||
    statement.expression.type !== "AwaitExpression"
  ) {
    return undefined;
  }
  const call = statement.expression.argument;
  if (call.type !== "CallExpression") {
    return undefined;
  }
  const [database, fixture] = call.arguments;
  return database?.type === "Identifier" &&
    database.name === url.name &&
    fixture?.type === "ArrowFunctionExpression" &&
    fixture.async
    ? fixture
    : undefined;
};

// Recognize direct verifier steps without counting conditional branches or
// callbacks left for later. The runtime verifier still checks completion.
const verificationFlow = (
  node: Node,
  step: AwaitExpression,
): "verified" | "exit" | "continue" => {
  if (node === step) {
    return "verified";
  }
  if (node.type === "BlockStatement") {
    for (const statement of node.body) {
      const flow = verificationFlow(statement, step);
      if (flow !== "continue") {
        return flow;
      }
    }
    return "continue";
  }
  if (node.type === "TryStatement") {
    const flow = verificationFlow(node.block, step);
    if (flow === "verified" || !node.finalizer) {
      return flow;
    }
    const cleanup = verificationFlow(node.finalizer, step);
    return cleanup === "continue" ? flow : cleanup;
  }
  if (node.type === "ReturnStatement") {
    return node.argument && verificationFlow(node.argument, step) === "verified"
      ? "verified"
      : "exit";
  }
  if (node.type === "ThrowStatement") {
    return "exit";
  }
  if (node.type === "ExpressionStatement") {
    return verificationFlow(node.expression, step);
  }
  if (node.type === "VariableDeclaration") {
    return node.declarations.some(
      ({ init }) => init && verificationFlow(init, step) === "verified",
    )
      ? "verified"
      : "continue";
  }
  if (node.type === "AwaitExpression") {
    return node.argument.type === "CallExpression" &&
      node.argument.arguments.some(
        (arg) =>
          arg.type === "ArrowFunctionExpression" &&
          arg.async &&
          verificationFlow(arg.body, step) === "verified",
      )
      ? "verified"
      : "continue";
  }
  return "continue";
};

const awaitsVerification = (
  setup: ArrowFunctionExpression,
  postgres: boolean,
) => {
  const verify = setup.params.at(0);
  if (verify?.type !== "Identifier") {
    return false;
  }
  // Postgres may only run in the merge queue. Require the verification
  // step here too, leaving proof of completion to the runtime helper.
  const scope = postgres ? postgresFixture(setup) : setup;
  if (!scope) {
    return false;
  }
  const calls: AwaitExpression[] = [];
  let shadowed = 0;
  walk(scope, (node) => {
    if (
      node !== setup &&
      (node.type === "ArrowFunctionExpression" ||
        node.type === "FunctionExpression" ||
        node.type === "FunctionDeclaration") &&
      node.params.some(
        (param) => param.type === "Identifier" && param.name === verify.name,
      )
    ) {
      shadowed++;
    }
    if (
      node.type === "AwaitExpression" &&
      node.argument.type === "CallExpression" &&
      node.argument.callee.type === "Identifier" &&
      node.argument.callee.name === verify.name &&
      node.argument.arguments.length === 1
    ) {
      calls.push(node);
    }
  });
  return (
    shadowed === 0 &&
    calls.length === 1 &&
    calls.every((step) => verificationFlow(scope.body, step) === "verified")
  );
};

const workflowOwner = (register: string, postgres: boolean) => {
  if (postgres) {
    return register === "testPostgresWriteWorkflow" ? helper : undefined;
  }
  switch (register) {
    case "testWriteWorkflow":
      return helper;
    case "testRlsWriteWorkflow":
      return "@/api/tests/helpers/rls-write-workflow";
    default:
      return undefined;
  }
};

export const registeredWorkflow = (
  id: string,
  file: string,
  source: string,
) => {
  const postgres = file === workflowTest(id, true);
  const { program } = parseSource(file, source);
  const imports = program.body.filter(
    (node) => node.type === "ImportDeclaration",
  );
  const subjects = new Set<string>();
  for (const node of imports) {
    const path = node.source.value;
    if (node.importKind !== "value" || !path.startsWith(handlerPrefix)) {
      continue;
    }
    const handlerFile = `${path.replace("@/api/", "apps/api/src/")}.ts`;
    if (
      deriveCapabilityId({ file: handlerFile, exportName: undefined }) !== id
    ) {
      continue;
    }
    for (const spec of node.specifiers) {
      if (spec.type === "ImportDefaultSpecifier") {
        subjects.add(spec.local.name);
      }
    }
  }
  // Restrict the registration module to imports and one unconditional call.
  // Fixtures and additional tests can live in their own modules.
  const statements = program.body.filter(
    (node) => node.type !== "ImportDeclaration",
  );
  const statement = statements.at(0);
  if (statements.length !== 1 || statement?.type !== "ExpressionStatement") {
    return false;
  }
  const call = statement.expression;
  if (call.type !== "CallExpression" || call.callee.type !== "Identifier") {
    return false;
  }
  const register = call.callee.name;
  const owner = workflowOwner(register, postgres);
  if (!owner) {
    return false;
  }
  const bound = imports.some(
    (node) =>
      node.importKind === "value" &&
      node.source.value === owner &&
      node.specifiers.some(
        (spec) =>
          spec.type === "ImportSpecifier" &&
          spec.importKind === "value" &&
          spec.local.name === register &&
          spec.imported.type === "Identifier" &&
          spec.imported.name === register,
      ),
  );
  if (!bound) {
    return false;
  }
  const [subject, title, setup, gate] = call.arguments;
  // Gated discovery scans raw file text. An escaped literal can have the
  // right runtime value while never being selected by the runner.
  const postgresGate = apiPackage.ciGateTestRunners["test:postgres"].gate;
  if (
    postgres &&
    (gate?.type !== "Literal" ||
      gate.value !== postgresGate ||
      !source.includes(postgresGate))
  ) {
    return false;
  }
  if (
    subject?.type !== "Identifier" ||
    !subjects.has(subject.name) ||
    title?.type !== "Literal" ||
    typeof title.value !== "string" ||
    !title.value.trim() ||
    setup?.type !== "ArrowFunctionExpression" ||
    !setup.async
  ) {
    return false;
  }
  return awaitsVerification(setup, postgres);
};

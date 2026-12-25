// How a server workflow test names the write it covers: one file a capability,
// holding imports and a single registration.

import apiPackage from "../apps/api/package.json" with { type: "json" };
import { deriveCapabilityId } from "../apps/api/scripts/lib/capability-catalog";
import { QUEUE_AUTHORITY } from "../apps/api/src/lib/member-run-queues";
import {
  type ArrowFunctionExpression,
  type AwaitExpression,
  type CallExpression,
  isFunctionLike,
  type Node,
  parseSource,
  type Program,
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

/** Whether a statement may return from the callback it stands in. */
const mayReturn = (statement: Node) => {
  let returns = false;
  walk(statement, (node) => {
    returns ||= node.type === "ReturnStatement";
    return isFunctionLike(node) ? "skip-children" : undefined;
  });
  return returns;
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
  // A step behind a branch that may leave runs only sometimes.
  return mayReturn(node) ? "exit" : "continue";
};

const declares = (node: Node, name: string) => {
  switch (node.type) {
    case "ArrowFunctionExpression":
    case "FunctionExpression":
    case "FunctionDeclaration":
      return node.params.some(
        (param) => param.type === "Identifier" && param.name === name,
      );
    case "VariableDeclarator":
      return node.id.type === "Identifier" && node.id.name === name;
    default:
      return false;
  }
};

type DirectStepsOptions = {
  /** The callback whose first parameter is the step. */
  setup: ArrowFunctionExpression;
  /** The part of it that has to await the step. */
  scope?: ArrowFunctionExpression;
};

/**
 * Every awaited call of the callback's first parameter. None unless each runs
 * whenever the callback does, under a name nothing else in it takes.
 */
const directSteps = ({
  setup,
  scope = setup,
}: DirectStepsOptions): readonly CallExpression[] => {
  const step = setup.params.at(0);
  if (step?.type !== "Identifier") {
    return [];
  }
  const steps: { wait: AwaitExpression; call: CallExpression }[] = [];
  let isTaken = false;
  walk(scope, (node) => {
    isTaken ||= node !== setup && declares(node, step.name);
    if (
      node.type === "AwaitExpression" &&
      node.argument.type === "CallExpression" &&
      node.argument.callee.type === "Identifier" &&
      node.argument.callee.name === step.name
    ) {
      steps.push({ wait: node, call: node.argument });
    }
  });
  return !isTaken &&
    steps.every(({ wait }) => verificationFlow(scope.body, wait) === "verified")
    ? steps.map(({ call }) => call)
    : [];
};

const awaitsVerification = (
  setup: ArrowFunctionExpression,
  postgres: boolean,
) => {
  // Postgres may only run in the merge queue. Require the verification
  // step here too, leaving proof of completion to the runtime helper.
  const scope = postgres ? postgresFixture(setup) : setup;
  if (!scope) {
    return false;
  }
  const calls = directSteps({ setup, scope });
  return calls.length === 1 && calls[0]?.arguments.length === 1;
};

// Gated discovery scans raw file text. An escaped literal can have the
// right runtime value while never being selected by the runner.
const namesPostgresGate = (gate: Node | undefined, source: string) => {
  const postgresGate = apiPackage.ciGateTestRunners["test:postgres"].gate;
  return (
    gate?.type === "Literal" &&
    gate.value === postgresGate &&
    source.includes(postgresGate)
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
  if (postgres && !namesPostgresGate(gate, source)) {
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

/** The tests that follow a write to what one queue does with it. */
export const QUEUE_TESTS = {
  phone: {
    folder: "apps/api/src/tests/phone-deliveries",
    helper: "@/api/tests/helpers/phone-delivery",
    register: "testPhoneDelivery",
    /** The queue, a title, its worker, the scenario and the gate. */
    arguments: 5,
  },
  delayed: {
    folder: "apps/api/src/tests/delayed-jobs",
    helper: "@/api/tests/helpers/delayed-job",
    register: "testDelayedJob",
    /** The same, with the wait before the gate. */
    arguments: 6,
  },
} as const;
export type QueueTestKind = keyof typeof QUEUE_TESTS;

export const queueTest = (kind: QueueTestKind, queue: string) =>
  `${QUEUE_TESTS[kind].folder}/${queue}.postgres.test.ts`;

/** The place of the worker among the arguments of a registration. */
export const QUEUE_WORKER_ARGUMENT = 2;

/** The names a program imports as values, by the module each is from. */
export const importedValues = (program: Program) => {
  const imported = new Map<string, string>();
  for (const node of program.body) {
    if (node.type !== "ImportDeclaration" || node.importKind === "type") {
      continue;
    }
    for (const specifier of node.specifiers) {
      if (
        specifier.type !== "ImportSpecifier" ||
        specifier.importKind !== "type"
      ) {
        imported.set(specifier.local.name, node.source.value);
      }
    }
  }
  return imported;
};

/** The queue test a file is by its place, or undefined for any other file. */
const queueTestAt = (file: string) => {
  for (const kind of ["phone", "delayed"] as const) {
    const entry = Object.entries(QUEUE_AUTHORITY).find(
      ([queue]) => queueTest(kind, queue) === file,
    );
    if (entry !== undefined) {
      const [queue, { worker }] = entry;
      return {
        kind,
        queue,
        worker: worker.replace("apps/api/src/", "@/api/").replace(/\.ts$/u, ""),
      };
    }
  }
  return undefined;
};

/**
 * The registration of a queue test: the steps its scenario always awaits and
 * the wait it names. Undefined unless the file is where the queue's test
 * belongs and holds one gated call that starts the queue's own worker.
 */
export const registeredQueueTest = (file: string, source: string) => {
  const place = queueTestAt(file);
  if (place === undefined) {
    return undefined;
  }
  const { kind, queue, worker } = place;
  const { helper: owner, register, arguments: count } = QUEUE_TESTS[kind];
  const { program } = parseSource(file, source);
  const imported = importedValues(program);
  const statements = program.body.filter(
    ({ type }) =>
      type !== "ImportDeclaration" && type !== "VariableDeclaration",
  );
  const [statement] = statements;
  if (
    statements.length !== 1 ||
    statement?.type !== "ExpressionStatement" ||
    statement.expression.type !== "CallExpression"
  ) {
    return undefined;
  }
  const call = statement.expression;
  const [name, , starter, scenario, wait] = call.arguments;
  if (
    call.callee.type !== "Identifier" ||
    call.callee.name !== register ||
    imported.get(register) !== owner ||
    call.arguments.length !== count ||
    !namesPostgresGate(call.arguments.at(-1), source) ||
    name?.type !== "Literal" ||
    name.value !== queue ||
    starter?.type !== "Identifier" ||
    imported.get(starter.name) !== worker ||
    scenario?.type !== "ArrowFunctionExpression" ||
    !scenario.async
  ) {
    return undefined;
  }
  return { steps: directSteps({ setup: scenario }), wait, imported, worker };
};

// Hold every BullMQ queue to a declared authority and every member-run queue
// to the run actor.
//
// The registry is `QUEUE_AUTHORITY` in apps/api/src/lib/member-run-queues.ts.
// Its type requires a row per queue in the BullMQ host table; this script
// checks what the type cannot:
//
//   errors   (never baselined) a queue the host table and the registry
//            disagree on; a row without a reason; a BullMQ `Worker` whose
//            queue name does not resolve statically to string literals; a
//            row whose worker module consumes no `Worker` on that queue; a
//            `Worker` on a queue the registry assigns to another module (or
//            to none); a `MEMBER_RUN_QUEUES` entry the registry does not
//            classify as a member run of that module; a raw BullMQ worker
//            import outside the constructor owner. A module that calls
//            `createDocumentRunQueue` constructs that queue's Worker: the
//            factory builds it for the `name` its `jobs` were created with.
//   members  (baselined, keyed without line numbers) a member-run queue whose
//            worker module never calls the imported `createRootRunActor`
//            (`<queue>::run-actor`); a member-run module the pinned-handle
//            allowlist still admits (`<queue>::pinned-handles::<file>`); a
//            member-run queue without an `*.integration.test.ts` that declares
//            an active bun:test case per revocation title
//            (`<queue>::revocation-test`).
//
// Scheduler tasks are held the same way. `SCHEDULER_TASK_AUTHORITY`
// (apps/api/src/lib/scheduler/task-authority.ts) is typed against the
// scheduler registry; this script reads the registry source and checks the
// following:
//
//   errors   a registered task without a row, or a row for a task the
//            registry does not run; a row without a reason; a declared module
//            that is not the one the registry runs for the task; a declared
//            run actor whose module does not call its resolver.
//   members  a member-run task that does not settle its member's access when
//            it runs (`task:<name>::run-actor`); a member-run task module the
//            pinned-handle allowlist still admits
//            (`task:<name>::pinned-handles::<file>`); a task whose code does
//            not settle who it acts for (`task:<name>::unclassified`).
//
// Modes:
//   bun scripts/queue-authority.ts --check
//   bun scripts/queue-authority.ts --self-test

import { panic } from "better-result";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { compareCodeUnit } from "@stll/collation";
import { pushEach } from "@stll/collections";

import {
  MEMBER_RUN_QUEUES,
  MEMBER_RUN_REVOCATION_CASES,
  QUEUE_AUTHORITY,
} from "../apps/api/src/lib/member-run-queues.ts";
import type { QueueAuthorityEntry } from "../apps/api/src/lib/member-run-queues.ts";
import {
  MEMBER_RUN_ACTOR_RESOLVERS,
  SCHEDULER_TASK_AUTHORITY,
} from "../apps/api/src/lib/scheduler/task-authority.ts";
import type { SchedulerTaskAuthorityEntry } from "../apps/api/src/lib/scheduler/task-authority.ts";
import { workingTreePaths } from "../packages/scripts/src/git-tracked-paths";
import {
  type ArrowFunctionExpression,
  type CallExpression,
  type Expression,
  type Function as SyntaxFunction,
  type ImportExpression,
  type Node,
  type ObjectExpression,
  type ObjectProperty,
  type ObjectPropertyKind,
  parseSource as parseSyntax,
  type Program,
  staticPropertyName,
  walk,
} from "../packages/scripts/src/syntax-tree.ts";
import { OWNERSHIP } from "./ownership.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const API_SOURCE = "apps/api/src/";
const HOST_TABLE_FILE = "apps/api/src/bullmq-queue-hosts.ts";
const WORKER_CONSTRUCTOR_FILE = "apps/api/src/lib/bullmq-queue.ts";
const HOST_TABLE_NAME = "BULLMQ_QUEUE_HOSTS";
const WORKER_CONSTRUCTOR = "BullMqWorker";
/** Builds a document run queue's Worker for the module that calls it. */
const DOCUMENT_RUN_QUEUE_FILE = "apps/api/src/lib/queue/document-run-queue.ts";
const DOCUMENT_RUN_QUEUE_FACTORY = "createDocumentRunQueue";
const PINNED_HANDLES_ROW = "pinned-workspace-handles";
const RUN_ACTOR = "createRootRunActor";
const RUN_ACTOR_MODULE = "@/api/lib/root-scoped-db";
const REVOCATION_TEST_SUFFIX = ".integration.test.ts";
const SCHEDULER_REGISTRY_FILE = "apps/api/src/lib/scheduler/registry.ts";
/** The registry's task tables: the static one and the one that adds the
 *  tasks built at boot. */
const SCHEDULER_REGISTRY_TABLES = ["SCHEDULER_TASKS", "schedulerTasks"];
/** Where the process builds the scheduler registry and supplies the tasks
 *  built at boot. */
const SCHEDULER_BOOT_FILE = "apps/api/src/server.ts";

const REASONS = {
  runActor:
    "Member run on pinned handles; build them with createRootRunActor, read inputs through inputDb, and list the queue in MEMBER_RUN_QUEUES.",
  pinnedHandles:
    "Member-run module still allowed pinned workspace handles; move its reads to the run actor and drop it from the pinned-workspace-handles allowlist.",
  revocationTest:
    "No integration test removes the requester's access after the run is queued; add one per revocation case and name it in revocationTest.",
  taskRunActor:
    "Member-run task that does not settle its member's access when it runs; resolve it each run (a run actor or a membership check) and declare runActor.",
  taskPinnedHandles:
    "Member-run task module still allowed pinned workspace handles; read through the run actor and drop it from the pinned-workspace-handles allowlist.",
} as const;

type AuditInput = {
  hostQueues: readonly string[];
  registry: Readonly<Record<string, QueueAuthorityEntry>>;
  memberRunQueues: readonly { queue: string; module: string }[];
  /**
   * Modules that construct a BullMQ `Worker`, with the queue names those
   * workers consume; `null` when a queue name does not resolve statically.
   */
  workerQueues: ReadonlyMap<string, readonly string[] | null>;
  pinnedAllowed: ReadonlySet<string>;
  /** Repository-relative read; `null` when the file does not exist. */
  readFile: (relativePath: string) => string | null;
};

type Member = { key: string; reason: string };
type Audit = { errors: string[]; members: Member[] };

const auditRegistry = (input: AuditInput, errors: string[]) => {
  const hosted = new Set(input.hostQueues);
  for (const queue of input.hostQueues) {
    if (!(queue in input.registry)) {
      errors.push(`Queue without an authority row: ${queue}`);
    }
  }
  for (const [queue, entry] of Object.entries(input.registry)) {
    if (!hosted.has(queue)) {
      errors.push(`Authority row for a queue the host table lacks: ${queue}`);
    }
    if (entry.reason.trim() === "") {
      errors.push(`Authority row without a reason: ${queue}`);
    }
    const consumed = input.workerQueues.get(entry.worker);
    if (consumed === undefined) {
      errors.push(
        `Declared worker module constructs no BullMQ Worker: ${queue} -> ${entry.worker}`,
      );
    } else if (consumed !== null && !consumed.includes(queue)) {
      errors.push(
        `Declared worker module has no Worker on its queue: ${queue} -> ${entry.worker}`,
      );
    }
    for (const executor of entry.executors ?? []) {
      if (input.readFile(executor) === null) {
        errors.push(
          `Declared executor does not exist: ${queue} -> ${executor}`,
        );
      }
    }
  }
  for (const [module, queues] of input.workerQueues) {
    if (queues === null) {
      errors.push(
        `BullMQ Worker queue name does not resolve to string literals: ${module}`,
      );
      continue;
    }
    for (const queue of queues) {
      const owner = input.registry[queue]?.worker;
      if (owner !== module) {
        errors.push(
          owner === undefined
            ? `BullMQ Worker outside the queue authority registry: ${module} (${queue})`
            : `BullMQ Worker on ${queue} in ${module}, but the registry assigns it to ${owner}`,
        );
      }
    }
  }
  for (const { queue, module } of input.memberRunQueues) {
    const entry = input.registry[queue];
    if (entry?.authority !== "member-run" || entry.worker !== module) {
      errors.push(
        `MEMBER_RUN_QUEUES lists ${queue} (${module}), but the registry does not classify it as a member run of that module`,
      );
    }
  }
};

const unwrap = (node: Expression): Expression =>
  node.type === "TSSatisfiesExpression" ||
  node.type === "TSAsExpression" ||
  node.type === "ParenthesizedExpression"
    ? unwrap(node.expression)
    : node;
const propertyName = (name: Node): string | null => {
  if (name.type === "Identifier") {
    return name.name;
  }
  return name.type === "Literal" && typeof name.value === "string"
    ? name.value
    : null;
};
const isPropertyAssignment = (
  node: ObjectPropertyKind,
): node is ObjectProperty =>
  node.type === "Property" &&
  !node.shorthand &&
  !node.method &&
  node.kind === "init";
const literalString = (node: Node | null | undefined): string | undefined => {
  if (node?.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis.at(0)?.value.cooked ?? undefined;
  }
  return undefined;
};
const parents = new WeakMap<Node, Node>();
const sourceTexts = new WeakMap<Node, string>();
const parseSource = (name: string, source: string): Program => {
  const parsed = parseSyntax(name, source);
  walk(parsed.program, (node, ancestors) => {
    const parent = ancestors.at(-1);
    if (parent) {
      parents.set(node, parent);
    }
    sourceTexts.set(node, source.slice(node.start, node.end));
  });
  return parsed.program;
};
const hasNodeType = <T extends Node["type"]>(
  node: Node,
  type: T,
): node is Extract<Node, { type: T }> => node.type === type;
const findNodes = <T extends Node["type"]>(
  root: Node,
  type: T,
): Extract<Node, { type: T }>[] => {
  const found: Extract<Node, { type: T }>[] = [];
  walk(root, (node) => {
    if (hasNodeType(node, type)) {
      found.push(node);
    }
  });
  return found;
};

type ImportBinding = { module: string; imported: string };

/** Value (not type-only) named imports, keyed by local name. */
const importBindings = (file: Program): Map<string, ImportBinding> => {
  const bindings = new Map<string, ImportBinding>();
  for (const statement of file.body) {
    if (
      statement.type !== "ImportDeclaration" ||
      statement.importKind === "type"
    ) {
      continue;
    }
    for (const element of statement.specifiers) {
      if (element.type === "ImportSpecifier" && element.importKind !== "type") {
        bindings.set(element.local.name, {
          module: statement.source.value,
          imported:
            element.imported.type === "Identifier"
              ? element.imported.name
              : element.imported.value,
        });
      }
    }
  }
  return bindings;
};

/** Local names bound to `imported` from `module`. */
const importedAs = (
  file: Program,
  module: string,
  imported: string,
): Set<string> =>
  new Set(
    [...importBindings(file)]
      .filter(
        ([, binding]) =>
          binding.module === module && binding.imported === imported,
      )
      .map(([local]) => local),
  );

/** Whether the module calls the `createRootRunActor` it imports. */
const callsRunActor = (source: string): boolean => {
  const file = parseSource("worker.ts", source);
  const locals = importedAs(file, RUN_ACTOR_MODULE, RUN_ACTOR);
  return findNodes(file, "CallExpression").some(
    (call) => call.callee.type === "Identifier" && locals.has(call.callee.name),
  );
};

const INACTIVE_MODIFIERS = new Set([
  "if",
  "skip",
  "skipIf",
  "todo",
  "todoIf",
  "failing",
]);

/** Whether `node` sits inside a skipped, conditional or todo suite or test. */
const insideInactiveBlock = (node: Node): boolean => {
  let current = parents.get(node);
  while (current && current.type !== "Program") {
    if (current.type === "CallExpression") {
      const callee =
        current.callee.type === "CallExpression"
          ? current.callee.callee
          : current.callee;
      if (
        callee.type === "MemberExpression" &&
        !callee.computed &&
        callee.property.type === "Identifier" &&
        INACTIVE_MODIFIERS.has(callee.property.name)
      ) {
        return true;
      }
    }
    current = parents.get(current);
  }
  return false;
};

/**
 * Titles of the active bun:test cases in `source`: a plain `test`/`it` call
 * imported from bun:test with a literal title and a function body, outside
 * any skipped or conditional block. Comments and constants do not count.
 */
const activeTestTitles = (source: string): Set<string> => {
  const file = parseSource("revocation.test.ts", source);
  const runners = new Set([
    ...importedAs(file, "bun:test", "test"),
    ...importedAs(file, "bun:test", "it"),
  ]);
  const titles = new Set<string>();
  for (const call of findNodes(file, "CallExpression")) {
    const [title, body] = call.arguments;
    if (
      call.callee.type === "Identifier" &&
      runners.has(call.callee.name) &&
      title !== undefined &&
      literalString(title) !== undefined &&
      body !== undefined &&
      (body.type === "ArrowFunctionExpression" ||
        body.type === "FunctionExpression") &&
      !insideInactiveBlock(call)
    ) {
      const titleText = literalString(title);
      if (titleText !== undefined) {
        titles.add(titleText);
      }
    }
  }
  return titles;
};

const API_ALIAS = "@/api/";
const MAX_RESOLVE_DEPTH = 6;

const resolveModulePath = (from: string, specifier: string): string | null => {
  let base: string;
  if (specifier.startsWith(API_ALIAS)) {
    base = path.posix.join(API_SOURCE, specifier.slice(API_ALIAS.length));
  } else if (specifier.startsWith(".")) {
    base = path.posix.join(path.posix.dirname(from), specifier);
  } else {
    return null;
  }
  return `${base.replace(/\.ts$/u, "")}.ts`;
};

const declarationInitializer = (
  file: Program,
  name: string,
): Expression | undefined =>
  findNodes(file, "VariableDeclarator").find(
    (declaration) =>
      declaration.id.type === "Identifier" && declaration.id.name === name,
  )?.init ?? undefined;

type ResolveContext = {
  relativePath: string;
  file: Program;
  readFile: AuditInput["readFile"];
  depth: number;
};

/**
 * The string literals an expression can evaluate to, following local
 * constants, named imports (relative or `@/api/`), element access into an
 * object literal and its values. `null` when any step is not a literal.
 */
const resolveStrings = (
  expression: Expression,
  context: ResolveContext,
): string[] | null => {
  const node = unwrap(expression);
  const text = literalString(node);
  if (text !== undefined) {
    return [text];
  }
  if (context.depth > MAX_RESOLVE_DEPTH) {
    return null;
  }
  const deeper = { ...context, depth: context.depth + 1 };
  if (node.type === "MemberExpression" && node.computed) {
    return resolveStrings(node.object, deeper);
  }
  if (node.type === "ObjectExpression") {
    const values: string[] = [];
    for (const property of node.properties) {
      const resolved = isPropertyAssignment(property)
        ? resolveStrings(property.value, deeper)
        : null;
      if (resolved === null) {
        return null;
      }
      pushEach(values, resolved);
    }
    return values;
  }
  if (node.type !== "Identifier") {
    return null;
  }
  const local = declarationInitializer(context.file, node.name);
  if (local !== undefined) {
    return resolveStrings(local, deeper);
  }
  const binding = importBindings(context.file).get(node.name);
  const target =
    binding === undefined
      ? null
      : resolveModulePath(context.relativePath, binding.module);
  const source = target === null ? null : context.readFile(target);
  if (binding === undefined || target === null || source === null) {
    return null;
  }
  const file = parseSource(target, source);
  const exported = declarationInitializer(file, binding.imported);
  return exported === undefined
    ? null
    : resolveStrings(exported, { ...deeper, relativePath: target, file });
};

const accessedMemberName = (node: Node | undefined): string | null => {
  if (node?.type !== "MemberExpression") {
    return null;
  }
  if (node.computed) {
    return literalString(node.property) ?? null;
  }
  return node.property.type === "Identifier" ? node.property.name : null;
};

/**
 * The value `key` takes in a call's first, object-literal argument, read in
 * assignment order: a spread after the property may replace it, so the value
 * is then unknown.
 */
const optionValue = (call: CallExpression, key: string): Expression | null => {
  const first = call.arguments.at(0);
  if (first === undefined || first.type === "SpreadElement") {
    return null;
  }
  const options = unwrap(first);
  if (options.type !== "ObjectExpression") {
    return null;
  }
  let value: Expression | null = null;
  for (const property of options.properties) {
    if (property.type === "SpreadElement" || property.computed) {
      // May replace the option with a value this reader cannot see.
      value = null;
    } else if (propertyName(property.key) === key) {
      // A shorthand `{ name }` is the binding of that name; a method or an
      // accessor is no static value.
      value =
        property.kind === "init" && !property.method ? property.value : null;
    }
  }
  return value;
};

/**
 * Queue names consumed by the owned BullMQ workers a module constructs:
 * `undefined` when it constructs none, `null` when a queue name does not
 * resolve statically.
 */
const workerQueueNames = (
  relativePath: string,
  source: string,
  readFile: AuditInput["readFile"],
): readonly string[] | null | undefined => {
  // The factory's own Worker belongs to each module that calls it.
  if (
    relativePath === DOCUMENT_RUN_QUEUE_FILE ||
    !(source.includes("bullmq-queue") || source.includes("document-run-queue"))
  ) {
    return undefined;
  }
  const file = parseSource(relativePath, source);
  const bindings = importBindings(file);
  const namespaces = new Map<string, string>();
  for (const statement of file.body) {
    if (
      statement.type !== "ImportDeclaration" ||
      statement.importKind === "type"
    ) {
      continue;
    }
    for (const specifier of statement.specifiers) {
      if (specifier.type === "ImportNamespaceSpecifier") {
        namespaces.set(specifier.local.name, statement.source.value);
      }
    }
  }
  const isOwnedConstructor = (expression: Expression, depth = 0): boolean => {
    if (depth > MAX_RESOLVE_DEPTH) {
      return false;
    }
    const node = unwrap(expression);
    if (node.type === "Identifier") {
      const binding = bindings.get(node.name);
      if (binding !== undefined) {
        return (
          binding.imported === WORKER_CONSTRUCTOR &&
          resolveModulePath(relativePath, binding.module) ===
            WORKER_CONSTRUCTOR_FILE
        );
      }
      const initializer = declarationInitializer(file, node.name);
      return (
        initializer !== undefined && isOwnedConstructor(initializer, depth + 1)
      );
    }
    const namespace =
      node.type === "MemberExpression" && node.object.type === "Identifier"
        ? namespaces.get(node.object.name)
        : undefined;
    const member = accessedMemberName(node);
    return (
      namespace !== undefined &&
      member === WORKER_CONSTRUCTOR &&
      resolveModulePath(relativePath, namespace) === WORKER_CONSTRUCTOR_FILE
    );
  };
  const constructions = findNodes(file, "NewExpression").filter((node) =>
    isOwnedConstructor(node.callee),
  );
  const factoryCalls = findNodes(file, "CallExpression").filter((call) => {
    const { callee } = call;
    if (callee.type === "Identifier") {
      const binding = bindings.get(callee.name);
      return (
        binding?.imported === DOCUMENT_RUN_QUEUE_FACTORY &&
        resolveModulePath(relativePath, binding.module) ===
          DOCUMENT_RUN_QUEUE_FILE
      );
    }
    // A call through a namespace import of the factory's module.
    const namespace =
      callee.type === "MemberExpression" && callee.object.type === "Identifier"
        ? namespaces.get(callee.object.name)
        : undefined;
    return (
      namespace !== undefined &&
      accessedMemberName(callee) === DOCUMENT_RUN_QUEUE_FACTORY &&
      resolveModulePath(relativePath, namespace) === DOCUMENT_RUN_QUEUE_FILE
    );
  });
  if (constructions.length === 0 && factoryCalls.length === 0) {
    return undefined;
  }
  const queueNameArguments: (Expression | null)[] = [
    ...constructions.map((construction) => {
      const first = construction.arguments.at(0);
      return first === undefined || first.type === "SpreadElement"
        ? null
        : first;
    }),
    ...factoryCalls.map((call) => {
      // The queue's `jobs`, from `createDocumentRunJobs({ name })`: inline or
      // a local constant.
      const jobs = optionValue(call, "jobs");
      if (jobs === null) {
        return null;
      }
      const jobsCall =
        jobs.type === "Identifier"
          ? (declarationInitializer(file, jobs.name) ?? null)
          : jobs;
      const unwrapped = jobsCall === null ? null : unwrap(jobsCall);
      return unwrapped?.type === "CallExpression"
        ? optionValue(unwrapped, "name")
        : null;
    }),
  ];
  const queues = new Set<string>();
  for (const argument of queueNameArguments) {
    const names =
      argument === null
        ? null
        : resolveStrings(argument, { relativePath, file, readFile, depth: 0 });
    if (names === null) {
      return null;
    }
    for (const name of names) {
      queues.add(name);
    }
  }
  return [...queues].toSorted();
};

const dynamicBullMqImportReachesWorker = (
  call: CallExpression | ImportExpression,
): boolean => {
  const specifier =
    call.type === "ImportExpression" ? call.source : call.arguments.at(0);
  if (
    (call.type === "CallExpression" &&
      !(call.callee.type === "Identifier" && call.callee.name === "require")) ||
    specifier?.type !== "Literal" ||
    typeof specifier.value !== "string" ||
    !(specifier.value === "bullmq" || specifier.value.startsWith("bullmq/"))
  ) {
    return false;
  }
  let parent = parents.get(call);
  while (
    parent &&
    [
      "AwaitExpression",
      "ParenthesizedExpression",
      "TSAsExpression",
      "TSSatisfiesExpression",
    ].includes(parent.type)
  ) {
    parent = parents.get(parent);
  }
  const member = accessedMemberName(parent);
  if (member !== null && member !== "Worker") {
    return false;
  }
  if (
    parent?.type === "VariableDeclarator" &&
    parent.id.type === "ObjectPattern"
  ) {
    return !parent.id.properties.every((element) => {
      if (element.type !== "Property") {
        return false;
      }
      const name = staticPropertyName(element);
      return name !== undefined && name !== "Worker";
    });
  }
  return true;
};
const rawWorkerImports = (relativePath: string, source: string): string[] => {
  if (relativePath === WORKER_CONSTRUCTOR_FILE || !source.includes("bullmq")) {
    return [];
  }
  const file = parseSource(relativePath, source);
  const violations: string[] = [];
  for (const statement of file.body) {
    if (
      statement.type !== "ImportDeclaration" &&
      statement.type !== "ExportNamedDeclaration" &&
      statement.type !== "ExportAllDeclaration"
    ) {
      continue;
    }
    const moduleName = statement.source?.value;
    if (
      moduleName === undefined ||
      !(moduleName === "bullmq" || moduleName.startsWith("bullmq/"))
    ) {
      continue;
    }
    let reachesWorker = statement.type === "ExportAllDeclaration";
    if (statement.type === "ImportDeclaration") {
      reachesWorker = statement.specifiers.some(
        (specifier) =>
          specifier.type === "ImportNamespaceSpecifier" ||
          (specifier.type === "ImportSpecifier" &&
            (specifier.imported.type === "Identifier"
              ? specifier.imported.name
              : specifier.imported.value) === "Worker"),
      );
    } else if (statement.type === "ExportNamedDeclaration") {
      reachesWorker = statement.specifiers.some(
        (specifier) =>
          (specifier.local.type === "Identifier"
            ? specifier.local.name
            : specifier.local.value) === "Worker",
      );
    }
    if (reachesWorker) {
      violations.push(
        `BullMQ Worker imports use ${WORKER_CONSTRUCTOR_FILE}: ${relativePath}`,
      );
    }
  }
  walk(file, (call) => {
    if (
      (call.type === "CallExpression" || call.type === "ImportExpression") &&
      dynamicBullMqImportReachesWorker(call)
    ) {
      violations.push(
        `BullMQ Worker imports use ${WORKER_CONSTRUCTOR_FILE}: ${relativePath}`,
      );
    }
  });
  return violations;
};

const revocationGap = (
  entry: QueueAuthorityEntry,
  readFile: AuditInput["readFile"],
): string | null => {
  if (entry.revocationTest === undefined) {
    return REASONS.revocationTest;
  }
  if (!entry.revocationTest.endsWith(REVOCATION_TEST_SUFFIX)) {
    return `revocationTest ${entry.revocationTest} is not an integration test (*${REVOCATION_TEST_SUFFIX}).`;
  }
  const source = readFile(entry.revocationTest);
  if (source === null) {
    return `revocationTest ${entry.revocationTest} does not exist.`;
  }
  const active = activeTestTitles(source);
  const missing = MEMBER_RUN_REVOCATION_CASES.filter(
    (title) => !active.has(title),
  );
  return missing.length === 0
    ? null
    : `${entry.revocationTest} lacks: ${missing.join("; ")}.`;
};

const auditQueueAuthority = (input: AuditInput): Audit => {
  const errors: string[] = [];
  auditRegistry(input, errors);
  const onActor = new Set(input.memberRunQueues.map(({ queue }) => queue));
  const members: Member[] = [];
  for (const [queue, entry] of Object.entries(input.registry)) {
    if (entry.authority !== "member-run") {
      continue;
    }
    const usesActor =
      onActor.has(queue) && callsRunActor(input.readFile(entry.worker) ?? "");
    if (!usesActor) {
      members.push({ key: `${queue}::run-actor`, reason: REASONS.runActor });
    }
    for (const file of [entry.worker, ...(entry.executors ?? [])]) {
      if (input.pinnedAllowed.has(file)) {
        members.push({
          key: `${queue}::pinned-handles::${file}`,
          reason: REASONS.pinnedHandles,
        });
      }
    }
    const gap = revocationGap(entry, input.readFile);
    if (gap !== null) {
      members.push({ key: `${queue}::revocation-test`, reason: gap });
    }
  }
  members.sort((left, right) => compareCodeUnit(left.key, right.key));
  return { errors, members };
};

/** Keys of the object literal assigned to `name` in `source`. */
const objectKeys = (source: string, name: string): string[] | null => {
  const file = parseSource("host.ts", source);
  for (const entry of file.body) {
    const statement =
      entry.type === "ExportNamedDeclaration" && entry.declaration
        ? entry.declaration
        : entry;
    if (statement.type !== "VariableDeclaration") {
      continue;
    }
    for (const declaration of statement.declarations) {
      if (
        declaration.id.type === "Identifier" &&
        declaration.id.name === name &&
        declaration.init !== null
      ) {
        const value = unwrap(declaration.init);
        if (value.type !== "ObjectExpression") {
          return null;
        }
        return value.properties.flatMap((property) => {
          const key =
            isPropertyAssignment(property) &&
            !property.computed &&
            propertyName(property.key);
          return typeof key === "string" ? [key] : [];
        });
      }
    }
  }
  return null;
};

type RegisteredTask = { name: string; module: string };

/** Value imports of `file` resolved to repository-relative modules. */
const namedImports = (
  file: Program,
  relativePath: string,
): Map<string, string> => {
  const imports = new Map<string, string>();
  for (const [local, binding] of importBindings(file)) {
    const module = resolveModulePath(relativePath, binding.module);
    if (module !== null) {
      imports.set(local, module);
    }
  }
  return imports;
};

/** The string literal `source` assigns to the constant `name`. */
const constantString = (source: string, name: string): string | null => {
  const initializer = declarationInitializer(
    parseSource("task.ts", source),
    name,
  );
  const value = initializer === undefined ? undefined : unwrap(initializer);
  return literalString(value) ?? null;
};

/** Whether `source` calls the `resolver` it imports. */
const callsImported = (source: string, resolver: string): boolean => {
  const file = parseSource("run-actor.ts", source);
  const locals = new Set(
    [...importBindings(file)]
      .filter(([, binding]) => binding.imported === resolver)
      .map(([local]) => local),
  );
  return findNodes(file, "CallExpression").some(
    (call) => call.callee.type === "Identifier" && locals.has(call.callee.name),
  );
};

/** Whether the module at `from` calls a function it imports from `target`. */
const callsInto = (from: string, source: string, target: string): boolean => {
  const file = parseSource(from, source);
  const imports = namedImports(file, from);
  return findNodes(file, "CallExpression").some(
    (call) =>
      call.callee.type === "Identifier" &&
      imports.get(call.callee.name) === target,
  );
};

/** Object literals of the registry's task tables. */
const registryTables = (file: Program): ObjectExpression[] => {
  const tables: ObjectExpression[] = [];
  const collect = (root: Node) => {
    walk(root, (node) => {
      if (node.type === "ObjectExpression") {
        tables.push(node);
        return "skip-children";
      }
      return undefined;
    });
  };
  for (const entry of file.body) {
    const statement =
      entry.type === "ExportNamedDeclaration" && entry.declaration
        ? entry.declaration
        : entry;
    if (statement.type !== "VariableDeclaration") {
      continue;
    }
    for (const declaration of statement.declarations) {
      if (
        declaration.id.type === "Identifier" &&
        SCHEDULER_REGISTRY_TABLES.includes(declaration.id.name) &&
        declaration.init !== null
      ) {
        collect(declaration.init);
      }
    }
  }
  return tables;
};

/** The identifier a value names: `task` or `createTask()`. */
const valueIdentifier = (value: Expression): string | null => {
  const inner = unwrap(value);
  if (inner.type === "Identifier") {
    return inner.name;
  }
  return inner.type === "CallExpression" && inner.callee.type === "Identifier"
    ? inner.callee.name
    : null;
};

type FunctionLike =
  | ArrowFunctionExpression
  | (SyntaxFunction & { type: "FunctionDeclaration" | "FunctionExpression" });
const isFunctionLike = (node: Node): node is FunctionLike =>
  node.type === "ArrowFunctionExpression" ||
  node.type === "FunctionExpression" ||
  node.type === "FunctionDeclaration";
const enclosingFunction = (node: Node): FunctionLike | undefined => {
  let parent = parents.get(node);
  while (parent) {
    if (isFunctionLike(parent)) {
      return parent;
    }
    parent = parents.get(parent);
  }
  return undefined;
};
const functionName = (fn: FunctionLike): string | null => {
  if (fn.type === "FunctionDeclaration") {
    return fn.id?.name ?? null;
  }
  const parent = parents.get(fn);
  return parent?.type === "VariableDeclarator" &&
    parent.id.type === "Identifier"
    ? parent.id.name
    : null;
};
const parameterIndex = (fn: FunctionLike | undefined, name: string): number =>
  fn === undefined
    ? -1
    : fn.params.findIndex(
        (parameter) =>
          parameter.type === "Identifier" && parameter.name === name,
      );

/** Whether a parameter of a function around `node` binds `name`, in any form. */
const isParameterName = (node: Node, name: string): boolean => {
  let fn = enclosingFunction(node);
  while (fn !== undefined) {
    const binds = fn.params.some((parameter) =>
      findNodes(parameter, "Identifier").some(
        (identifier) => identifier.name === name,
      ),
    );
    if (binds) {
      return true;
    }
    fn = enclosingFunction(fn);
  }
  return false;
};

const declaresAtTopLevel = (file: Program, name: string): boolean =>
  file.body.some((entry) => {
    const statement =
      entry.type === "ExportNamedDeclaration" && entry.declaration
        ? entry.declaration
        : entry;
    if (statement.type === "FunctionDeclaration") {
      return statement.id?.name === name;
    }
    return (
      statement.type === "VariableDeclaration" &&
      statement.declarations.some(
        ({ id }) => id.type === "Identifier" && id.name === name,
      )
    );
  });

type InjectedTask = { type: "injected"; parameter: string; name: string };

/**
 * What a registry value stands for: a task of a module (its import's, or the
 * registry's own for one declared there); a task `name` of the object the
 * registry receives as `parameter`; or neither, which is an error.
 */
type RegistryValue =
  { type: "module"; module: string } | InjectedTask | { type: "unresolvable" };

const readRegistryValue = (
  value: Expression,
  registry: { file: Program; imports: Map<string, string>; path: string },
): RegistryValue => {
  const inner = unwrap(value);
  if (
    inner.type === "MemberExpression" &&
    !inner.computed &&
    inner.object.type === "Identifier" &&
    inner.property.type === "Identifier" &&
    isParameterName(inner, inner.object.name)
  ) {
    return {
      type: "injected",
      parameter: inner.object.name,
      name: inner.property.name,
    };
  }
  const name = valueIdentifier(inner);
  if (name === null || isParameterName(inner, name)) {
    return { type: "unresolvable" };
  }
  const imported = registry.imports.get(name);
  if (imported !== undefined) {
    return { type: "module", module: imported };
  }
  return declaresAtTopLevel(registry.file, name)
    ? { type: "module", module: registry.path }
    : { type: "unresolvable" };
};

/**
 * The value an object literal gives `name`. `null` unless every property is
 * written out under a plain name and exactly one is `name`: a spread or a
 * computed key may set it too.
 */
const literalProperty = (
  argument: Node | undefined,
  name: string,
): Expression | null => {
  if (argument?.type !== "ObjectExpression") {
    return null;
  }
  const values: Expression[] = [];
  for (const property of argument.properties) {
    if (property.type !== "Property" || property.computed) {
      return null;
    }
    if (propertyName(property.key) !== name) {
      continue;
    }
    if (property.method || property.kind !== "init") {
      return null;
    }
    values.push(property.value);
  }
  const [only, ...rest] = values;
  return rest.length === 0 ? (only ?? null) : null;
};

/**
 * The module implementing a task the registry receives in the object its table
 * function around `property` takes: follow the registry factory that forwards
 * the object to the boot file's call of it, and take the module the boot file
 * imports the object's property from. `null` unless every boot call resolves
 * to the same single module.
 */
const injectedTaskModule = (
  property: ObjectProperty,
  { name, parameter }: InjectedTask,
  registry: { file: Program; path: string },
  readFile: AuditInput["readFile"],
): string | null => {
  const table = enclosingFunction(property);
  const tableName = table === undefined ? null : functionName(table);
  const position = parameterIndex(table, parameter);
  if (tableName === null || position < 0) {
    return null;
  }
  /** Where each factory takes the object; -1 for one that builds its own. */
  const factories = new Map<string, number>();
  for (const call of findNodes(registry.file, "CallExpression")) {
    if (call.callee.type !== "Identifier" || call.callee.name !== tableName) {
      continue;
    }
    const caller = enclosingFunction(call);
    const callerName = caller === undefined ? null : functionName(caller);
    if (callerName === null) {
      continue;
    }
    const argument = call.arguments[position];
    const forwarded =
      argument?.type === "Identifier"
        ? parameterIndex(caller, argument.name)
        : -1;
    const known = factories.get(callerName);
    factories.set(
      callerName,
      known === undefined || known === forwarded ? forwarded : -1,
    );
  }
  const bootSource = readFile(SCHEDULER_BOOT_FILE);
  if (bootSource === null) {
    return null;
  }
  const boot = parseSource(SCHEDULER_BOOT_FILE, bootSource);
  const bootImports = namedImports(boot, SCHEDULER_BOOT_FILE);
  const bindings = importBindings(boot);
  const modules = new Set<string>();
  for (const call of findNodes(boot, "CallExpression")) {
    if (
      call.callee.type !== "Identifier" ||
      bootImports.get(call.callee.name) !== registry.path
    ) {
      continue;
    }
    const imported = bindings.get(call.callee.name)?.imported;
    const forwarded =
      imported === undefined ? undefined : factories.get(imported);
    if (forwarded === undefined) {
      continue;
    }
    // An argument after a spread is not the one at its position.
    const spreads = call.arguments.some(({ type }) => type === "SpreadElement");
    const value =
      forwarded < 0 || spreads
        ? null
        : literalProperty(call.arguments[forwarded], name);
    const supplied = value === null ? null : valueIdentifier(value);
    const module =
      supplied === null || isParameterName(call, supplied)
        ? undefined
        : bootImports.get(supplied);
    if (module === undefined) {
      return null;
    }
    modules.add(module);
  }
  const [only, ...rest] = modules;
  return rest.length === 0 ? (only ?? null) : null;
};

/**
 * Every task the scheduler registry runs, with the module that implements it:
 * the module the task's value is imported from; for a task the registry
 * receives at boot, the module the boot file imports it from; for one the
 * registry declares, the registry itself. Any other value is an error.
 */
const registeredTasks = (
  registryFile: string,
  readFile: AuditInput["readFile"],
): { tasks: RegisteredTask[]; errors: string[] } => {
  const source = readFile(registryFile);
  if (source === null) {
    return {
      tasks: [],
      errors: [`Scheduler registry missing: ${registryFile}`],
    };
  }
  const file = parseSource(registryFile, source);
  const imports = namedImports(file, registryFile);
  const tasks: RegisteredTask[] = [];
  const errors: string[] = [];
  for (const table of registryTables(file)) {
    for (const property of table.properties) {
      if (!isPropertyAssignment(property)) {
        continue;
      }
      const literal = property.computed ? null : propertyName(property.key);
      const keyConstant =
        property.computed && property.key.type === "Identifier"
          ? property.key.name
          : null;
      const keyModule =
        keyConstant === null ? registryFile : imports.get(keyConstant);
      const name =
        literal ??
        (keyConstant === null || keyModule === undefined
          ? null
          : constantString(readFile(keyModule) ?? "", keyConstant));
      if (name === null || keyModule === undefined) {
        errors.push(
          `Scheduler registry key not resolvable to a task name: ${sourceTexts.get(property.key) ?? panic("Parsed property must have source text")}`,
        );
        continue;
      }
      const entry = unwrap(property.value);
      const task =
        entry.type === "ObjectExpression"
          ? literalProperty(entry, "task")
          : entry;
      const value: RegistryValue =
        task === null
          ? { type: "unresolvable" }
          : readRegistryValue(task, { file, imports, path: registryFile });
      if (value.type === "unresolvable") {
        errors.push(
          `Scheduler registry task not resolvable to one module: ${name}`,
        );
        continue;
      }
      if (value.type === "module") {
        tasks.push({ name, module: value.module });
        continue;
      }
      const injected = injectedTaskModule(
        property,
        value,
        { file, path: registryFile },
        readFile,
      );
      if (injected === null) {
        errors.push(
          `Scheduler task supplied at boot not traceable to one module: ${name} (${value.parameter}.${value.name} from ${SCHEDULER_BOOT_FILE})`,
        );
        continue;
      }
      tasks.push({ name, module: injected });
    }
  }
  return { tasks, errors };
};

type TaskAuditInput = {
  tasks: readonly RegisteredTask[];
  registry: Readonly<Record<string, SchedulerTaskAuthorityEntry>>;
  pinnedAllowed: ReadonlySet<string>;
  readFile: AuditInput["readFile"];
};

const auditSchedulerTaskAuthority = (input: TaskAuditInput): Audit => {
  const errors: string[] = [];
  const members: Member[] = [];
  const registered = new Map(
    input.tasks.map(({ name, module }) => [name, module]),
  );
  for (const { name } of input.tasks) {
    if (!(name in input.registry)) {
      errors.push(`Scheduler task without an authority row: ${name}`);
    }
  }
  for (const [name, entry] of Object.entries(input.registry)) {
    const runs = registered.get(name);
    if (runs === undefined) {
      errors.push(
        `Authority row for a task the scheduler registry lacks: ${name}`,
      );
    } else if (runs !== entry.module) {
      errors.push(
        `Declared module is not the one the registry runs: ${name} -> ${entry.module} (registry runs ${runs})`,
      );
    }
    if (entry.reason.trim() === "") {
      errors.push(`Authority row without a reason: ${name}`);
    }
    if (entry.authority === "unclassified") {
      members.push({ key: `task:${name}::unclassified`, reason: entry.reason });
      continue;
    }
    if (entry.authority !== "member-run") {
      continue;
    }
    if (entry.runActor === null) {
      members.push({
        key: `task:${name}::run-actor`,
        reason: REASONS.taskRunActor,
      });
    } else if (
      entry.runActor.module !== entry.module &&
      !callsInto(
        entry.module,
        input.readFile(entry.module) ?? "",
        entry.runActor.module,
      )
    ) {
      errors.push(
        `Declared run actor is off the task's call path: ${name} -> ${entry.module} calls nothing from ${entry.runActor.module}`,
      );
    } else if (
      !callsImported(
        input.readFile(entry.runActor.module) ?? "",
        entry.runActor.resolver,
      )
    ) {
      errors.push(
        `Declared run actor not found: ${name} -> ${entry.runActor.module} does not call ${entry.runActor.resolver}`,
      );
    }
    if (input.pinnedAllowed.has(entry.module)) {
      members.push({
        key: `task:${name}::pinned-handles::${entry.module}`,
        reason: REASONS.taskPinnedHandles,
      });
    }
  }
  return { errors, members };
};

const isProductionSource = (relativePath: string): boolean =>
  !/\.(test|type-test)\.[cm]?[jt]sx?$/u.test(relativePath) &&
  !/(^|\/)(__fixtures__|__tests__|test-fixtures|tests|node_modules|dist)\//u.test(
    relativePath,
  );

const readRepoFile = (relativePath: string): string | null => {
  const absolute = path.join(ROOT, relativePath);
  return existsSync(absolute) ? readFileSync(absolute, "utf-8") : null;
};

const treeInput = () => {
  const hostQueues = objectKeys(
    readRepoFile(HOST_TABLE_FILE) ?? "",
    HOST_TABLE_NAME,
  );
  if (hostQueues === null) {
    return panic(`${HOST_TABLE_NAME} not found in ${HOST_TABLE_FILE}`);
  }
  const workerQueues = new Map<string, readonly string[] | null>();
  const workerOwnershipErrors: string[] = [];
  const sources = workingTreePaths(ROOT, {
    pathspecs: ["apps", "packages", "scripts"],
  });
  for (const file of sources
    .filter((filename) => /\.[cm]?[jt]sx?$/u.test(filename))
    .filter(isProductionSource)
    .toSorted()) {
    const source = readRepoFile(file) ?? "";
    pushEach(workerOwnershipErrors, rawWorkerImports(file, source));
    const queues = workerQueueNames(file, source, readRepoFile);
    if (queues !== undefined) {
      workerQueues.set(file, queues);
    }
  }
  const pinnedRow = OWNERSHIP.find(({ id }) => id === PINNED_HANDLES_ROW);
  if (pinnedRow?.enforcement.kind !== "import") {
    return panic(`ownership row ${PINNED_HANDLES_ROW} is not an import row`);
  }
  return {
    hostQueues,
    registry: QUEUE_AUTHORITY,
    memberRunQueues: MEMBER_RUN_QUEUES,
    workerQueues,
    workerOwnershipErrors,
    pinnedAllowed: new Set(
      pinnedRow.enforcement.allowed.map(({ path: file }) => file),
    ),
    readFile: readRepoFile,
  } satisfies AuditInput & { workerOwnershipErrors: string[] };
};

type AuthorityCheck = {
  gapLabel: string;
  audit: Audit;
};

/** Queues and scheduler tasks of the working tree. */
const treeChecks = (): AuthorityCheck[] => {
  const queueInput = treeInput();
  const registry = registeredTasks(SCHEDULER_REGISTRY_FILE, readRepoFile);
  const tasks = auditSchedulerTaskAuthority({
    tasks: registry.tasks,
    registry: SCHEDULER_TASK_AUTHORITY,
    pinnedAllowed: queueInput.pinnedAllowed,
    readFile: readRepoFile,
  });
  const queueAudit = auditQueueAuthority(queueInput);
  return [
    {
      gapLabel:
        "Member-run gap (build the run with createRootRunActor and test revocation)",
      audit: {
        members: queueAudit.members,
        errors: [...queueInput.workerOwnershipErrors, ...queueAudit.errors],
      },
    },
    {
      gapLabel:
        "Scheduler task gap (classify the task; a member-run task settles its member's access each run)",
      audit: {
        errors: [...registry.errors, ...tasks.errors],
        members: tasks.members.toSorted((left, right) =>
          compareCodeUnit(left.key, right.key),
        ),
      },
    },
  ];
};

const reportErrors = (errors: readonly string[]): boolean => {
  for (const error of errors) {
    console.error(error);
  }
  return errors.length > 0;
};

const check = (): number => {
  let failed = false;
  for (const { gapLabel, audit } of treeChecks()) {
    const failures = [
      ...audit.errors,
      ...audit.members.map(({ key }) => `${gapLabel}: ${key}`),
    ];
    if (reportErrors(failures)) {
      failed = true;
    }
  }
  if (failed) {
    return 1;
  }
  console.log(
    `Queue authority: ${String(Object.keys(QUEUE_AUTHORITY).length)} queues and ${String(Object.keys(SCHEDULER_TASK_AUTHORITY).length)} scheduler tasks classified, 0 gaps.`,
  );
  return 0;
};

const SELF_TEST_WORKER = `
  import { BullMqWorker as BullWorker } from "@/api/lib/bullmq-queue";
  import { NAMES } from "@/api/lib/names";
  const LOCAL = "local";
  const name = NAMES[kind];
  export const start = () => [
    new BullWorker<Job>(LOCAL, async () => {}),
    new BullWorker<Job>(name, async () => {}),
  ];
`;
const SELF_TEST_NAMES = `
  export const NAMES = { [K.a]: "imported-a", b: "imported-b" } as const;
`;
const SELF_TEST_WEB_WORKER = `
  export const start = () => new Worker(new URL("./w.ts", import.meta.url));
`;
const SELF_TEST_DYNAMIC_WORKER = `
  import { BullMqWorker } from "@/api/lib/bullmq-queue";
  export const start = (queue: string) => new BullMqWorker(queue, async () => {});
`;
const workerOn = (queue: string) =>
  `import { BullMqWorker } from "@/api/lib/bullmq-queue"; new BullMqWorker("${queue}", async () => {});`;
const SELF_TEST_ACTOR = `
  import { ${RUN_ACTOR} as actorFor } from "${RUN_ACTOR_MODULE}";
  const actor = actorFor(data);
`;
const SELF_TEST_ACTOR_TEXT_ONLY = `
  // ${RUN_ACTOR}(data) is planned
  const note = "${RUN_ACTOR}(data)";
  const ${RUN_ACTOR} = (value: unknown) => value;
  ${RUN_ACTOR}(data);
`;
const SELF_TEST_BUN_TEST = 'import { describe, test } from "bun:test";\n';
const revocationCase = (title: string, call = "test") =>
  `${call}("${title}", async () => {});`;
const SELF_TEST_REVOCATION =
  SELF_TEST_BUN_TEST +
  MEMBER_RUN_REVOCATION_CASES.map((title) => revocationCase(title)).join("\n");
const SELF_TEST_INACTIVE_REVOCATIONS = [
  // Titles only in comments and constants.
  `${SELF_TEST_BUN_TEST}// ${MEMBER_RUN_REVOCATION_CASES.join(" ")}\nconst titles = ${JSON.stringify(MEMBER_RUN_REVOCATION_CASES)};`,
  // A skipped case.
  `${SELF_TEST_BUN_TEST}${revocationCase(MEMBER_RUN_REVOCATION_CASES[0])}\n${revocationCase(MEMBER_RUN_REVOCATION_CASES[1], "test.skip")}`,
  // Both cases inside a skipped suite.
  `${SELF_TEST_BUN_TEST}describe.skipIf(true)("s", () => {\n${MEMBER_RUN_REVOCATION_CASES.map((title) => revocationCase(title)).join("\n")}\n});`,
  // A local function named test, not bun:test.
  `const test = (..._args: unknown[]) => undefined;\n${MEMBER_RUN_REVOCATION_CASES.map((title) => revocationCase(title)).join("\n")}`,
];

const SELF_TEST_TASKS = "apps/api/src/lib/scheduler/tasks";
const SELF_TEST_REGISTRY = `
  import { A_TASK, runA } from "@/api/lib/scheduler/tasks/a";
  import { createDispatch } from "@/api/lib/scheduler/dispatch";
  import { REAP_TASK } from "@/api/lib/scheduler/tasks/reap";
  const local = () => {};
  const SCHEDULER_TASKS = {
    [A_TASK]: runA,
    "x.dispatch": createDispatch(),
    "x.noop": local,
  } as const satisfies Record<string, unknown>;
  const schedulerTasks = (composed: Composed, options: Options = {}) => ({
    ...SCHEDULER_TASKS,
    [REAP_TASK]: composed.reap,
    "x.sync": composed.sync,
  });
  const NAMES = Object.keys(schedulerTasks({ reap: local, sync: local }));
  export const createRegistry = (options: Options, supplied: Composed) =>
    new Map(Object.entries(schedulerTasks(supplied, options)));
`;
/** The boot file supplies the reap task from a module other than the one
 *  that names it, and builds one task and hands the other over as it is. */
const SELF_TEST_BOOT = `
  import { createRegistry } from "@/api/lib/scheduler/registry";
  import { createReap } from "@/api/lib/scheduler/tasks/reaper";
  import { sync } from "@/api/lib/scheduler/tasks/syncer";
  startLoop({
    registry: createRegistry({}, { reap: createReap({ run: () => db }), sync }),
  });
`;
const SELF_TEST_BOOT_TASKS = "{ reap: createReap({ run: () => db }), sync }";

const selfTestTypedSchedulerTasks = (
  readFile: AuditInput["readFile"],
  expectedTasks: readonly RegisteredTask[],
): string[] => {
  const failures: string[] = [];
  const typedSource = SELF_TEST_REGISTRY.replace(
    "[A_TASK]: runA,",
    '[A_TASK]: { featureId: "fixture", task: runA },',
  ).replace(
    "[REAP_TASK]: composed.reap,",
    '[REAP_TASK]: { featureId: "fixture", task: composed.reap },',
  );
  const typedReadFile = (file: string) =>
    file === SCHEDULER_REGISTRY_FILE ? typedSource : readFile(file);
  const typed = registeredTasks(SCHEDULER_REGISTRY_FILE, typedReadFile);
  if (
    JSON.stringify(typed) !==
    JSON.stringify({ tasks: expectedTasks, errors: [] })
  ) {
    failures.push(
      `typed task entries must resolve imported and boot tasks: ${JSON.stringify(typed)}`,
    );
  }
  for (const [module, expectedErrors] of [
    [`${SELF_TEST_TASKS}/a.ts`, []],
    [
      "stale.ts",
      [
        `Declared module is not the one the registry runs: a.run -> stale.ts (registry runs ${SELF_TEST_TASKS}/a.ts)`,
      ],
    ],
  ] as const) {
    const audited = auditSchedulerTaskAuthority({
      tasks: typed.tasks.filter(({ name }) => name === "a.run"),
      registry: {
        "a.run": { authority: "org-automation", module, reason: "r" },
      },
      pinnedAllowed: new Set(),
      readFile: typedReadFile,
    });
    if (JSON.stringify(audited.errors) !== JSON.stringify(expectedErrors)) {
      failures.push(
        `typed task authority must match ${module}: ${JSON.stringify(audited.errors)}`,
      );
    }
  }
  for (const initializer of [
    '{ featureId: "fixture" }',
    '{ featureId: "fixture", task: runA.missing }',
    '{ featureId: "fixture", task: missingTask }',
    '{ featureId: "fixture", task: runA, ...rest }',
    "runA.missing",
    "missingTask",
  ]) {
    const invalid = registeredTasks(SCHEDULER_REGISTRY_FILE, (file) =>
      file === SCHEDULER_REGISTRY_FILE
        ? SELF_TEST_REGISTRY.replace(
            "[A_TASK]: runA,",
            () => `[A_TASK]: ${initializer},`,
          )
        : readFile(file),
    );
    if (
      JSON.stringify(invalid.errors) !==
        JSON.stringify([
          "Scheduler registry task not resolvable to one module: a.run",
        ]) ||
      invalid.tasks.some(({ name }) => name === "a.run")
    ) {
      failures.push(
        `entry with a missing or unresolvable task must error: ${initializer}: ${JSON.stringify(invalid)}`,
      );
    }
  }
  return failures;
};

/**
 * A boot task whose supply cannot be traced, or is supplied from two modules,
 * fails instead of falling back to the registry or the module naming it.
 */
const selfTestBootTasks = (readFile: AuditInput["readFile"]): string[] => {
  const failures: string[] = [];
  const bootWith = (tasks: string) =>
    SELF_TEST_BOOT.replace(SELF_TEST_BOOT_TASKS, () => tasks);
  const reap = "a.reap (composed.reap";
  const both = [reap, "x.sync (composed.sync"];
  const secondBoot = `${SELF_TEST_BOOT}
import { otherReap } from "@/api/lib/scheduler/tasks/other";
createRegistry({}, { reap: otherReap, sync });`;
  for (const [label, boot, untraced] of [
    ["no boot file", null, both],
    ["no boot call", "export {};", both],
    ["two supplying modules", secondBoot, [reap]],
    ["a spread", bootWith("{ reap: createReap(db), sync, ...rest }"), both],
    ["a computed key", bootWith("{ reap: createReap(db), [k]: sync }"), both],
    ["a missing property", bootWith("{ sync }"), [reap]],
    [
      "a repeated property",
      bootWith("{ reap: sync, reap: sync, sync }"),
      [reap],
    ],
    ["no object literal", bootWith("tasks"), both],
    ["a spread argument", bootWith("...tasks"), both],
    ["a method", bootWith("{ reap() {}, sync }"), [reap]],
    ["an inline function", bootWith("{ reap: () => {}, sync }"), [reap]],
    ["a member of an import", bootWith("{ reap: sync.reap, sync }"), [reap]],
    ["a local name", bootWith("{ reap: localReap, sync }"), [reap]],
    [
      "one untraceable call of two",
      `${SELF_TEST_BOOT}\ncreateRegistry({}, tasks);`,
      both,
    ],
  ] as const) {
    const { errors } = registeredTasks(SCHEDULER_REGISTRY_FILE, (file) =>
      file === SCHEDULER_BOOT_FILE ? boot : readFile(file),
    );
    const expected = untraced.map(
      (task) =>
        `Scheduler task supplied at boot not traceable to one module: ${task} from ${SCHEDULER_BOOT_FILE})`,
    );
    if (JSON.stringify(errors) !== JSON.stringify(expected)) {
      failures.push(
        `${label}: boot task must fail as untraceable; got ${JSON.stringify(errors)}`,
      );
    }
  }
  const unresolvable =
    "Scheduler registry task not resolvable to one module: a.reap";
  const untraceable = `Scheduler task supplied at boot not traceable to one module: ${reap} from ${SCHEDULER_BOOT_FILE})`;
  const table = "(composed: Composed, options: Options = {}) => ({";
  const forwarding = "schedulerTasks(supplied, options)";
  for (const [label, from, to, expected] of [
    ["a positional task", "composed.reap", "composed", unresolvable],
    ["a computed member", "composed.reap", 'composed["reap"]', unresolvable],
    ["a called member", "composed.reap", "composed.reap()", unresolvable],
    ["a deeper member", "composed.reap", "composed.a.reap", unresolvable],
    [
      "a destructured parameter",
      table,
      "({ reap, ...composed }: Composed) => ({",
      untraceable,
    ],
    [
      "a parameter named as an import",
      `${table}
    ...SCHEDULER_TASKS,
    [REAP_TASK]: composed.reap,`,
      `(composed: Composed, runA: unknown) => ({
    ...SCHEDULER_TASKS,
    [REAP_TASK]: runA,`,
      unresolvable,
    ],
    [
      "a factory that builds the object",
      forwarding,
      "schedulerTasks({ ...supplied }, options)",
      untraceable,
    ],
  ] as const) {
    const { errors, tasks } = registeredTasks(
      SCHEDULER_REGISTRY_FILE,
      (file) =>
        file === SCHEDULER_REGISTRY_FILE
          ? SELF_TEST_REGISTRY.replace(from, () => to)
          : readFile(file),
    );
    if (
      !errors.includes(expected) ||
      tasks.some(({ name }) => name === "a.reap")
    ) {
      failures.push(
        `${label}: registry task must fail; got ${JSON.stringify({ errors, tasks })}`,
      );
    }
  }
  return failures;
};

const selfTestSchedulerTasks = (): string[] => {
  const failures: string[] = [];
  const files: Record<string, string> = {
    [SCHEDULER_REGISTRY_FILE]: SELF_TEST_REGISTRY,
    [`${SELF_TEST_TASKS}/a.ts`]: 'export const A_TASK =\n  "a.run" as const;',
    [`${SELF_TEST_TASKS}/reap.ts`]:
      'export const REAP_TASK = "a.reap" as const;',
    [SCHEDULER_BOOT_FILE]: SELF_TEST_BOOT,
    // The task module calls into the module that settles its member.
    "m.ts":
      'import { settleRun } from "./actor";\nimport { decoyRun } from "./decoy";\nawait settleRun();\ndecoyRun();',
    "detached.ts": "export const run = () => undefined;",
    // Importing without calling is not a call path.
    "imported-only.ts":
      'import { settleRun } from "./actor";\nexport const keep = settleRun;',
    "actor.ts": `import { ${MEMBER_RUN_ACTOR_RESOLVERS[1]} as settle } from "@/api/lib/auth";\nawait settle(data);`,
    // Mentions in a comment or a string, and a local function of the same
    // name, are not a call to the imported resolver.
    "decoy.ts": `// ${MEMBER_RUN_ACTOR_RESOLVERS[1]}(data)\nconst note = "${MEMBER_RUN_ACTOR_RESOLVERS[1]}(data)";\nconst ${MEMBER_RUN_ACTOR_RESOLVERS[1]} = (value: unknown) => value;\n${MEMBER_RUN_ACTOR_RESOLVERS[1]}(data);`,
  };
  const readFile = (file: string) => files[file] ?? null;
  const resolved = registeredTasks(SCHEDULER_REGISTRY_FILE, readFile);
  const expectedTasks = [
    { name: "a.run", module: `${SELF_TEST_TASKS}/a.ts` },
    { name: "x.dispatch", module: "apps/api/src/lib/scheduler/dispatch.ts" },
    { name: "x.noop", module: SCHEDULER_REGISTRY_FILE },
    { name: "a.reap", module: `${SELF_TEST_TASKS}/reaper.ts` },
    { name: "x.sync", module: `${SELF_TEST_TASKS}/syncer.ts` },
  ];
  if (
    JSON.stringify(resolved) !==
    JSON.stringify({ tasks: expectedTasks, errors: [] })
  ) {
    failures.push(
      `registry tasks must resolve to ${JSON.stringify(expectedTasks)}; got ${JSON.stringify(resolved)}`,
    );
  }
  pushEach(failures, selfTestBootTasks(readFile));
  pushEach(failures, selfTestTypedSchedulerTasks(readFile, expectedTasks));
  const task = (name: string, module = "m.ts") => ({ name, module });
  const automation = (module = "m.ts", reason = "r") =>
    ({ authority: "org-automation", module, reason }) as const;
  const audit = auditSchedulerTaskAuthority({
    tasks: [
      task("on-actor"),
      task("no-actor", "pinned.ts"),
      task("lost-actor"),
      task("decoy-actor"),
      task("detached-actor", "detached.ts"),
      task("imported-actor", "imported-only.ts"),
      task("org"),
      task("open"),
      task("moved", "real.ts"),
      task("missing"),
      task("blank"),
    ],
    registry: {
      "on-actor": {
        authority: "member-run",
        module: "m.ts",
        reason: "r",
        runActor: {
          module: "actor.ts",
          resolver: MEMBER_RUN_ACTOR_RESOLVERS[1],
        },
      },
      "no-actor": {
        authority: "member-run",
        module: "pinned.ts",
        reason: "r",
        runActor: null,
      },
      "lost-actor": {
        authority: "member-run",
        module: "m.ts",
        reason: "r",
        runActor: { module: "m.ts", resolver: MEMBER_RUN_ACTOR_RESOLVERS[0] },
      },
      "decoy-actor": {
        authority: "member-run",
        module: "m.ts",
        reason: "r",
        runActor: {
          module: "decoy.ts",
          resolver: MEMBER_RUN_ACTOR_RESOLVERS[1],
        },
      },
      "detached-actor": {
        authority: "member-run",
        module: "detached.ts",
        reason: "r",
        runActor: {
          module: "actor.ts",
          resolver: MEMBER_RUN_ACTOR_RESOLVERS[1],
        },
      },
      "imported-actor": {
        authority: "member-run",
        module: "imported-only.ts",
        reason: "r",
        runActor: {
          module: "actor.ts",
          resolver: MEMBER_RUN_ACTOR_RESOLVERS[1],
        },
      },
      org: automation(),
      open: { authority: "unclassified", module: "m.ts", reason: "why" },
      moved: automation("stale.ts"),
      blank: automation("m.ts", " "),
      ghost: automation(),
    },
    pinnedAllowed: new Set(["pinned.ts"]),
    readFile,
  });
  const expectedErrors = [
    "Scheduler task without an authority row: missing",
    `Declared run actor not found: lost-actor -> m.ts does not call ${MEMBER_RUN_ACTOR_RESOLVERS[0]}`,
    `Declared run actor not found: decoy-actor -> decoy.ts does not call ${MEMBER_RUN_ACTOR_RESOLVERS[1]}`,
    "Declared run actor is off the task's call path: detached-actor -> detached.ts calls nothing from actor.ts",
    "Declared run actor is off the task's call path: imported-actor -> imported-only.ts calls nothing from actor.ts",
    "Declared module is not the one the registry runs: moved -> stale.ts (registry runs real.ts)",
    "Authority row without a reason: blank",
    "Authority row for a task the scheduler registry lacks: ghost",
  ];
  const expectedMembers = [
    "task:no-actor::run-actor",
    "task:no-actor::pinned-handles::pinned.ts",
    "task:open::unclassified",
  ];
  if (JSON.stringify(audit.errors) !== JSON.stringify(expectedErrors)) {
    failures.push(
      `task errors must be exactly ${JSON.stringify(expectedErrors)}; got ${JSON.stringify(audit.errors)}`,
    );
  }
  const memberKeys = audit.members.map(({ key }) => key);
  if (JSON.stringify(memberKeys) !== JSON.stringify(expectedMembers)) {
    failures.push(
      `task members must be exactly ${JSON.stringify(expectedMembers)}; got ${JSON.stringify(memberKeys)}`,
    );
  }
  if (
    audit.members.find(({ key }) => key === "task:open::unclassified")
      ?.reason !== "why"
  ) {
    failures.push("an unclassified task must carry its row's reason");
  }
  return failures;
};

const selfTestWorkerConstructors = (): string[] => {
  const failures: string[] = [];
  const resolved = workerQueueNames(
    "apps/api/src/lib/w.ts",
    SELF_TEST_WORKER,
    (file) => (file === "apps/api/src/lib/names.ts" ? SELF_TEST_NAMES : null),
  );
  if (
    JSON.stringify(resolved) !==
    JSON.stringify(["imported-a", "imported-b", "local"])
  ) {
    failures.push(
      `aliased Worker queue names must resolve through constants and imports; got ${JSON.stringify(resolved)}`,
    );
  }
  if (
    workerQueueNames("w.ts", SELF_TEST_WEB_WORKER, () => null) !== undefined
  ) {
    failures.push("a web Worker must not count as a BullMQ worker");
  }
  if (workerQueueNames("w.ts", SELF_TEST_DYNAMIC_WORKER, () => null) !== null) {
    failures.push("a Worker on a runtime queue name must not resolve");
  }
  for (const source of [
    'import * as queues from "@/api/lib/bullmq-queue"; new queues.BullMqWorker("q", async () => {});',
    'import * as queues from "./bullmq-queue.ts"; new queues["BullMqWorker"]("q", async () => {});',
    'import { BullMqWorker as OwnedWorker } from "./bullmq-queue"; const Alias = OwnedWorker; new Alias("q", async () => {});',
  ]) {
    const names = workerQueueNames("apps/api/src/lib/w.ts", source, () => null);
    if (JSON.stringify(names) !== JSON.stringify(["q"])) {
      failures.push(
        `owned constructor aliases and namespaces must be enumerated; got ${JSON.stringify(names)}`,
      );
    }
  }
  for (const source of [
    'import { Worker } from "bullmq"; new Worker("q", async () => {});',
    'import { Worker as RawWorker } from "bullmq"; const Alias = RawWorker; new Alias("q", async () => {});',
    'import * as queues from "bullmq"; new queues.Worker("q", async () => {});',
    'import type { Worker } from "bullmq";',
    'export { Worker as RawWorker } from "bullmq";',
    'export * from "bullmq";',
    'const { Worker: RawWorker } = await import("bullmq"); new RawWorker("q", async () => {});',
    'const queues = await import("bullmq"); new queues.Worker("q", async () => {});',
    'const { Worker: RawWorker } = require("bullmq"); new RawWorker("q", async () => {});',
    'const key = "Worker"; const { [key]: RawWorker } = await import("bullmq");',
  ]) {
    const errors = rawWorkerImports("apps/api/src/lib/w.ts", source);
    if (errors.length !== 1) {
      failures.push(
        `raw worker imports must be confined to the constructor owner; got ${JSON.stringify(errors)}`,
      );
    }
    if (rawWorkerImports(WORKER_CONSTRUCTOR_FILE, source).length !== 0) {
      failures.push("the constructor owner must be admitted");
    }
  }
  for (const source of [
    'import { Queue, type Job } from "bullmq";',
    'const { Queue } = await import("bullmq");',
    'const Queue = (await import("bullmq")).Queue;',
    'const { Queue } = require("bullmq");',
  ]) {
    if (rawWorkerImports("apps/api/src/lib/w.ts", source).length !== 0) {
      failures.push("other BullMQ exports must remain available");
    }
  }
  const factoryQueues = workerQueueNames(
    "apps/api/src/lib/runs/run-queue.ts",
    'import { createDocumentRunJobs, createDocumentRunQueue } from "@/api/lib/queue/document-run-queue"; const name = "runs"; const JOBS = createDocumentRunJobs({ name, jobName: "run" }); const readQueuedPage = read; export const runs = createDocumentRunQueue({ jobs: JOBS, readQueuedPage });',
    () => null,
  );
  if (JSON.stringify(factoryQueues) !== JSON.stringify(["runs"])) {
    failures.push(
      `a createDocumentRunQueue call must count as its module's Worker; got ${JSON.stringify(factoryQueues)}`,
    );
  }
  if (
    workerQueueNames(
      "apps/api/src/lib/runs/run-queue.ts",
      'import { createDocumentRunQueue } from "@/api/lib/queue/document-run-queue"; export const runs = createDocumentRunQueue({ jobs: makeJobs() });',
      () => null,
    ) !== null
  ) {
    failures.push(
      "a createDocumentRunQueue call without a literal name must not resolve",
    );
  }
  const namespacedQueues = workerQueueNames(
    "apps/api/src/lib/runs/run-queue.ts",
    'import * as runQueues from "@/api/lib/queue/document-run-queue"; const JOBS = runQueues.createDocumentRunJobs({ name: "runs", jobName: "run" }); export const runs = runQueues.createDocumentRunQueue({ jobs: JOBS });',
    () => null,
  );
  if (JSON.stringify(namespacedQueues) !== JSON.stringify(["runs"])) {
    failures.push(
      `a createDocumentRunQueue call through a namespace must count as its module's Worker; got ${JSON.stringify(namespacedQueues)}`,
    );
  }
  for (const source of [
    'import { createDocumentRunJobs, createDocumentRunQueue } from "@/api/lib/queue/document-run-queue"; const JOBS = createDocumentRunJobs({ name: "runs", jobName: "run", ...options }); export const runs = createDocumentRunQueue({ jobs: JOBS });',
    'import { createDocumentRunJobs, createDocumentRunQueue } from "@/api/lib/queue/document-run-queue"; const JOBS = createDocumentRunJobs({ name: "runs", jobName: "run" }); export const runs = createDocumentRunQueue({ jobs: JOBS, ...options });',
  ]) {
    if (
      workerQueueNames(
        "apps/api/src/lib/runs/run-queue.ts",
        source,
        () => null,
      ) !== null
    ) {
      failures.push(
        "a spread that may replace the queue's name must not resolve",
      );
    }
  }
  if (
    workerQueueNames(
      DOCUMENT_RUN_QUEUE_FILE,
      'import { BullMqWorker } from "@/api/lib/bullmq-queue"; export const createDocumentRunQueue = ({ name }) => new BullMqWorker(name, async () => {});',
      () => null,
    ) !== undefined
  ) {
    failures.push(
      "the document run queue factory must not count as a Worker of its own",
    );
  }
  const straySource =
    'import * as queues from "@/api/lib/bullmq-queue"; new queues.BullMqWorker("stray", async () => {});';
  const strayQueues = workerQueueNames(
    "apps/api/src/lib/stray.ts",
    straySource,
    () => null,
  );
  const strayAudit = auditQueueAuthority({
    hostQueues: ["q"],
    registry: {
      q: {
        authority: "org-automation",
        worker: "apps/api/src/lib/w.ts",
        reason: "r",
      },
    },
    memberRunQueues: [],
    workerQueues: new Map([
      ["apps/api/src/lib/w.ts", ["q"]],
      ["apps/api/src/lib/stray.ts", strayQueues ?? null],
    ]),
    pinnedAllowed: new Set(),
    readFile: () => null,
  });
  if (
    JSON.stringify(strayQueues) !== JSON.stringify(["stray"]) ||
    JSON.stringify(strayAudit.errors) !==
      JSON.stringify([
        "BullMQ Worker outside the queue authority registry: apps/api/src/lib/stray.ts (stray)",
      ])
  ) {
    failures.push(
      "an enumerated owned worker on an unregistered queue must fail",
    );
  }
  return failures;
};

const selfTest = (): number => {
  const failures: string[] = [];
  const files: Record<string, string> = {
    "on-actor.ts": SELF_TEST_ACTOR,
    "pinned.ts": "createRootScopedDb({});",
    "executor.ts": "createRootSafeDb({});",
    "org.ts": "",
    "stray.ts": "",
    "on-actor.integration.test.ts": SELF_TEST_REVOCATION,
    "half.integration.test.ts": `${SELF_TEST_BUN_TEST}${revocationCase(MEMBER_RUN_REVOCATION_CASES[0])}`,
  };
  const entry = (
    authority: QueueAuthorityEntry["authority"],
    worker: string,
    extra: Partial<QueueAuthorityEntry> = {},
  ): QueueAuthorityEntry => ({ authority, worker, reason: "r", ...extra });
  const audit = auditQueueAuthority({
    hostQueues: ["actor", "pinned", "org", "half", "unclassified"],
    registry: {
      actor: entry("member-run", "on-actor.ts", {
        revocationTest: "on-actor.integration.test.ts",
      }),
      pinned: entry("member-run", "pinned.ts", { executors: ["executor.ts"] }),
      org: entry("org-automation", "org.ts"),
      half: entry("member-run", "on-actor.ts", {
        revocationTest: "half.integration.test.ts",
      }),
      ghost: entry("org-automation", "org.ts", { reason: " " }),
    },
    memberRunQueues: [
      { queue: "actor", module: "on-actor.ts" },
      { queue: "half", module: "on-actor.ts" },
      { queue: "org", module: "org.ts" },
    ],
    workerQueues: new Map([
      ["on-actor.ts", ["actor", "half"]],
      ["pinned.ts", ["pinned"]],
      ["org.ts", ["ghost", "org"]],
      ["stray.ts", ["stray"]],
    ]),
    pinnedAllowed: new Set(["executor.ts", "pinned.ts"]),
    readFile: (file) => files[file] ?? null,
  });
  const expectedErrors = [
    "Queue without an authority row: unclassified",
    "Authority row for a queue the host table lacks: ghost",
    "Authority row without a reason: ghost",
    "BullMQ Worker outside the queue authority registry: stray.ts (stray)",
    "MEMBER_RUN_QUEUES lists org (org.ts), but the registry does not classify it as a member run of that module",
  ];
  const expectedMembers = [
    "half::revocation-test",
    "pinned::pinned-handles::executor.ts",
    "pinned::pinned-handles::pinned.ts",
    "pinned::revocation-test",
    "pinned::run-actor",
  ];
  if (JSON.stringify(audit.errors) !== JSON.stringify(expectedErrors)) {
    failures.push(
      `errors must be exactly ${JSON.stringify(expectedErrors)}; got ${JSON.stringify(audit.errors)}`,
    );
  }
  const memberKeys = audit.members.map(({ key }) => key);
  if (JSON.stringify(memberKeys) !== JSON.stringify(expectedMembers)) {
    failures.push(
      `members must be exactly ${JSON.stringify(expectedMembers)}; got ${JSON.stringify(memberKeys)}`,
    );
  }
  const declaredMissing = auditQueueAuthority({
    hostQueues: ["q"],
    registry: { q: entry("org-automation", "missing.ts") },
    memberRunQueues: [],
    workerQueues: new Map(),
    pinnedAllowed: new Set(),
    readFile: () => null,
  });
  if (declaredMissing.errors.length !== 1) {
    failures.push("a declared worker that constructs no Worker must fail");
  }
  // Two rows pointing at each other's modules: module membership is
  // unchanged, so only the queue-to-worker pairs reveal the swap.
  const swapped = auditQueueAuthority({
    hostQueues: ["member", "org"],
    registry: {
      member: entry("member-run", "org.ts"),
      org: entry("org-automation", "member.ts"),
    },
    memberRunQueues: [],
    workerQueues: new Map([
      [
        "member.ts",
        workerQueueNames("member.ts", workerOn("member"), () => null) ?? null,
      ],
      [
        "org.ts",
        workerQueueNames("org.ts", workerOn("org"), () => null) ?? null,
      ],
    ]),
    pinnedAllowed: new Set(),
    readFile: () => null,
  });
  const expectedSwap = [
    "Declared worker module has no Worker on its queue: member -> org.ts",
    "Declared worker module has no Worker on its queue: org -> member.ts",
    "BullMQ Worker on member in member.ts, but the registry assigns it to org.ts",
    "BullMQ Worker on org in org.ts, but the registry assigns it to member.ts",
  ];
  if (JSON.stringify(swapped.errors) !== JSON.stringify(expectedSwap)) {
    failures.push(
      `swapped worker rows must fail as ${JSON.stringify(expectedSwap)}; got ${JSON.stringify(swapped.errors)}`,
    );
  }
  pushEach(failures, selfTestWorkerConstructors());
  const unresolved = auditQueueAuthority({
    hostQueues: [],
    registry: {},
    memberRunQueues: [],
    workerQueues: new Map([["dynamic.ts", null]]),
    pinnedAllowed: new Set(),
    readFile: () => null,
  });
  if (unresolved.errors.length !== 1) {
    failures.push("an unresolved Worker queue name must fail");
  }
  if (!callsRunActor(SELF_TEST_ACTOR)) {
    failures.push("an aliased run actor call must count");
  }
  if (callsRunActor(SELF_TEST_ACTOR_TEXT_ONLY)) {
    failures.push(
      "run actor text in comments, strings or a local function must not count",
    );
  }
  for (const [index, source] of SELF_TEST_INACTIVE_REVOCATIONS.entries()) {
    const gap = revocationGap(
      entry("member-run", "w.ts", { revocationTest: "r.integration.test.ts" }),
      () => source,
    );
    if (gap === null) {
      failures.push(`inactive revocation case ${String(index)} must not count`);
    }
  }
  if (
    revocationGap(
      entry("member-run", "w.ts", { revocationTest: "r.test.ts" }),
      () => SELF_TEST_REVOCATION,
    ) === null
  ) {
    failures.push(
      "a revocation test outside *.integration.test.ts must not count",
    );
  }
  const keys = objectKeys(
    `const T = { "a-b": "api", c: "x" } as const satisfies Record<string, string>;`,
    "T",
  );
  if (JSON.stringify(keys) !== JSON.stringify(["a-b", "c"])) {
    failures.push(`host table keys must be read; got ${JSON.stringify(keys)}`);
  }
  pushEach(failures, selfTestSchedulerTasks());
  for (const failure of failures) {
    console.error(`queue-authority --self-test: ${failure}`);
  }
  if (failures.length === 0) {
    console.log("queue-authority --self-test: PASS");
  }
  return failures.length === 0 ? 0 : 1;
};

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.includes("--self-test")) {
    process.exit(selfTest());
  }
  process.exit(check());
}

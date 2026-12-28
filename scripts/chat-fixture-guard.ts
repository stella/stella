// Chat fixture guard.
//
// A messages snapshot written by hand in a test agrees with TanStack's engine
// only until the engine changes. Valid-path snapshots come from
// the owning API and web fixture builders, which run the engine's own
// converters. This guard rejects a `MESSAGES_SNAPSHOT` object
// literal in any chat test or test helper outside that owner, unless it is an
// argument of `unsafeFixture(reason, ...)`, the explicit escape for malformed
// input and exhaustive state matrices. Hand-built UI state matrices are not
// in scope.
//
// A literal counts however its discriminant is spelled: a quoted or computed
// `type` key, a shorthand `type` or an identifier bound to the snapshot type
// in an enclosing scope, `EventType.MESSAGES_SNAPSHOT` under any import alias
// or element access, and any of these behind `as const`, `satisfies`, a type
// assertion, parentheses or `!`.
//
// It also rejects an approval id the engine would not give its call. In a
// tool-call literal the id is `engineApprovalId(<the call's own id>)`, compared
// as text, or the approval is taken from an existing call or goes through
// `unsafeFixture`; a run's own local tools name their requests themselves. An
// `approval` with a written-out id is rejected in any literal, and as the value
// of a variable of that name. An expected result, inside a matcher call such as
// `toEqual(...)`, may write its id out.
// Not seen: `{ ...call, id: "c2" }` and changes made after the literal.
//
// Modes:
//   bun scripts/chat-fixture-guard.ts              check the tree (CI gate)
//   bun scripts/chat-fixture-guard.ts --self-test  prove the detector fires

import path from "node:path";

import { compareCodeUnit } from "@stll/collation";
import { pushEach } from "@stll/collections";

import { isChatLocalRunToolName } from "../packages/api-contract/src/chat-local-run-tool";
import {
  type Expression,
  type Node,
  type ObjectLiteralProperty as Property,
  parseSource,
  type SpreadElement,
  walk,
} from "../packages/scripts/src/syntax-tree";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const OWNER_RELS = [
  "apps/api/src/tests/helpers/chat-fixtures.ts",
  "apps/web/src/features/chat/chat-test-fixtures.ts",
] as const;
const SCAN_GLOBS = [
  "apps/api/src/**/*.test.ts",
  "apps/api/src/tests/**/*.ts",
  "apps/web/src/**/*.test.{ts,tsx}",
  // Web test helpers: shared test directories, `test-*` and `*-test-*`
  // modules such as `test-setup.ts` or `chat-thread-test-router.tsx`, and the
  // e2e helpers, fixtures and specs.
  "apps/web/src/**/__tests__/**/*.{ts,tsx}",
  "apps/web/src/**/test-utils/**/*.{ts,tsx}",
  "apps/web/src/**/test-*.{ts,tsx}",
  "apps/web/src/**/*-test-*.{ts,tsx}",
  "apps/web/e2e/**/*.{ts,tsx}",
  "apps/mobile/src/**/*.test.{ts,tsx}",
  "packages/api-contract/src/**/*.test.ts",
] as const;
const SNAPSHOT_TYPE = "MESSAGES_SNAPSHOT";
const ESCAPE_CALL = "unsafeFixture";
const APPROVAL_ID_CALL = "engineApprovalId";
const APPROVAL_ID_MODULE = "@stll/api-contract/tests/engine-approval-id";
const LOCAL_RUN_REGISTRY = "CHAT_LOCAL_RUN_TOOL_NAMES";

type FixtureLiteral = { line: number; path: string };

/** How many bindings `isSnapshotType` follows before giving up. */
const MAX_BINDING_HOPS = 8;

/** `node` without the wrappers that leave its value unchanged. */
const unwrap = (node: Node): Node => {
  let current = node;
  while (
    current.type === "TSAsExpression" ||
    current.type === "TSSatisfiesExpression" ||
    current.type === "TSTypeAssertion" ||
    current.type === "ParenthesizedExpression" ||
    current.type === "TSNonNullExpression"
  ) {
    current = current.expression;
  }
  return current;
};

const literalText = (node: Node): string | undefined => {
  if (
    node.type === "Literal" &&
    (typeof node.value === "string" || typeof node.value === "number")
  ) {
    return String(node.value);
  }
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis.at(0)?.value.cooked ?? undefined;
  }
  return undefined;
};

const propertyKey = (property: Property): string | undefined => {
  if (property.computed) {
    return literalText(unwrap(property.key));
  }
  return property.key.type === "Identifier"
    ? property.key.name
    : literalText(property.key);
};

const isCallOf = (
  node: Node,
  name: string,
): node is Extract<Node, { type: "CallExpression" }> =>
  node.type === "CallExpression" &&
  node.callee.type === "Identifier" &&
  node.callee.name === name;

/** The snapshot object literals `source` builds outside the escape. */
export const findSnapshotLiterals = (
  relativePath: string,
  source: string,
): FixtureLiteral[] => {
  const file = parseSource(relativePath, source);
  const parents = new Map<Node, readonly Node[]>();
  walk(file.program, (node, ancestors) => {
    parents.set(node, [...ancestors]);
  });
  const bindingOf = (from: Node, name: string): Expression | undefined => {
    for (const scope of (parents.get(from) ?? []).toReversed()) {
      if (
        scope.type === "FunctionDeclaration" ||
        scope.type === "FunctionExpression" ||
        scope.type === "ArrowFunctionExpression"
      ) {
        const parameter = scope.params.find(
          (candidate) =>
            candidate.type === "AssignmentPattern" &&
            candidate.left.type === "Identifier" &&
            candidate.left.name === name,
        );
        if (parameter?.type === "AssignmentPattern") {
          return parameter.right;
        }
      }
      const statements =
        scope.type === "Program" ||
        scope.type === "BlockStatement" ||
        scope.type === "TSModuleBlock"
          ? scope.body
          : [];
      for (const statement of statements) {
        const declaration =
          statement.type === "ExportNamedDeclaration"
            ? statement.declaration
            : statement;
        if (declaration?.type !== "VariableDeclaration") {
          continue;
        }
        for (const variable of declaration.declarations) {
          if (
            variable.id.type === "Identifier" &&
            variable.id.name === name &&
            variable.init
          ) {
            return variable.init;
          }
        }
      }
    }
    return undefined;
  };
  const isSnapshotType = (node: Expression, hops = 0): boolean => {
    const value = unwrap(node);
    const text = literalText(value);
    if (text !== undefined) {
      return text === SNAPSHOT_TYPE;
    }
    if (value.type === "MemberExpression") {
      return value.computed
        ? literalText(unwrap(value.property)) === SNAPSHOT_TYPE
        : value.property.type === "Identifier" &&
            value.property.name === SNAPSHOT_TYPE;
    }
    if (value.type === "Identifier" && hops < MAX_BINDING_HOPS) {
      const bound = bindingOf(value, value.name);
      return bound !== undefined && isSnapshotType(bound, hops + 1);
    }
    return false;
  };
  const isSnapshotDiscriminant = (property: Property | SpreadElement) => {
    if (
      property.type !== "Property" ||
      property.method ||
      property.kind !== "init"
    ) {
      return false;
    }
    return propertyKey(property) === "type" && isSnapshotType(property.value);
  };
  const found: FixtureLiteral[] = [];
  walk(file.program, (node, ancestors) => {
    if (
      node.type !== "ObjectExpression" ||
      !node.properties.some(isSnapshotDiscriminant)
    ) {
      return;
    }
    if (ancestors.some((ancestor) => isCallOf(ancestor, ESCAPE_CALL))) {
      return;
    }
    found.push({ line: file.locate(node.start).line, path: relativePath });
  });
  return found;
};

/** The value `object` writes under `key`, without its wrappers. */
const writtenValue = (object: Node, key: string): Node | undefined => {
  if (object.type !== "ObjectExpression") {
    return undefined;
  }
  const property = object.properties.findLast(
    (candidate) =>
      candidate.type === "Property" && propertyKey(candidate) === key,
  );
  return property?.type === "Property" ? unwrap(property.value) : undefined;
};

/** What a variable named `approval` starts with, unless it is a whole call,
 *  which writes its own `type` or `state`. */
const approvalVariable = ({
  id,
  init,
}: Extract<Node, { type: "VariableDeclarator" }>): Node | undefined => {
  if (id.type !== "Identifier" || id.name !== "approval" || !init) {
    return undefined;
  }
  const value = unwrap(init);
  return ["type", "state"].some((key) => writtenValue(value, key) !== undefined)
    ? undefined
    : value;
};

const isExpect = (node: Node): boolean =>
  node.type === "Identifier" && node.name === "expect";

/** Whether `node` hands `expect` the value to check: `expect(...)`, or
 *  Playwright's `expect.soft(...)` and `expect.poll(...)`. */
const isCheckedValueCall = (node: Node): boolean =>
  node.type === "CallExpression" &&
  (isExpect(node.callee) ||
    (node.callee.type === "MemberExpression" &&
      isExpect(node.callee.object) &&
      node.callee.property.type === "Identifier" &&
      ["poll", "soft"].includes(node.callee.property.name)));

/** Whether `node` starts at `expect`: `expect(...).not`, `expect.any`. */
const startsAtExpect = (node: Node): boolean =>
  node.type === "MemberExpression"
    ? startsAtExpect(node.object)
    : isExpect(node) || isCheckedValueCall(node);

/** Whether `node` is written straight into an expected result, such as the
 *  argument of `expect(...).toEqual(...)` or of an `expect.objectContaining`
 *  in it: its written-out id checks the helper independently. */
const isExpectedResult = (node: Node, ancestors: readonly Node[]): boolean => {
  const call = ancestors.findLast(
    (ancestor) => ancestor.type === "CallExpression",
  );
  return (
    call?.type === "CallExpression" &&
    call.callee.type === "MemberExpression" &&
    !isCheckedValueCall(call) &&
    startsAtExpect(call.callee) &&
    node.start >= call.callee.end
  );
};

const isLocalRunName = (name: Node | undefined): boolean =>
  name !== undefined &&
  ((name.type === "MemberExpression" &&
    name.object.type === "Identifier" &&
    name.object.name === LOCAL_RUN_REGISTRY) ||
    isChatLocalRunToolName(literalText(name) ?? ""));

const isWrittenOut = (id: Node | undefined): boolean =>
  id?.type === "TemplateLiteral" ||
  (id?.type === "Literal" && typeof id.value === "string");

/** The approvals `source` writes with an id the engine may not give. */
const findForeignApprovals = (
  relativePath: string,
  source: string,
): FixtureLiteral[] => {
  const file = parseSource(relativePath, source);
  const textOf = (node: Node) => source.slice(node.start, node.end);
  const isTakenFromCall = (node: Node): boolean =>
    node.type === "MemberExpression" &&
    !node.computed &&
    node.property.type === "Identifier" &&
    node.property.name === "approval";
  /** Whether a tool call whose id reads `callId` may carry `approval`. */
  const belongsTo = (approval: Node, callId: Node | undefined): boolean => {
    if (approval.type !== "ObjectExpression") {
      return (
        (approval.type === "Identifier" && approval.name === "undefined") ||
        isTakenFromCall(approval)
      );
    }
    const id = writtenValue(approval, "id");
    if (id === undefined) {
      return approval.properties.every(
        (property) =>
          property.type === "Property" ||
          isTakenFromCall(unwrap(property.argument)),
      );
    }
    const [named] = isCallOf(id, APPROVAL_ID_CALL) ? id.arguments : [];
    return (
      named !== undefined &&
      (callId === undefined || textOf(unwrap(named)) === textOf(callId))
    );
  };
  const found: FixtureLiteral[] = [];
  walk(file.program, (node, ancestors) => {
    const approval =
      node.type === "VariableDeclarator"
        ? approvalVariable(node)
        : writtenValue(node, "approval");
    if (
      approval === undefined ||
      isLocalRunName(writtenValue(node, "name")) ||
      isExpectedResult(node, ancestors) ||
      ancestors.some((ancestor) => isCallOf(ancestor, ESCAPE_CALL))
    ) {
      return;
    }
    const type = writtenValue(node, "type");
    const isCall = type !== undefined && literalText(type) === "tool-call";
    const branches =
      approval.type === "ConditionalExpression"
        ? [unwrap(approval.consequent), unwrap(approval.alternate)]
        : [approval];
    const isForeign = branches.some((branch) => {
      const id = writtenValue(branch, "id");
      if (
        isCallOf(branch, ESCAPE_CALL) ||
        (id !== undefined && isCallOf(id, ESCAPE_CALL))
      ) {
        return false;
      }
      return isCall
        ? !belongsTo(branch, writtenValue(node, "id"))
        : isWrittenOut(id);
    });
    if (isForeign) {
      const { line } = file.locate(approval.start);
      found.push({ line, path: relativePath });
    }
  });
  return found;
};

const byPlace = (left: FixtureLiteral, right: FixtureLiteral) =>
  compareCodeUnit(left.path, right.path) || left.line - right.line;

const scanTree = async () => {
  const approvals: FixtureLiteral[] = [];
  const snapshots: FixtureLiteral[] = [];
  const seen = new Set<string>();
  for (const pattern of SCAN_GLOBS) {
    for await (const relativePath of new Bun.Glob(pattern).scan({
      cwd: REPO_ROOT,
    })) {
      if (
        seen.has(relativePath) ||
        OWNER_RELS.some((owner) => relativePath === owner) ||
        relativePath.includes("node_modules")
      ) {
        continue;
      }
      seen.add(relativePath);
      const source = await Bun.file(path.join(REPO_ROOT, relativePath)).text();
      if (source.includes(SNAPSHOT_TYPE)) {
        pushEach(snapshots, findSnapshotLiterals(relativePath, source));
      }
      if (/\bapproval\b/u.test(source)) {
        pushEach(approvals, findForeignApprovals(relativePath, source));
      }
    }
  }
  return {
    approvals: approvals.toSorted(byPlace),
    snapshots: snapshots.toSorted(byPlace),
  };
};

const check = async (): Promise<number> => {
  const { approvals, snapshots } = await scanTree();
  if (approvals.length === 0 && snapshots.length === 0) {
    console.log(
      "chat fixture guard: OK. No test builds a messages snapshot by hand or names an approval itself.",
    );
    return 0;
  }
  for (const { line, path: file } of approvals) {
    console.error(
      `  ${file}:${String(line)}: an approval that names its own id. Write id: ${APPROVAL_ID_CALL}(<the call's id>) from ${APPROVAL_ID_MODULE}, or wrap malformed input in ${ESCAPE_CALL}(reason, ...).`,
    );
  }
  for (const { line, path: file } of snapshots) {
    console.error(
      `  ${file}:${String(line)}: a hand-built messages snapshot. Build it with an owning fixture builder (${OWNER_RELS.join(", ")}), or wrap malformed input in ${ESCAPE_CALL}(reason, ...).`,
    );
  }
  return 1;
};

const CALL = 'type: "tool-call", id: "c1"';

/** What the approval check gets wrong, one line each. */
const approvalSelfTestFailures = (): string[] => {
  const approvalForms: readonly [string, string, number][] = [
    [
      "its call's id",
      `{ ${CALL}, approval: { id: engineApprovalId("c1") } }`,
      0,
    ],
    [
      "another call's id",
      `{ ${CALL}, approval: { id: engineApprovalId("c2") } }`,
      1,
    ],
    [
      "an expression both ids read",
      '{ type: "tool-call", id: call.id, approval: { id: engineApprovalId(call.id) } }',
      0,
    ],
    ["a written-out id", `{ ${CALL}, approval: { id: "approval_c1" } }`, 1],
    ["an id of unknown origin", `{ ${CALL}, approval: { id: approvalId } }`, 1],
    ["an unseen approval", `{ ${CALL}, approval }`, 1],
    [
      "the approval of an existing call",
      `{ ${CALL}, approval: { ...call.approval, approved: true } }`,
      0,
    ],
    [
      "one branch with a written-out id",
      `{ ${CALL}, approval: asks ? { id: "wrong" } : undefined }`,
      1,
    ],
    [
      "the escape",
      `{ ${CALL}, approval: unsafeFixture("an id no engine gives", { id: "wrong" }) }`,
      0,
    ],
    [
      "a local run's tool",
      `{ ${CALL}, name: ${LOCAL_RUN_REGISTRY}.nativeTool, approval: { id: "request-1" } }`,
      0,
    ],
    [
      "a written-out id in a partial call",
      'makeToolCall({ approval: { id: "wrong" } })',
      1,
    ],
    [
      "a template id in a partial call",
      `makeToolCall({ approval: { id: \`approval_\${id}\` } })`,
      1,
    ],
  ];
  const part = `{ ${CALL}, approval: { id: "approval_c1" } }`;
  const sources: readonly [string, string, number][] = [
    ...approvalForms.map(
      ([label, literal, count]): [string, string, number] => [
        label,
        `const part = (${literal});`,
        count,
      ],
    ),
    ["an expected result", `expect(parts).toEqual([${part}]);`, 0],
    [
      "an expected subset",
      `expect(parts).not.toEqual([expect.objectContaining(${part})]);`,
      0,
    ],
    ["a soft expected result", `expect.soft(a).toEqual(${part});`, 0],
    ["a polled expected result", `expect.poll(() => a).toEqual(${part});`, 0],
    ["the value a matcher reads", `expect(read(${part})).toBe(true);`, 1],
    ["a value checked softly", `expect.soft(${part}).toBeDefined();`, 1],
    ["a polled value", `expect.poll(() => (${part})).toBeDefined();`, 1],
    ["a call an expected result makes", `expect(a).toEqual(run(${part}));`, 1],
    ["a method named like a matcher", `parts.toSpliced(0, 0, ${part});`, 1],
    [
      "a variable",
      'const approval = { id: "approval_c1" }; f({ ...call, approval });',
      1,
    ],
  ];
  return sources.flatMap(([label, source, count]) => {
    const found = findForeignApprovals("fixture.test.ts", source).length;
    return found === count
      ? []
      : [
          `an approval with ${label}: found ${String(found)}, expected ${String(count)}`,
        ];
  });
};

const selfTest = (): number => {
  const failures: string[] = [];
  const expectCount = (label: string, source: string, count: number) => {
    const found = findSnapshotLiterals("fixture.test.ts", source).length;
    if (found !== count) {
      failures.push(
        `${label}: found ${String(found)}, expected ${String(count)}`,
      );
    }
  };
  expectCount(
    "an enum-typed snapshot literal",
    "const s = { type: EventType.MESSAGES_SNAPSHOT, messages: [] };",
    1,
  );
  expectCount(
    "a string-typed snapshot literal",
    'const s = { messages: [], type: "MESSAGES_SNAPSHOT" };',
    1,
  );
  const snapshotForms: readonly [string, string][] = [
    ["a double-quoted key", '{ "type": "MESSAGES_SNAPSHOT", messages: [] }'],
    [
      "a single-quoted key",
      "{ 'type': EventType.MESSAGES_SNAPSHOT, messages: [] }",
    ],
    ["a computed key", '{ ["type"]: "MESSAGES_SNAPSHOT", messages: [] }'],
    [
      "an as-const discriminant",
      '{ type: "MESSAGES_SNAPSHOT" as const, messages: [] }',
    ],
    [
      "a satisfies discriminant",
      "{ type: EventType.MESSAGES_SNAPSHOT satisfies EventType, messages: [] }",
    ],
    [
      "a type-asserted discriminant",
      '{ type: <const>"MESSAGES_SNAPSHOT", messages: [] }',
    ],
    [
      "a parenthesised discriminant",
      "{ type: (EventType.MESSAGES_SNAPSHOT), messages: [] }",
    ],
    [
      "an element access",
      '{ type: EventType["MESSAGES_SNAPSHOT"], messages: [] }',
    ],
    ["an import alias", "{ type: E.MESSAGES_SNAPSHOT, messages: [] }"],
    ["a template literal", "{ type: `MESSAGES_SNAPSHOT`, messages: [] }"],
    [
      "an as-const object",
      '({ type: "MESSAGES_SNAPSHOT", messages: [] }) as const',
    ],
    [
      "a satisfies object",
      "{ type: EventType.MESSAGES_SNAPSHOT, messages: [] } satisfies StreamChunk",
    ],
  ];
  for (const [label, literal] of snapshotForms) {
    expectCount(label, `const s = ${literal};`, 1);
  }
  expectCount(
    "a shorthand type bound to the snapshot type",
    "const type = EventType.MESSAGES_SNAPSHOT; const s = { type, messages: [] };",
    1,
  );
  expectCount(
    "an alias constant two bindings away",
    'const SNAPSHOT = "MESSAGES_SNAPSHOT" as const; const kind = SNAPSHOT; const s = { type: kind, messages: [] };',
    1,
  );
  expectCount(
    "a shorthand type bound in an enclosing function",
    "const build = () => { const type = EventType.MESSAGES_SNAPSHOT; return () => ({ type, messages: [] }); };",
    1,
  );
  expectCount(
    "a shorthand type bound by a parameter default",
    "function make(type = EventType.MESSAGES_SNAPSHOT) { return { type, messages: [] }; }",
    1,
  );
  expectCount(
    "a shorthand type bound by an arrow parameter default",
    'const make = (type = "MESSAGES_SNAPSHOT" as const) => ({ type, messages: [] });',
    1,
  );
  expectCount(
    "a shorthand type bound to another chunk type",
    "const type = EventType.RUN_FINISHED; const s = { type, runId: 'r' }; const n = EventType.MESSAGES_SNAPSHOT;",
    0,
  );
  expectCount(
    "a snapshot inside the escape",
    'const s = unsafeFixture("a snapshot no engine emits", { type: EventType.MESSAGES_SNAPSHOT, messages: [] });',
    0,
  );
  expectCount(
    "a comparison with the snapshot type",
    "if (chunk.type === EventType.MESSAGES_SNAPSHOT) { use(chunk); }",
    0,
  );
  expectCount(
    "another chunk literal",
    "const s = { type: EventType.RUN_FINISHED, runId: 'r' };",
    0,
  );
  pushEach(failures, approvalSelfTestFailures());
  if (failures.length === 0) {
    console.log("chat-fixture-guard --self-test: PASS");
    return 0;
  }
  for (const failure of failures) {
    console.error(`  ${failure}`);
  }
  return 1;
};

if (import.meta.main) {
  process.exit(process.argv[2] === "--self-test" ? selfTest() : await check());
}

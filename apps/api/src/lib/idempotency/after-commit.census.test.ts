import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { type Node, parseSource, walk } from "@stll/scripts/src/syntax-tree";

const apiRoot = path.resolve(import.meta.dir, "../../..");

// Work another reader or process acts on once a write commits, by any of its
// names: search flushes and activity syncs, file-derivative jobs, cross-user
// notification fan-out, tool-projection announcements, and the realtime
// publishes inside the broadcast primitives. Dependency fields that carry one
// keep its name.
const SIDE_EFFECT_CALLEE = new RegExp(
  `^(?:${[
    String.raw`flush\w*SearchRepairs`,
    String.raw`sync\w*SearchActivity`,
    String.raw`enqueue\w*OrMarkFailed`,
    "fanOutCrossUserNotifications",
    "publishMcpToolProjectionChange",
    "publish(?:Workspace|User|Organization|Session)Event",
    "publishWorkspace",
    "publishChatTurnHandover",
  ].join("|")})$`,
  "u",
);
// Every database transaction and request receipt opens a commit-effect scope,
// so an effect requested through `afterCommit` waits for the COMMIT wherever
// the call sits, in whatever module the transaction handle reached.
const OWNER = "afterCommit";

// Files that define a side effect, or run it as part of one that has already
// started after the commit.
const DEFINITIONS = new Set([
  "src/lib/file-derivative-queue.ts",
  "src/lib/notifications/notifications.ts",
  "src/lib/search/index-entity.ts",
  "src/lib/search/index-global.ts",
  "src/lib/search/pg-fts-provider.ts",
  "src/lib/search/projection-repair-flush.ts",
  "src/lib/search/projection-repair-queue.ts",
  "src/lib/sse-broadcast.ts",
  "src/mcp/tool-freshness.ts",
]);

// Side effects started outside the owner, keyed by file and top-level
// function, each after that function's writes have committed.
const STARTED_AFTER_OWN_COMMIT: Readonly<Record<string, string>> = {
  "src/lib/workspace-deletion.ts#executeAuthorizedWorkspaceDeletion":
    "Matter deletion is never replayed; it awaits the flush after its transaction commits so search drops the matter before the response.",
  "src/lib/sse.ts#publishMcpToolProjectionAttempt":
    "The retry loop of publishMcpToolProjectionChange, which every caller starts after commit.",
  "src/lib/scheduler/tasks/desktop-edit-session-expiry-notifications.ts#publishDesktopEditSessionExpiryNotifications":
    "A scheduler outbox: it publishes sessions whose expiry has committed, then marks them published.",
  "scripts/backfill-image-thumbnails.ts#backfillEntityFields":
    "A backfill over committed rows that opens no transaction.",
};

const calleeName = (node: Node): string | undefined => {
  if (node.type !== "CallExpression") {
    return undefined;
  }
  const { callee } = node;
  if (callee.type === "Identifier") {
    return callee.name;
  }
  if (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.property.type === "Identifier"
  ) {
    return callee.property.name;
  }
  return undefined;
};

/** The name of the top-level declaration `ancestors` sit in, if any. */
const topLevelName = (ancestors: readonly Node[]): string | undefined => {
  for (const ancestor of ancestors) {
    if (
      ancestor.type === "VariableDeclarator" &&
      ancestor.id.type === "Identifier"
    ) {
      return ancestor.id.name;
    }
    if (ancestor.type === "FunctionDeclaration" && ancestor.id !== null) {
      return ancestor.id.name;
    }
  }
  return undefined;
};

/** The local name a destructured side-effect dependency is bound to. */
const boundName = (value: Node): string | undefined => {
  if (value.type === "Identifier") {
    return value.name;
  }
  if (value.type === "AssignmentPattern" && value.left.type === "Identifier") {
    return value.left.name;
  }
  return undefined;
};

type Offender = { file: string; line: number; reason: string };

/** Every side effect in `sourceText` that does not wait for the commit. */
const earlySideEffects = (file: string, sourceText: string): Offender[] => {
  const parsed = parseSource(file, sourceText);
  const offenders: Offender[] = [];
  const report = (node: Node, reason: string) => {
    offenders.push({ file, line: parsed.locate(node.start).line, reason });
  };
  walk(parsed.program, (node, ancestors) => {
    // A dependency renamed on the way in would hide its calls from this census.
    if (
      node.type === "Property" &&
      ancestors.at(-1)?.type === "ObjectPattern" &&
      node.key.type === "Identifier" &&
      SIDE_EFFECT_CALLEE.test(node.key.name)
    ) {
      const local = boundName(node.value);
      if (local !== undefined && !SIDE_EFFECT_CALLEE.test(local)) {
        report(
          node,
          `${node.key.name} is renamed to ${local}; keep its side-effect name`,
        );
      }
    }
    const name = calleeName(node);
    if (name === undefined || !SIDE_EFFECT_CALLEE.test(name)) {
      return;
    }
    const exempt = `${file}#${topLevelName(ancestors) ?? ""}`;
    if (
      !ancestors.map(calleeName).includes(OWNER) &&
      !(exempt in STARTED_AFTER_OWN_COMMIT)
    ) {
      report(node, `${name} is called outside ${OWNER}`);
    }
  });
  return offenders;
};

// A replayable handler runs inside the transaction of its receipt, so a job it
// queues directly can reach a worker before the rows it names.
const REPLAYABLE = /idempotency: \{\s*type: "replay"/u;
const OWNS_A_QUEUE =
  /from "@\/api\/lib\/(?:bullmq-queue|queue\/document-run-queue)"/u;
const COMMITTED_HANDOFF = /^handoffCommitted\w+$/u;

/** The enqueue functions of every module that owns a job queue. */
const queueFunctions = (sources: readonly string[]): ReadonlySet<string> =>
  new Set(
    sources
      .filter((sourceText) => OWNS_A_QUEUE.test(sourceText))
      .flatMap((sourceText) =>
        [...sourceText.matchAll(/^export const (enqueue\w+)/gmu)].flatMap(
          ([, name]) => (name === undefined ? [] : [name]),
        ),
      ),
  );

const referencedName = (node: Node | null | undefined): string | undefined => {
  if (node?.type === "Identifier") {
    return node.name;
  }
  return node?.type === "MemberExpression" &&
    !node.computed &&
    node.property.type === "Identifier"
    ? node.property.name
    : undefined;
};

/** The names a declaration gives a function it does not call. */
const renaming = (
  node: Node,
  ancestors: readonly Node[],
): { from: string | undefined; to: string | undefined } | undefined => {
  if (node.type === "VariableDeclarator") {
    return { from: referencedName(node.init), to: boundName(node.id) };
  }
  if (node.type === "AssignmentPattern") {
    return { from: referencedName(node.right), to: boundName(node.left) };
  }
  if (node.type === "ImportSpecifier") {
    return { from: referencedName(node.imported), to: node.local.name };
  }
  if (node.type === "Property" && ancestors.at(-1)?.type === "ObjectPattern") {
    return { from: referencedName(node.key), to: boundName(node.value) };
  }
  return undefined;
};

/**
 * Every job a replayable handler queues without waiting for the commit, under
 * the name of its queue function or a local name for it.
 *
 * Unseen: a wrapper in another module that queues under a name of its own, and
 * a config that writes another key before `type: "replay"`.
 */
const earlyJobs = (
  file: string,
  sourceText: string,
  queues: ReadonlySet<string>,
): Offender[] => {
  const parsed = parseSource(file, sourceText);
  const offenders: Offender[] = [];
  const renamed = new Set<string>();
  const queuesJob = (name: string) =>
    queues.has(name) || renamed.has(name) || COMMITTED_HANDOFF.test(name);
  walk(parsed.program, (node, ancestors) => {
    const { from, to } = renaming(node, ancestors) ?? {};
    if (from !== undefined && to !== undefined && queuesJob(from)) {
      renamed.add(to);
    }
  });
  walk(parsed.program, (node, ancestors) => {
    const name = calleeName(node);
    if (
      name !== undefined &&
      queuesJob(name) &&
      !ancestors.map(calleeName).includes(OWNER)
    ) {
      offenders.push({
        file,
        line: parsed.locate(node.start).line,
        reason: `${name} is called outside ${OWNER}`,
      });
    }
  });
  return offenders;
};

const CHECKED_STAND_IN = "committedEnqueue";
const IMPLEMENTATIONS = new Set([
  "mockImplementation",
  "mockImplementationOnce",
]);
/** Every method that decides what a spied function does. */
const REPLACES =
  /^mock(?:Implementation|(?:Return|Resolved|Rejected)Value|Reset)/u;

type Replacement = {
  method: string;
  /** Whether it repeats the queue's own check for the named function. */
  checked: (name: string) => boolean;
};

const replacement = (
  method: string,
  argument: Node | undefined,
): Replacement => ({
  method,
  checked: (name) => {
    const checkedName =
      argument?.type === "CallExpression"
        ? argument.arguments.at(0)
        : undefined;
    return (
      IMPLEMENTATIONS.has(method) &&
      argument !== undefined &&
      calleeName(argument) === CHECKED_STAND_IN &&
      checkedName?.type === "Literal" &&
      checkedName.value === name
    );
  },
});

/** The replacements chained onto `spy`, and the name the result is bound to. */
const spyChain = (
  spy: Node,
  ancestors: readonly Node[],
): { replacements: Replacement[]; local: string | undefined } => {
  const replacements: Replacement[] = [];
  let current = spy;
  for (const ancestor of ancestors.toReversed()) {
    if (ancestor.type === "CallExpression" && ancestor.callee === current) {
      const method = calleeName(ancestor);
      if (method !== undefined && REPLACES.test(method)) {
        replacements.push(replacement(method, ancestor.arguments.at(0)));
      }
    } else if (ancestor.type === "VariableDeclarator") {
      return { replacements, local: boundName(ancestor.id) };
    } else if (
      ancestor.type !== "MemberExpression" ||
      ancestor.object !== current
    ) {
      break;
    }
    current = ancestor;
  }
  return { replacements, local: undefined };
};

/**
 * Every enqueue function a test replaces without the queue's own check: where
 * it is spied, whatever object holds it, or later through the same spy.
 *
 * Unseen: a fake queue handed to the code as a dependency, a spy another
 * module returns, and side effects that are not an enqueue function.
 */
const uncheckedStandIns = (sourceText: string): string[] => {
  // Parsing every test takes seconds, and few of them spy on a queue.
  if (!sourceText.includes("spyOn") || !/["']enqueue/u.test(sourceText)) {
    return [];
  }
  const parsed = parseSource("stand-ins.ts", sourceText);
  const unchecked: string[] = [];
  const spies = new Map<string, Set<string>>();
  /** Spies bound to a name before anything replaces the function. */
  const unreplaced = new Map<string, Set<string>>();
  walk(parsed.program, (node, ancestors) => {
    if (node.type !== "CallExpression" || calleeName(node) !== "spyOn") {
      return;
    }
    const spied = node.arguments.at(1);
    const name = spied?.type === "Literal" ? spied.value : undefined;
    if (typeof name !== "string" || !name.startsWith("enqueue")) {
      return;
    }
    const { replacements, local } = spyChain(node, ancestors);
    if (replacements.length === 0 && local !== undefined) {
      unreplaced.set(local, (unreplaced.get(local) ?? new Set()).add(name));
    } else if (
      replacements.length === 0 ||
      replacements.some(({ checked }) => !checked(name))
    ) {
      unchecked.push(name);
    }
    if (local !== undefined) {
      spies.set(local, (spies.get(local) ?? new Set()).add(name));
    }
  });
  walk(parsed.program, (node) => {
    const method = calleeName(node);
    if (
      node.type !== "CallExpression" ||
      node.callee.type !== "MemberExpression" ||
      method === undefined ||
      !REPLACES.test(method)
    ) {
      return;
    }
    const local = referencedName(node.callee.object) ?? "";
    const names = [...(spies.get(local) ?? [])];
    const { checked } = replacement(method, node.arguments.at(0));
    if (names.length > 0 && !names.some(checked)) {
      unchecked.push(...names);
    }
    for (const name of names.filter(checked)) {
      unreplaced.get(local)?.delete(name);
    }
  });
  return [
    ...unchecked,
    ...[...unreplaced.values()].flatMap((names) => [...names]),
  ];
};

const sourceFiles = (): string[] =>
  [
    ...new Bun.Glob("src/**/*.ts").scanSync({ cwd: apiRoot }),
    ...new Bun.Glob("scripts/**/*.ts").scanSync({ cwd: apiRoot }),
  ]
    .filter(
      (file) =>
        !file.endsWith(".test.ts") &&
        !file.endsWith(".d.ts") &&
        !file.includes("/tests/") &&
        !DEFINITIONS.has(file),
    )
    .toSorted();

const reasons = (sourceText: string) =>
  earlySideEffects("fixture.ts", sourceText).map(({ reason }) => reason);

describe("post-commit side effect census", () => {
  test("fixtures prove an early side effect fails the census", () => {
    expect(
      reasons(`detached(async () => flushContactSearchRepairs([id]), "a.b");`),
    ).toEqual([`flushContactSearchRepairs is called outside ${OWNER}`]);
    expect(
      reasons(
        `detached(async () => enqueuePdfDerivativeOrMarkFailed(file), "a.b");`,
      ),
    ).toEqual([`enqueuePdfDerivativeOrMarkFailed is called outside ${OWNER}`]);
    expect(
      reasons(
        `detached(async () => fanOutCrossUserNotifications(rows), "a.b");`,
      ),
    ).toEqual([`fanOutCrossUserNotifications is called outside ${OWNER}`]);
    expect(
      reasons(
        `const run = ({ flushEntitySearchRepairs: flush }) => flush([id]);`,
      ),
    ).toEqual([
      "flushEntitySearchRepairs is renamed to flush; keep its side-effect name",
    ]);
    expect(
      reasons(
        `const run = ({ syncSearchActivity: sync = syncWorkspaceSearchActivity }) => 0;`,
      ),
    ).toEqual([
      "syncSearchActivity is renamed to sync; keep its side-effect name",
    ]);
    // Inside a transaction callback the owner still waits: the transaction
    // carries its own scope.
    expect(
      reasons(
        `await safeDb(async (tx) => {
          afterCommit(() => {
            detached(async () => deps.flushEntitySearchRepairs([id]), "a.b");
          });
        });`,
      ),
    ).toEqual([]);
  });

  test("every side effect starts after its writes commit", () => {
    const offenders = sourceFiles().flatMap((file) => {
      const sourceText = readFileSync(path.join(apiRoot, file), "utf-8");
      return /SearchRepairs|SearchActivity|OrMarkFailed|Notifications|publish/u.test(
        sourceText,
      )
        ? earlySideEffects(file, sourceText)
        : [];
    });
    expect(
      offenders.map(({ file, line, reason }) => `${file}:${line} ${reason}`),
    ).toEqual([]);
  });

  test("fixtures prove an early job fails the census", () => {
    const queues = queueFunctions([
      `import { createLazyBullMqQueue } from "@/api/lib/bullmq-queue";
export const enqueueLeaseRun = async () => {};`,
      `export const enqueueLeaseSearchRepairs = async () => {};`,
    ]);
    const early = (sourceText: string) =>
      earlyJobs("fixture.ts", sourceText, queues).map(({ reason }) => reason);
    expect(
      early(`await Result.tryPromise(async () => await enqueueLeaseRun(run));`),
    ).toEqual([`enqueueLeaseRun is called outside ${OWNER}`]);
    expect(early(`await handoffCommittedLeaseRun(run);`)).toEqual([
      `handoffCommittedLeaseRun is called outside ${OWNER}`,
    ]);
    expect(
      early(`afterCommit(() => {
        detached(async () => await handoffCommittedLeaseRun(run), "a.b");
      });
      await enqueueLeaseSearchRepairs(tx, [id]);`),
    ).toEqual([]);
    for (const naming of [
      `const start = ({ handoff = handoffCommittedLeaseRun } = {}) =>`,
      `const start = ({ enqueueLeaseRun: handoff }) =>`,
      `const handoff = queue.enqueueLeaseRun; const start = () =>`,
      `import { enqueueLeaseRun as handoff } from "./queue"; const start = () =>`,
    ]) {
      expect(early(`${naming} handoff(run);`)).toEqual([
        `handoff is called outside ${OWNER}`,
      ]);
      expect(early(`${naming} afterCommit(() => handoff(run));`)).toEqual([]);
    }
  });

  test("a replayable handler queues its jobs after its writes commit", () => {
    const sources = new Map(
      sourceFiles().map((file) => [
        file,
        readFileSync(path.join(apiRoot, file), "utf-8"),
      ]),
    );
    const queues = queueFunctions([...sources.values()]);
    expect(queues).toContain("enqueueFactExtractionRun");
    expect(queues).toContain("enqueueListVerificationRun");
    const replayable = [...sources].filter(([, sourceText]) =>
      REPLAYABLE.test(sourceText),
    );
    expect(replayable.length).toBeGreaterThan(0);
    expect(
      replayable.flatMap(([file, sourceText]) =>
        earlyJobs(file, sourceText, queues).map(
          ({ line, reason }) => `${file}:${line} ${reason}`,
        ),
      ),
    ).toEqual([]);
  });

  test("fixtures prove a stand-in without the queue's check fails the census", () => {
    expect(
      uncheckedStandIns(
        `spyOn(queue, "enqueueLeaseRun").mockResolvedValue(undefined);`,
      ),
    ).toEqual(["enqueueLeaseRun"]);
    expect(
      uncheckedStandIns(`spyOn(
        queue,
        "enqueueLeaseRun",
      ).mockImplementation(
        committedEnqueue("enqueueLeaseRun", async () => await work()),
      );`),
    ).toEqual([]);
    const checked = `mockImplementation(committedEnqueue("enqueueLeaseRun", work))`;
    for (const target of [
      "queue",
      "deps.queue",
      "queues[0]",
      "queueOf(deps)",
    ]) {
      const spy = `spyOn(${target}, "enqueueLeaseRun")`;
      expect(uncheckedStandIns(`${spy}.mockResolvedValue(1);`)).toEqual([
        "enqueueLeaseRun",
      ]);
      expect(uncheckedStandIns(`${spy}.${checked};`)).toEqual([]);
    }
    const spied = `const enqueue = spyOn(queue, "enqueueLeaseRun");`;
    expect(uncheckedStandIns(spied)).toEqual(["enqueueLeaseRun"]);
    expect(uncheckedStandIns(`${spied} enqueue.${checked};`)).toEqual([]);
    expect(
      uncheckedStandIns(`${spied} enqueue.mockResolvedValue(1);`),
    ).toContain("enqueueLeaseRun");
    const bound = `const enqueue = spyOn(queue, "enqueueLeaseRun").${checked};`;
    for (const later of [
      "mockResolvedValueOnce(undefined)",
      "mockRejectedValueOnce(refusal)",
      "mockImplementationOnce(async () => await work())",
      `mockImplementationOnce(committedEnqueue("enqueueOther", work))`,
      "mockReset()",
    ]) {
      expect(uncheckedStandIns(`${bound} enqueue.${later};`), later).toEqual([
        "enqueueLeaseRun",
      ]);
      expect(
        uncheckedStandIns(`${bound.slice(0, -1)}.${later};`),
        later,
      ).toEqual(["enqueueLeaseRun"]);
    }
    expect(
      uncheckedStandIns(`${bound} enqueue.${checked}; enqueue.mockClear();
        other.mockResolvedValueOnce(1);`),
    ).toEqual([]);
  });

  test("every stand-in for an enqueue function checks for uncommitted writes", () => {
    const tests = [
      ...new Bun.Glob("src/**/*.ts").scanSync({ cwd: apiRoot }),
    ].filter(
      (file) =>
        (file.endsWith(".test.ts") || file.includes("/tests/")) &&
        !file.endsWith("after-commit.census.test.ts"),
    );
    expect(
      tests
        .toSorted()
        .flatMap((file) =>
          uncheckedStandIns(
            readFileSync(path.join(apiRoot, file), "utf-8"),
          ).map((name) => `${file} ${name}`),
        ),
    ).toEqual([]);
  });
});

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { type Node, parseSource, walk } from "@stll/scripts/src/syntax-tree";

const apiRoot = path.resolve(import.meta.dir, "../../..");

// Search work a write starts once it commits, by any of its names: the
// per-kind flushes, the generic queue flush, the workspace activity sync, and
// dependency fields that carry them.
const SEARCH_WORK_CALLEE = /^(?:flush\w*SearchRepairs|sync\w*SearchActivity)$/u;
const OWNER = "flushSearchAfterCommit";
// Callbacks whose body runs inside a transaction: work started there runs
// before that transaction commits, whatever owner starts it. A plain handler
// transaction opens no commit-effect scope, so the owner cannot wait for it.
const TRANSACTION_CALLEE =
  /^(?:resultTx|safeDb|scopedDb|withScopedTx)$|[Tt]ransaction|[Ss]avepoint/u;
// A function handed an open transaction runs inside it.
const TRANSACTION_PARAMETER = /^(?:tx|trx|transaction)$/u;

// Files that define the search work, or run it as part of a flush that has
// already started after the commit.
const DEFINITIONS = new Set([
  "src/lib/search/index-entity.ts",
  "src/lib/search/index-global.ts",
  "src/lib/search/pg-fts-provider.ts",
  "src/lib/search/projection-repair-flush.ts",
  "src/lib/search/projection-repair-queue.ts",
]);

// Search work awaited in line, keyed by file and top-level function, each
// after that function's own transaction has committed outside any receipt.
const AWAITED_AFTER_OWN_COMMIT: Readonly<Record<string, string>> = {
  "src/lib/workspace-deletion.ts#executeAuthorizedWorkspaceDeletion":
    "Matter deletion is never replayed; it awaits the flush after its transaction commits so search drops the matter before the response.",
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

const takesTransaction = (node: Node): boolean =>
  (node.type === "ArrowFunctionExpression" ||
    node.type === "FunctionExpression" ||
    node.type === "FunctionDeclaration") &&
  node.params.some(
    (param) =>
      (param.type === "Identifier" && TRANSACTION_PARAMETER.test(param.name)) ||
      (param.type === "ObjectPattern" &&
        param.properties.some(
          (property) =>
            property.type === "Property" &&
            property.key.type === "Identifier" &&
            TRANSACTION_PARAMETER.test(property.key.name),
        )),
  );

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

const insideTransaction = (ancestors: readonly Node[]): boolean =>
  ancestors.some(
    (ancestor) =>
      TRANSACTION_CALLEE.test(calleeName(ancestor) ?? "") ||
      takesTransaction(ancestor),
  );

/** The local name a destructured search dependency is bound to. */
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

/** Every search flush in `sourceText` that does not start after the commit. */
export const earlyFlushes = (file: string, sourceText: string): Offender[] => {
  const parsed = parseSource(file, sourceText);
  const offenders: Offender[] = [];
  const report = (node: Node, reason: string) => {
    offenders.push({ file, line: parsed.locate(node.start).line, reason });
  };
  // Top-level functions that start the owner, directly or through another
  // such function: a call to one inside a transaction starts the owner there.
  const calls = new Map<string, Set<string>>();
  walk(parsed.program, (node, ancestors) => {
    const name = topLevelName(ancestors);
    const callee = calleeName(node);
    if (name !== undefined && callee !== undefined) {
      calls.set(name, (calls.get(name) ?? new Set()).add(callee));
    }
  });
  const starters = new Set<string>([OWNER]);
  for (let grew = true; grew;) {
    grew = false;
    for (const [name, callees] of calls) {
      if (!starters.has(name) && [...callees].some((c) => starters.has(c))) {
        starters.add(name);
        grew = true;
      }
    }
  }
  walk(parsed.program, (node, ancestors) => {
    // A dependency renamed on the way in would hide its calls from this census.
    if (
      node.type === "Property" &&
      ancestors.at(-1)?.type === "ObjectPattern" &&
      node.key.type === "Identifier" &&
      SEARCH_WORK_CALLEE.test(node.key.name)
    ) {
      const local = boundName(node.value);
      if (local !== undefined && !SEARCH_WORK_CALLEE.test(local)) {
        report(
          node,
          `${node.key.name} is renamed to ${local}; keep its search-work name`,
        );
      }
    }
    const name = calleeName(node);
    if (name === undefined) {
      return;
    }
    const enclosing = ancestors.map(calleeName);
    if (SEARCH_WORK_CALLEE.test(name)) {
      const exempt = `${file}#${topLevelName(ancestors) ?? ""}`;
      if (!enclosing.includes(OWNER) && !(exempt in AWAITED_AFTER_OWN_COMMIT)) {
        report(node, `${name} is called outside ${OWNER}`);
      }
      return;
    }
    if (
      starters.has(name) &&
      topLevelName(ancestors) !== name &&
      insideTransaction(ancestors)
    ) {
      report(
        node,
        name === OWNER
          ? `${OWNER} is started inside a transaction callback`
          : `${name} starts ${OWNER} inside a transaction callback`,
      );
    }
  });
  return offenders;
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
  earlyFlushes("fixture.ts", sourceText).map(({ reason }) => reason);

describe("search flush after commit census", () => {
  test("fixtures prove an early flush fails the census", () => {
    expect(
      reasons(`detached(async () => flushContactSearchRepairs([id]), "a.b");`),
    ).toEqual([`flushContactSearchRepairs is called outside ${OWNER}`]);
    expect(
      reasons(`detached(async () => syncSearchActivity(workspaceId), "a.b");`),
    ).toEqual([`syncSearchActivity is called outside ${OWNER}`]);
    expect(
      reasons(
        `const run = ({ flushEntitySearchRepairs: flush }) => flush([id]);`,
      ),
    ).toEqual([
      "flushEntitySearchRepairs is renamed to flush; keep its search-work name",
    ]);
    expect(
      reasons(
        `const run = ({ syncSearchActivity: sync = syncWorkspaceSearchActivity }) => 0;`,
      ),
    ).toEqual([
      "syncSearchActivity is renamed to sync; keep its search-work name",
    ]);
    expect(
      reasons(
        `await safeDb(async (tx) => {
          flushSearchAfterCommit(() => detached(async () => deps.flushEntitySearchRepairs([id]), "a.b"));
        });`,
      ),
    ).toEqual([`${OWNER} is started inside a transaction callback`]);
    expect(
      reasons(
        `const write = async ({ tx, id }) => {
          flushSearchAfterCommit(() => detached(async () => flushEntitySearchRepairs([id]), "a.b"));
        };`,
      ),
    ).toEqual([`${OWNER} is started inside a transaction callback`]);
    expect(
      reasons(
        `const flushCreated = (id) => {
          flushSearchAfterCommit(() => detached(async () => flushEntitySearchRepairs([id]), "a.b"));
        };
        await safeDb(async (tx) => {
          flushCreated(id);
        });`,
      ),
    ).toEqual([`flushCreated starts ${OWNER} inside a transaction callback`]);
    expect(
      reasons(
        `const flushCreated = (id) => {
          flushSearchAfterCommit(() => detached(async () => flushEntitySearchRepairs([id]), "a.b"));
        };
        const flushLater = (id) => flushCreated(id);
        await safeDb(async (tx) => {
          flushLater(id);
        });`,
      ),
    ).toEqual([`flushLater starts ${OWNER} inside a transaction callback`]);
    expect(
      reasons(
        `await safeDb(async (tx) => write(tx));
        flushSearchAfterCommit(() => detached(async () => flushEntitySearchRepairs([id]), "a.b"));`,
      ),
    ).toEqual([]);
  });

  test("every search flush starts after its writes commit", () => {
    const offenders = sourceFiles().flatMap((file) => {
      const sourceText = readFileSync(path.join(apiRoot, file), "utf-8");
      // Every search-work name, and every owner call, contains this text.
      return /SearchRepairs|SearchActivity|flushSearchAfterCommit/u.test(
        sourceText,
      )
        ? earlyFlushes(file, sourceText)
        : [];
    });
    expect(
      offenders.map(({ file, line, reason }) => `${file}:${line} ${reason}`),
    ).toEqual([]);
  });
});

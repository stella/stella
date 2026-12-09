import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { type Node, parseSource, walk } from "@stll/scripts/src/syntax-tree";

const apiRoot = path.resolve(import.meta.dir, "../../..");

// A search flush call by any of its names: the per-kind flushes, the generic
// queue flush, and dependency fields that carry either.
const FLUSH_CALLEE = /^flush\w*SearchRepairs$/u;
const OWNER = "flushSearchAfterCommit";
// Callbacks whose body runs inside a transaction: a flush started there runs
// before that transaction commits, whatever owner starts it. A plain handler
// transaction opens no commit-effect scope, so the owner cannot wait for it.
const TRANSACTION_CALLEE =
  /^(?:resultTx|safeDb|scopedDb|withScopedTx)$|[Tt]ransaction|[Ss]avepoint/u;
// A function handed an open transaction runs inside it.
const TRANSACTION_PARAMETER = /^(?:tx|trx|transaction)$/u;

const takesTransaction = (node: Node): boolean =>
  (node.type === "ArrowFunctionExpression" ||
    node.type === "FunctionExpression" ||
    node.type === "FunctionDeclaration") &&
  node.params.some(
    (param) =>
      param.type === "Identifier" && TRANSACTION_PARAMETER.test(param.name),
  );

// Files that define the flushes rather than start one after a write.
const DEFINITIONS = new Set([
  "src/lib/search/projection-repair-flush.ts",
  "src/lib/search/projection-repair-queue.ts",
]);

// Flushes awaited in line, each after the caller's own transaction has
// committed and outside any request receipt.
const AWAITED_AFTER_OWN_COMMIT: Readonly<Record<string, string>> = {
  "src/lib/workspace-deletion.ts":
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

type Offender = { file: string; line: number; reason: string };

/** Every search flush in `sourceText` that does not start after the commit. */
export const earlyFlushes = (file: string, sourceText: string): Offender[] => {
  const parsed = parseSource(file, sourceText);
  const offenders: Offender[] = [];
  walk(parsed.program, (node, ancestors) => {
    // A flush renamed on the way in would hide its calls from this census.
    if (
      node.type === "Property" &&
      ancestors.at(-1)?.type === "ObjectPattern" &&
      node.key.type === "Identifier" &&
      FLUSH_CALLEE.test(node.key.name) &&
      node.value.type === "Identifier" &&
      !FLUSH_CALLEE.test(node.value.name)
    ) {
      offenders.push({
        file,
        line: parsed.locate(node.start).line,
        reason: `${node.key.name} is renamed to ${node.value.name}; keep a flush…SearchRepairs name`,
      });
    }
    const name = calleeName(node);
    if (name === undefined || !("start" in node)) {
      return;
    }
    const line = parsed.locate(node.start).line;
    const enclosing = ancestors.map(calleeName);
    if (FLUSH_CALLEE.test(name)) {
      if (!enclosing.includes(OWNER) && !(file in AWAITED_AFTER_OWN_COMMIT)) {
        offenders.push({
          file,
          line,
          reason: `${name} is called outside ${OWNER}`,
        });
      }
      return;
    }
    if (
      name === OWNER &&
      (enclosing.some(
        (callee) => callee !== undefined && TRANSACTION_CALLEE.test(callee),
      ) ||
        ancestors.some(takesTransaction))
    ) {
      offenders.push({
        file,
        line,
        reason: `${OWNER} is started inside a transaction callback`,
      });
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

describe("search flush after commit census", () => {
  test("fixtures prove an early flush fails the census", () => {
    expect(
      earlyFlushes(
        "fixture.ts",
        `detached(async () => flushContactSearchRepairs([id]), "a.b");`,
      ).map(({ reason }) => reason),
    ).toEqual([`flushContactSearchRepairs is called outside ${OWNER}`]);
    expect(
      earlyFlushes(
        "fixture.ts",
        `const run = ({ flushEntitySearchRepairs: flush }) => flush([id]);`,
      ).map(({ reason }) => reason),
    ).toEqual([
      "flushEntitySearchRepairs is renamed to flush; keep a flush…SearchRepairs name",
    ]);
    expect(
      earlyFlushes(
        "fixture.ts",
        `await safeDb(async (tx) => {
          flushSearchAfterCommit(() => detached(async () => deps.flushEntitySearchRepairs([id]), "a.b"));
        });`,
      ).map(({ reason }) => reason),
    ).toEqual([`${OWNER} is started inside a transaction callback`]);
    expect(
      earlyFlushes(
        "fixture.ts",
        `const write = async (tx) => {
          flushSearchAfterCommit(() => detached(async () => flushEntitySearchRepairs([id]), "a.b"));
        };`,
      ).map(({ reason }) => reason),
    ).toEqual([`${OWNER} is started inside a transaction callback`]);
    expect(
      earlyFlushes(
        "fixture.ts",
        `await safeDb(async (tx) => write(tx));
        flushSearchAfterCommit(() => detached(async () => flushEntitySearchRepairs([id]), "a.b"));`,
      ),
    ).toEqual([]);
  });

  test("every search flush starts after its writes commit", () => {
    const offenders = sourceFiles().flatMap((file) => {
      const sourceText = readFileSync(path.join(apiRoot, file), "utf-8");
      // Every flush name, and every owner call, contains this text.
      return /SearchRepairs|flushSearchAfterCommit/u.test(sourceText)
        ? earlyFlushes(file, sourceText)
        : [];
    });
    expect(
      offenders.map(({ file, line, reason }) => `${file}:${line} ${reason}`),
    ).toEqual([]);
  });
});

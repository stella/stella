// A job that reads its oldest due rows with a limit gets past the rows that
// stay due.
//
// A row whose work fails or is refused is still due on the next run. Read
// oldest first with a limit, enough of them fill every run and nothing behind
// them is reached, while each run looks complete. A bounded read of rows that
// a passed time makes due therefore does one of these:
//
//   - is the page `walkDueRows` (lib/scheduler/due-row-walk.ts) reads, which
//     starts each run where the last one stopped;
//   - compares a time the job moves on for a row it could not finish
//     (`nextAttemptAt`, `checkedAt`, `reconcileAfter`, ...);
//   - says directly above the read why no row stays:
//       // due-rows: <reason>
//
// Flagged:
//   db.select().from(uploads).where(lte(uploads.expiresAt, now)).limit(50)
//   readCursorPage(tx.select().from(uploads).where(expiredBy(cutoff)), options)
// Allowed:
//   db.select().from(jobs).where(lte(jobs.nextAttemptAt, now)).limit(50)
//
// Detection is single-file: a column named `...At`, `...Until` or `...After`
// on the earlier side of `lt`, `lte`, `gt`, `gte`, of `<` or `>` in a `sql`
// template, or of a function of the file that compares its argument so. The
// comparison stands in the read or in a constant or function the read reaches
// by name. One built in another file goes unreported, and so does a limit of
// one row.

import type { Plugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  everyNode,
  filenameForContext,
  getPropertyName,
  isAstNode,
  isIdentifier,
  isSpecificReason,
  unwrapExpression,
} from "./utils.ts";
import type { AstNode } from "./utils.ts";

const RULE_NAME = "due-rows-in-laps";
const WALKER = "walkDueRows";
const PAGE_READER = "readPage";
const REASON_PREFIX = "due-rows:";
const TIME_COLUMN = /(?:At|Until|After)$/u;
const MOVED_ON_COLUMN = /attempt|check|reconcile|retry/iu;
/** The argument of each comparison that a passed time is above. */
const COMPARED_ARGUMENT: ReadonlyMap<string, number> = new Map([
  ["lt", 0],
  ["lte", 0],
  ["gt", 1],
  ["gte", 1],
]);
/** Readers that take their row limit as an option, not as `.limit(...)`. */
const LIMITED_READERS: ReadonlySet<string> = new Set([
  "readCursorPage",
  "withSkipLockedBatch",
]);

/** `${column} <= ...` and `... >= ${column}` in a `sql` template. */
const COMPARED_AFTER = /^\s*<=?(?!>)/u;
const COMPARED_BEFORE = /(?:^|[^-<>])>=?\s*$/u;

const textOf = (quasi: unknown): string => {
  const value = isAstNode(quasi) ? quasi.value : null;
  return typeof value === "object" &&
    value !== null &&
    "raw" in value &&
    typeof value.raw === "string"
    ? value.raw
    : "";
};

const templateOperands = (template: unknown): unknown[] => {
  if (
    !isAstNode(template) ||
    template.type !== "TemplateLiteral" ||
    !Array.isArray(template.expressions) ||
    !Array.isArray(template.quasis)
  ) {
    return [];
  }
  const texts = template.quasis.map(textOf);
  return template.expressions.filter(
    (_, index) =>
      COMPARED_AFTER.test(texts.at(index + 1) ?? "") ||
      COMPARED_BEFORE.test(texts.at(index) ?? ""),
  );
};

/** Which argument of a function of the file it compares with a passed time. */
type Helpers = ReadonlyMap<string, number>;

/** The values the nodes require to have passed. */
const passedOperands = (
  nodes: readonly AstNode[],
  helpers: Helpers,
): AstNode[] =>
  nodes
    .flatMap((node): unknown[] => {
      if (node.type === "TaggedTemplateExpression") {
        return isIdentifier(node.tag, "sql")
          ? templateOperands(node.quasi)
          : [];
      }
      if (
        node.type !== "CallExpression" ||
        !isIdentifier(node.callee) ||
        !Array.isArray(node.arguments)
      ) {
        return [];
      }
      const index =
        COMPARED_ARGUMENT.get(node.callee.name) ??
        helpers.get(node.callee.name);
      return index === undefined ? [] : [node.arguments.at(index)];
    })
    .flatMap((operand) => unwrapExpression(operand) ?? []);

/** The names of the time columns the nodes require to have passed. */
const comparedTimes = (nodes: readonly AstNode[], helpers: Helpers): string[] =>
  passedOperands(nodes, helpers).flatMap((operand) => {
    const name =
      operand.type === "MemberExpression"
        ? getPropertyName(operand.property)
        : null;
    return name !== null && TIME_COLUMN.test(name) ? [name] : [];
  });

const isLimitedRead = (node: AstNode): boolean => {
  if (node.type !== "CallExpression") {
    return false;
  }
  if (isIdentifier(node.callee)) {
    return LIMITED_READERS.has(node.callee.name);
  }
  const callee = unwrapExpression(node.callee);
  if (
    callee?.type !== "MemberExpression" ||
    getPropertyName(callee.property) !== "limit" ||
    !Array.isArray(node.arguments)
  ) {
    return false;
  }
  const limit = unwrapExpression(node.arguments.at(0));
  return limit !== null && !(limit.type === "Literal" && limit.value === 1);
};

/** What a file declares: each constant's value and each function, by name. */
type Declarations = ReadonlyMap<string, AstNode>;

const declarationsIn = (nodes: readonly AstNode[]): Declarations => {
  const declarations = new Map<string, AstNode>();
  for (const node of nodes) {
    if (!isIdentifier(node.id)) {
      continue;
    }
    if (node.type === "FunctionDeclaration") {
      declarations.set(node.id.name, node);
    } else if (node.type === "VariableDeclarator" && isAstNode(node.init)) {
      declarations.set(node.id.name, node.init);
    }
  }
  return declarations;
};

const helpersIn = (declarations: Declarations): Helpers => {
  const helpers = new Map<string, number>();
  for (const [name, declared] of declarations) {
    if (!Array.isArray(declared.params)) {
      continue;
    }
    const operands = passedOperands(everyNode(declared.body), new Map());
    const index = declared.params.findIndex(
      (parameter) =>
        isIdentifier(parameter) &&
        operands.some((operand) => isIdentifier(operand, parameter.name)),
    );
    if (index !== -1) {
      helpers.set(name, index);
    }
  }
  return helpers;
};

/** The nodes, and those of every declaration they reach by name. */
const withDeclarations = (
  root: AstNode,
  declarations: Declarations,
): AstNode[] => {
  const reached: AstNode[] = [];
  const followed = new Set<string>();
  const pending = [root];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const nodes = everyNode(next);
    const labels = new Set(
      nodes.flatMap((node) => {
        if (node.type === "MemberExpression" && node.computed !== true) {
          return [node.property];
        }
        return node.type === "Property" && node.shorthand !== true
          ? [node.key]
          : [];
      }),
    );
    for (const node of nodes) {
      reached.push(node);
      if (!isIdentifier(node) || labels.has(node) || followed.has(node.name)) {
        continue;
      }
      followed.add(node.name);
      const declared = declarations.get(node.name);
      if (declared !== undefined) {
        pending.push(declared);
      }
    }
  }
  return reached;
};

/** Every node of the reads a `walkDueRows` call takes its pages from. */
const walkedNodes = (
  nodes: readonly AstNode[],
  declarations: Declarations,
): ReadonlySet<AstNode> =>
  new Set(
    nodes
      .filter(
        (node) =>
          node.type === "CallExpression" && isIdentifier(node.callee, WALKER),
      )
      .flatMap((walk) => everyNode(walk.arguments))
      .flatMap((node) =>
        node.type === "Property" &&
        getPropertyName(node.key) === PAGE_READER &&
        isAstNode(node.value)
          ? withDeclarations(node.value, declarations)
          : [],
      ),
  );

/** The plugin; a test passes the lines a change touched. */
export const createDueRowsPlugin = (enforcesLine = guardEnforcesLine) =>
  ({
    meta: { name: RULE_NAME },
    rules: {
      [RULE_NAME]: {
        meta: {
          type: "problem",
          schema: [],
          messages: {
            sameRowsFirst:
              "Rows that stay due fill this limit on every run, and nothing " +
              "behind them is reached. Go through them with `walkDueRows` " +
              "(lib/scheduler/due-row-walk.ts), order by an attempt time the " +
              "job moves on, or say above the read why no row stays " +
              "(`// due-rows: <reason>`).",
          },
        },
        createOnce(context) {
          return {
            Program(program: unknown) {
              if (!isAstNode(program)) {
                return;
              }
              const nodes = everyNode(program);
              const reads = nodes.filter(isLimitedRead);
              if (reads.length === 0) {
                return;
              }
              const declarations = declarationsIn(nodes);
              const helpers = helpersIn(declarations);
              const walked = walkedNodes(nodes, declarations);
              const { sourceCode } = context;
              const lineOf = (offset: number) =>
                sourceCode.getLocFromIndex(offset).line;
              const comments = new Map<number, string>();
              for (const comment of sourceCode.getAllComments()) {
                comments.set(lineOf(comment.range[0]), comment.value.trim());
              }
              const hasReasonAbove = (line: number): boolean => {
                for (let above = line - 1; ; above -= 1) {
                  const comment = comments.get(above);
                  if (comment === undefined) {
                    return false;
                  }
                  if (comment.startsWith(REASON_PREFIX)) {
                    return isSpecificReason(
                      comment.slice(REASON_PREFIX.length).trim(),
                    );
                  }
                }
              };
              // First-week rollout: only reads this change touched
              // (scripts/guard-rollouts/due-rows-in-laps.json).
              const file = filenameForContext(context);
              const isEnforced = (first: number, last: number): boolean => {
                for (let line = first; line <= last; line += 1) {
                  if (enforcesLine({ guard: RULE_NAME, file, line })) {
                    return true;
                  }
                }
                return false;
              };

              for (const node of reads) {
                if (walked.has(node)) {
                  continue;
                }
                const times = comparedTimes(
                  withDeclarations(node, declarations),
                  helpers,
                );
                const first = lineOf(node.range[0]);
                if (
                  times.length > 0 &&
                  !times.some((name) => MOVED_ON_COLUMN.test(name)) &&
                  !hasReasonAbove(first) &&
                  isEnforced(first, lineOf(node.range[1] - 1))
                ) {
                  context.report({ node, messageId: "sameRowsFirst" });
                }
              }
            },
          };
        },
      },
    },
  }) satisfies Plugin;

export default createDueRowsPlugin();

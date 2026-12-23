// A job that reads its oldest due rows with a limit gets past the rows that
// stay due.
//
// A row whose work fails or is refused is still due on the next run. Read
// oldest first with a limit, enough of them fill every run and nothing behind
// them is reached, while each run looks complete. A bounded read of rows that
// a passed time makes due therefore does one of these:
//
//   - runs in a file that goes through its rows with `walkDueRows`
//     (lib/scheduler/due-row-walk.ts), which starts each run where the last
//     one stopped;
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
// Detection is single-file: `lt` and `lte` on a column named `...At`,
// `...Until` or `...After`, in the read itself or in a constant or function
// the read names. A comparison written as raw SQL goes unreported, and so
// does a limit of one row.

import type { Plugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  everyNode,
  filenameForContext,
  getPropertyName,
  isAstNode,
  isIdentifier,
  unwrapExpression,
} from "./utils.ts";
import type { AstNode } from "./utils.ts";

const RULE_NAME = "due-rows-in-laps";
const WALKER = "walkDueRows";
const REASON_PREFIX = "due-rows:";
const MIN_REASON_WORDS = 3;
const TIME_COLUMN = /(?:At|Until|After)$/u;
const MOVED_ON_COLUMN = /attempt|check|reconcile|retry/iu;
/** Readers that take their row limit as an option, not as `.limit(...)`. */
const LIMITED_READERS: ReadonlySet<string> = new Set([
  "readCursorPage",
  "withSkipLockedBatch",
]);

/** The names of the time columns the nodes compare with `lt` or `lte`. */
const comparedTimes = (nodes: readonly AstNode[]): string[] =>
  nodes.flatMap((node) => {
    if (
      node.type !== "CallExpression" ||
      !(isIdentifier(node.callee, "lt") || isIdentifier(node.callee, "lte")) ||
      !Array.isArray(node.arguments)
    ) {
      return [];
    }
    const column = unwrapExpression(node.arguments.at(0));
    const name =
      column?.type === "MemberExpression"
        ? getPropertyName(column.property)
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

const isWalk = (node: AstNode): boolean =>
  node.type === "CallExpression" && isIdentifier(node.callee, WALKER);

/** What each constant and function of the file compares, by its name. */
const comparedTimesByName = (
  nodes: readonly AstNode[],
): ReadonlyMap<string, string[]> => {
  const times = new Map<string, string[]>();
  for (const node of nodes) {
    if (node.type === "VariableDeclarator" && isIdentifier(node.id)) {
      times.set(node.id.name, comparedTimes(everyNode(node.init)));
    }
  }
  return times;
};

const isReason = (comment: string): boolean =>
  comment
    .slice(REASON_PREFIX.length)
    .split(/\s/u)
    .filter((word) => word !== "").length >= MIN_REASON_WORDS;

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
              if (nodes.some(isWalk)) {
                return;
              }
              const timesByName = comparedTimesByName(nodes);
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
                    return isReason(comment);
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

              for (const node of nodes) {
                if (!isLimitedRead(node)) {
                  continue;
                }
                const read = everyNode(node);
                const times = [
                  ...comparedTimes(read),
                  ...read.flatMap((part) =>
                    isIdentifier(part)
                      ? (timesByName.get(part.name) ?? [])
                      : [],
                  ),
                ];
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

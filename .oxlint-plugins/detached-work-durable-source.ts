// Detached work says what makes up for it when its process ends.
//
// `detached(work, label)` starts work nobody waits for. A deployment or a
// crash between the commit and that work loses it without an error, so a
// request handler that detaches names, directly above the call, either
//
//   // recovered-by: <scheduler task>   the task that finds the owed work in
//                                       the database and does it again
//   // loss-ok: <reason>                why nothing is owed when it is lost
//
// The task is checked against `task-names.json`, so a renamed or removed task
// does not leave the comment behind. Work that is owed and has no such task
// belongs in a row or an outbox written in the transaction that causes it.
//
// Flagged:
//   detached(async () => notify(users), "tasks.notify");
//   // recovered-by: tasks.unknownTask
//   detached(async () => notify(users), "tasks.notify");
// Allowed:
//   // recovered-by: search.repairProjections
//   detached(async () => flushRepairs(ids), "entities.flush-repairs");
//   // loss-ok: the next page load warms the same cache
//   detached(async () => warm(id), "workspaces.warm");
//
// The handlers, and the modules that start shared work for them, answer for
// every call. Where another module is checked with `{ "calls":
// "after-commit" }`, only work started inside an `afterCommit` callback is
// held to this: that is work a committed write leaves behind.
//
// Syntax only: that the named task really covers this work, or that the
// reason holds, is for the reviewer.

import type { ESTree, Plugin } from "@oxlint/plugins";

import schedulerTasks from "../apps/api/src/lib/scheduler/task-names.json" with { type: "json" };
import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import { filenameForContext, isIdentifier, isSpecificReason } from "./utils.ts";

const RULE_NAME = "detached-work-durable-source";
const RECOVERED_BY_PREFIX = "recovered-by:";
const LOSS_OK_PREFIX = "loss-ok:";
const TASK_NAMES: ReadonlySet<string> = new Set(schedulerTasks.names);

type Answer = "accepted" | "unknownTask" | "vagueReason";

const answerOf = (comment: string): Answer | null => {
  const text = comment.trim();
  if (text.startsWith(RECOVERED_BY_PREFIX)) {
    return TASK_NAMES.has(text.slice(RECOVERED_BY_PREFIX.length).trim())
      ? "accepted"
      : "unknownTask";
  }
  if (text.startsWith(LOSS_OK_PREFIX)) {
    return isSpecificReason(text.slice(LOSS_OK_PREFIX.length).trim())
      ? "accepted"
      : "vagueReason";
  }
  return null;
};

const AFTER_COMMIT = "after-commit";

/** Whether the call runs in a function handed to `afterCommit`. */
const startsAfterCommit = (call: ESTree.CallExpression): boolean => {
  for (
    let node: ESTree.Node | null | undefined = call.parent;
    node;
    node = node.parent
  ) {
    if (
      node.type === "CallExpression" &&
      isIdentifier(node.callee) &&
      node.callee.name === "afterCommit"
    ) {
      return true;
    }
  }
  return false;
};

/** The plugin; a test passes the lines a change touched. */
export const createDetachedWorkPlugin = (enforcesLine = guardEnforcesLine) =>
  ({
    meta: { name: RULE_NAME },
    rules: {
      [RULE_NAME]: {
        meta: {
          type: "problem",
          schema: [
            {
              type: "object",
              properties: { calls: { enum: ["all", AFTER_COMMIT] } },
              additionalProperties: false,
            },
          ],
          messages: {
            missingSource:
              "Detached work is lost when its process ends. Directly above the " +
              "call, name the scheduler task that does it again " +
              "(`// recovered-by: <task>`) or why nothing is owed " +
              "(`// loss-ok: <reason>`). With neither, write the work as a row " +
              "in the transaction that causes it.",
            unknownTask:
              "`recovered-by` names no scheduler task. Use a name listed in " +
              "apps/api/src/lib/scheduler/task-names.json.",
            vagueReason:
              "`loss-ok` needs a specific reason of at least 12 characters: " +
              "what the reader or a later step still gets when this is lost.",
          },
        },
        createOnce(context) {
          let ownLineComments = new Map<number, string>();
          let onlyAfterCommit = false;
          return {
            before() {
              ownLineComments = new Map();
              const options: unknown = context.options.at(0);
              onlyAfterCommit =
                typeof options === "object" &&
                options !== null &&
                "calls" in options &&
                options.calls === AFTER_COMMIT;
            },
            Program() {
              const { sourceCode } = context;
              for (const comment of sourceCode.getAllComments()) {
                if (comment.type !== "Line") {
                  continue;
                }
                const { line, column } = sourceCode.getLocFromIndex(
                  comment.range[0],
                );
                const before = sourceCode.text.slice(
                  comment.range[0] - column,
                  comment.range[0],
                );
                if (before.trim() === "") {
                  ownLineComments.set(line, comment.value);
                }
              }
            },
            CallExpression(node) {
              if (
                !isIdentifier(node.callee) ||
                node.callee.name !== "detached" ||
                (onlyAfterCommit && !startsAfterCommit(node))
              ) {
                return;
              }
              const { line } = context.sourceCode.getLocFromIndex(
                node.range[0],
              );
              let answer: Answer | null = null;
              const lines = [line];
              for (
                let above = line - 1;
                answer === null && ownLineComments.has(above);
                above -= 1
              ) {
                answer = answerOf(ownLineComments.get(above) ?? "");
                lines.push(above);
              }
              // The rollout file says which lines count: all of them, or, while a
              // widening is new, only calls whose first line, or a comment
              // above it, this change touched
              // (scripts/guard-rollouts/detached-work-durable-source.json).
              const file = filenameForContext(context);
              if (
                answer !== "accepted" &&
                lines.some((changed) =>
                  enforcesLine({ guard: RULE_NAME, file, line: changed }),
                )
              ) {
                context.report({ node, messageId: answer ?? "missingSource" });
              }
            },
          };
        },
      },
    },
  }) satisfies Plugin;

export default createDetachedWorkPlugin();

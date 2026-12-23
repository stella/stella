// A job reads the cursor it stored through one owner.
//
// A scheduler job keeps its payload between runs. A cursor in it that this
// version cannot read, met with a panic, a throwing parse or a database cast,
// fails the job on every run until somebody edits the row.
// `readStoredCursor` (lib/scheduler/due-row-walk.ts) starts a new lap with a
// warning instead.
//
// Flagged, outside a `readStoredCursor(...)` call:
//   job.payload?.["cursor"]          (any key naming a cursor, or startAfter)
//   const { cursor } = job.payload
//   v.parse(progressSchema, job.payload ?? {})
// Allowed:
//   readStoredCursor(context, { stored: job.payload?.["cursor"], decode })
//   payload?.["paused"]
// A job for which a new lap is not harmless keeps its own reader and says why
// directly above it:
//   // stored-cursor: <reason>
//
// Detection is single-file and by name: a payload handed on under another
// name goes unreported.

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

const RULE_NAME = "stored-cursor-owner";
const OWNER = "readStoredCursor";
const REASON_PREFIX = "stored-cursor:";
const PAYLOAD = "payload";
const CURSOR_KEY = /cursor|^startAfter$/iu;

/** `payload`, `job.payload` and either with a `?? fallback`. */
const isPayload = (value: unknown): boolean => {
  const node = unwrapExpression(value);
  if (node === null) {
    return false;
  }
  if (node.type === "LogicalExpression") {
    return isPayload(node.left);
  }
  return (
    isIdentifier(node, PAYLOAD) ||
    (node.type === "MemberExpression" &&
      getPropertyName(node.property) === PAYLOAD)
  );
};

const isCursorKey = (key: unknown): boolean => {
  const name = getPropertyName(key);
  return name !== null && CURSOR_KEY.test(name);
};

const takesCursorOut = (pattern: unknown): boolean =>
  isAstNode(pattern) &&
  pattern.type === "ObjectPattern" &&
  Array.isArray(pattern.properties) &&
  pattern.properties.some(
    (property) =>
      isAstNode(property) &&
      property.type === "Property" &&
      isCursorKey(property.key),
  );

const isParse = (callee: unknown): boolean => {
  const node = unwrapExpression(callee);
  return (
    isIdentifier(node, "parse") ||
    (node?.type === "MemberExpression" &&
      getPropertyName(node.property) === "parse")
  );
};

const readsCursor = (node: AstNode): boolean => {
  switch (node.type) {
    case "MemberExpression":
      return isPayload(node.object) && isCursorKey(node.property);
    case "VariableDeclarator":
      return isPayload(node.init) && takesCursorOut(node.id);
    case "CallExpression":
      return (
        isParse(node.callee) &&
        Array.isArray(node.arguments) &&
        node.arguments.some(isPayload)
      );
    default:
      return false;
  }
};

/** The plugin; a test passes the lines a change touched. */
export const createStoredCursorPlugin = (enforcesLine = guardEnforcesLine) =>
  ({
    meta: { name: RULE_NAME },
    rules: {
      [RULE_NAME]: {
        meta: {
          type: "problem",
          schema: [],
          messages: {
            ownReader:
              "A stored cursor this version cannot read would fail the job " +
              "on every run. Read it with `readStoredCursor` " +
              "(lib/scheduler/due-row-walk.ts), which starts a new lap, or " +
              "say directly above why a new lap is not harmless " +
              "(`// stored-cursor: <reason>`).",
          },
        },
        createOnce(context) {
          return {
            Program(program: unknown) {
              if (!isAstNode(program)) {
                return;
              }
              const nodes = everyNode(program);
              const reads = nodes.filter(readsCursor);
              if (reads.length === 0) {
                return;
              }
              const owned = new Set(
                nodes
                  .filter(
                    (node) =>
                      node.type === "CallExpression" &&
                      isIdentifier(node.callee, OWNER),
                  )
                  .flatMap((call) => everyNode(call.arguments)),
              );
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
              const file = filenameForContext(context);

              for (const node of reads) {
                const line = lineOf(node.range[0]);
                if (
                  !owned.has(node) &&
                  !hasReasonAbove(line) &&
                  // First-week rollout: only reads this change touched
                  // (scripts/guard-rollouts/stored-cursor-owner.json).
                  enforcesLine({ guard: RULE_NAME, file, line })
                ) {
                  context.report({ node, messageId: "ownReader" });
                }
              }
            },
          };
        },
      },
    },
  }) satisfies Plugin;

export default createStoredCursorPlugin();

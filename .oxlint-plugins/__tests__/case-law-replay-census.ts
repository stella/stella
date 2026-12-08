import { panic } from "better-result";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseSync } from "oxc-parser";

import { enclosingScopePath, functionScopePath } from "../budget-ledger.ts";
import { replayImportClosure } from "../case-law-replay-imports.ts";
import {
  getPropertyName,
  isAstNode,
  isStringLiteral,
  unwrapExpression,
} from "../utils.ts";
import type { AstNode } from "../utils.ts";
import { lintSingleRule } from "./lint-single-rule.ts";

const mayWrite = (node: unknown): boolean => {
  if (!isAstNode(node)) {
    return false;
  }
  // The rule reports raw writes through `replayRawWrite` under any local
  // name, however the module is loaded, so naming the replay write module
  // (import, import() or require) makes a file a candidate.
  if (
    isStringLiteral(node) &&
    node.value === "@/api/lib/case-law/replay-write"
  ) {
    return true;
  }
  const callee =
    node.type === "CallExpression" ? unwrapExpression(node.callee) : null;
  if (
    callee?.type === "MemberExpression" &&
    ["set", "onConflictDoUpdate", "execute", "query", "unsafe"].includes(
      getPropertyName(callee.property) ?? "",
    )
  ) {
    return true;
  }
  // `return { set, where } as const` is the same owner statement.
  const returned =
    node.type === "ReturnStatement" ? unwrapExpression(node.argument) : null;
  if (
    returned?.type === "ObjectExpression" &&
    Array.isArray(returned.properties)
  ) {
    const keys = returned.properties.map((property) =>
      isAstNode(property) && property.type === "Property"
        ? getPropertyName(property.key)
        : null,
    );
    if (keys.includes("set") && keys.includes("where")) {
      return true;
    }
  }
  return Object.entries(node).some(
    ([key, value]) =>
      key !== "parent" &&
      (Array.isArray(value) ? value.some(mayWrite) : mayWrite(value)),
  );
};

/** Candidate detection only reduces work; the same enforced rule decides debt. */
export const auditReplayWriters = async (root: string) => {
  const candidates = [...replayImportClosure(root)].flatMap((file) => {
    if (
      file === "apps/api/src/lib/case-law/replay-write.ts" ||
      file.endsWith(".test.ts")
    ) {
      return [];
    }
    const source = readFileSync(path.join(root, file), "utf-8");
    // oxlint's tree has no parenthesized nodes; the owner must read the same.
    const parsed = parseSync(file, source, {
      range: true,
      preserveParens: false,
    });
    if (parsed.errors.length > 0) {
      panic(`Cannot census ${file}`);
    }
    return mayWrite(parsed.program)
      ? [{ file, source, program: parsed.program }]
      : [];
  });
  const results = await Promise.allSettled(
    candidates.map(async ({ file, source, program }) => ({
      file,
      owners: ownerIndex(source, program),
      lines: await lintSingleRule(
        "no-unguarded-case-law-replay-write",
        source,
        { sourcePath: file, ruleOptions: { mode: "audit" } },
      ),
    })),
  );
  return results
    .flatMap((result) => {
      if (result.status === "rejected") {
        return panic("Replay writer census could not run", result.reason);
      }
      const { file, owners, lines } = result.value;
      const sites = new Map<string, number>();
      // Every report is a write: two on one line are two sites.
      for (const line of lines) {
        const [owner, ...others] = owners.byLine.get(line) ?? [];
        if (owner === undefined || others.length > 0) {
          return panic(`Replay write at ${file}:${line} has no single owner`);
        }
        if ((owners.functions.get(owner) ?? 0) > 1) {
          return panic(
            `Replay write at ${file}:${line} sits in ${owner}, a name two functions share; rename one`,
          );
        }
        sites.set(owner, (sites.get(owner) ?? 0) + 1);
      }
      return [...sites].map(([owner, count]) => ({
        file,
        owner,
        sites: count,
      }));
    })
    .toSorted(
      (a, b) => a.file.localeCompare(b.file) || a.owner.localeCompare(b.owner),
    );
};

/**
 * Owners as the rule reads them (`enclosingScopePath`): for each line, the
 * owners of the calls and returns starting on it, which is what the rule
 * reports; and how many functions carry each scope path.
 */
const ownerIndex = (source: string, program: unknown) => {
  // Ranges count UTF-16 units, as string indices do.
  const lineStarts = [0];
  for (let index = 0; index < source.length; index++) {
    if (source[index] === "\n") {
      lineStarts.push(index + 1);
    }
  }
  const lineOf = (offset: number) => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if ((lineStarts[middle] ?? 0) <= offset) {
        low = middle;
      } else {
        high = middle - 1;
      }
    }
    return low + 1;
  };
  const byLine = new Map<number, Set<string>>();
  const functions = new Map<string, number>();
  const visit = (node: unknown, parent: AstNode | null) => {
    if (!isAstNode(node)) {
      return;
    }
    // The rule reads owners through parent links; the parser sets none.
    node.parent = parent;
    const scope = functionScopePath(node);
    if (scope !== null) {
      functions.set(scope, (functions.get(scope) ?? 0) + 1);
    }
    if (node.type === "CallExpression" || node.type === "ReturnStatement") {
      const line = lineOf(node.range[0]);
      const owners = byLine.get(line) ?? new Set<string>();
      owners.add(enclosingScopePath(node));
      byLine.set(line, owners);
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "parent") {
        continue;
      }
      for (const child of Array.isArray(value) ? value : [value]) {
        visit(child, node);
      }
    }
  };
  visit(program, null);
  return { byLine, functions };
};

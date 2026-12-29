/**
 * A draft becomes an issued invoice in one place, `invoices/transition.ts`: it
 * locks the seller before it reads which numbers are free. Another writer of
 * that move could give a number twice while `invoices_seller_number_uidx` is
 * not built yet, so this scan fails when a new file moves invoices, or when a
 * payment starts to move one that is still a draft. Status writes past the
 * transitions are refused by the `no-direct-status-set` lint rule.
 */

import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import path from "node:path";

import { type Node, parseSource, walk } from "@stll/scripts/src/syntax-tree";

const SOURCE_ROOT = path.resolve(import.meta.dir, "../..");
const ISSUES = "handlers/invoices/transition.ts";
const SETTLES = "lib/billing/invoice-payments.ts";
/** Declares the lifecycles; it moves no row. */
const DECLARES = "lib/db/transition-specs.ts";

const DECLARING_MODULE = /(?:^|\/)transition-specs$/u;

/** `list.timeEntries` names another lifecycle; every other use may be invoices. */
const namesAnotherLifecycle = (
  node: Node,
  parent: Node | undefined,
): boolean => {
  if (parent?.type !== "MemberExpression" || parent.object !== node) {
    return false;
  }
  const key = parent.property;
  if (key.type === "Literal") {
    return typeof key.value === "string" && key.value !== "invoices";
  }
  return (
    !parent.computed && key.type === "Identifier" && key.name !== "invoices"
  );
};

/**
 * Uses of the list of lifecycles that can move an invoice. The list is followed
 * by its import, under any name; handing it on whole counts as a use.
 */
const countMoves = (file: string, source: string) => {
  const { program } = parseSource(file, source);
  const lists = new Set<string>();
  let moves = 0;
  walk(program, (node) => {
    if (
      node.type === "ImportDeclaration" &&
      DECLARING_MODULE.test(node.source.value)
    ) {
      for (const specifier of node.specifiers) {
        if (specifier.type !== "ImportSpecifier") {
          moves += 1;
        } else if (
          specifier.imported.type === "Identifier" &&
          specifier.imported.name === "TRANSITIONS"
        ) {
          lists.add(specifier.local.name);
        }
      }
    }
    if (
      (node.type === "ExportNamedDeclaration" ||
        node.type === "ExportAllDeclaration" ||
        node.type === "ImportExpression") &&
      node.source?.type === "Literal" &&
      typeof node.source.value === "string" &&
      DECLARING_MODULE.test(node.source.value)
    ) {
      moves += 1;
    }
  });
  walk(program, (node, ancestors) => {
    if (node.type === "ImportDeclaration" || node.type === "TSTypeQuery") {
      return "skip-children";
    }
    if (
      node.type === "Identifier" &&
      lists.has(node.name) &&
      !namesAnotherLifecycle(node, ancestors.at(-1))
    ) {
      moves += 1;
    }
    return undefined;
  });
  return moves;
};

/** The states each move in a file starts from, as written. */
const statesMovedFrom = (file: string, source: string) => {
  const states: string[] = [];
  walk(parseSource(file, source).program, (node) => {
    if (
      node.type === "Property" &&
      node.key.type === "Identifier" &&
      node.key.name === "from"
    ) {
      states.push(source.slice(node.value.start, node.value.end));
    }
  });
  return states;
};

const readSource = async (file: string) =>
  await Bun.file(path.join(SOURCE_ROOT, file)).text();

describe("one place issues an invoice", () => {
  test("only the issue and the payments move an invoice", async () => {
    const movers: string[] = [];
    for (const file of new Bun.Glob("**/*.ts").scanSync(SOURCE_ROOT)) {
      if (file.endsWith(".test.ts") || file === DECLARES) {
        continue;
      }
      const source = await readSource(file);
      if (source.includes("transition-specs") && countMoves(file, source) > 0) {
        movers.push(file);
      }
    }
    expect(movers.toSorted()).toEqual([ISSUES, SETTLES]);
  });

  test("the issue has one move, and a payment never starts from a draft", async () => {
    expect(countMoves(ISSUES, await readSource(ISSUES))).toBe(1);

    const payments = await readSource(SETTLES);
    const from = statesMovedFrom(SETTLES, payments);
    expect(from).toHaveLength(countMoves(SETTLES, payments));
    for (const states of from) {
      expect(states).toMatch(
        /^\[INVOICE_STATUS\.(FINALIZED|SENT|PAID)(, INVOICE_STATUS\.(FINALIZED|SENT|PAID))*\]$/u,
      );
    }
  });

  const FROM = 'from "@/api/lib/db/transition-specs";';

  test.each([
    `import { TRANSITIONS } ${FROM} const spec = TRANSITIONS.invoices;`,
    `import { TRANSITIONS } ${FROM} const spec = TRANSITIONS["invoices"];`,
    `import { TRANSITIONS } ${FROM} const spec = TRANSITIONS[table];`,
    `import { TRANSITIONS } ${FROM} const { invoices: spec } = TRANSITIONS;`,
    `import { TRANSITIONS } ${FROM} const all = TRANSITIONS; move(all.invoices);`,
    `import { TRANSITIONS as lifecycle } ${FROM} const spec = lifecycle.invoices;`,
    `import * as specs ${FROM} const spec = specs.TRANSITIONS.invoices;`,
    'const specs = await import("@/api/lib/db/transition-specs");',
    `export { TRANSITIONS } ${FROM}`,
    `export * ${FROM}`,
  ])("sees a new move written as %s", (source) => {
    expect(
      countMoves("sample.ts", source) || panic("The scan missed a move"),
    ).toBe(1);
  });

  test("a move of something else is none of an invoice", () => {
    expect(
      countMoves(
        "sample.ts",
        `import { TRANSITIONS } ${FROM} const spec = TRANSITIONS.timeEntries; type All = typeof TRANSITIONS;`,
      ),
    ).toBe(0);
  });
});

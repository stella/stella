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

/** `TRANSITIONS.invoices`, by member or by destructuring, under any name. */
const namesInvoiceLifecycle = (node: Node): boolean => {
  if (node.type === "MemberExpression") {
    const key = node.property;
    return (
      node.object.type === "Identifier" &&
      node.object.name.endsWith("TRANSITIONS") &&
      ((key.type === "Identifier" && key.name === "invoices") ||
        (key.type === "Literal" && key.value === "invoices"))
    );
  }
  return (
    node.type === "VariableDeclarator" &&
    node.id.type === "ObjectPattern" &&
    node.init?.type === "Identifier" &&
    node.init.name.endsWith("TRANSITIONS") &&
    node.id.properties.some(
      (property) =>
        property.type === "Property" &&
        property.key.type === "Identifier" &&
        property.key.name === "invoices",
    )
  );
};

const countMoves = (file: string, source: string) => {
  let moves = 0;
  walk(parseSource(file, source).program, (node) => {
    if (namesInvoiceLifecycle(node)) {
      moves += 1;
    }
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
      if (
        source.includes("TRANSITIONS") &&
        source.includes("invoices") &&
        countMoves(file, source) > 0
      ) {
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

  test.each([
    "const spec = DATABASE_TRANSITIONS.invoices;",
    'const spec = TRANSITIONS["invoices"];',
    "const { invoices: spec } = DATABASE_TRANSITIONS;",
  ])("sees a new move written as %s", (source) => {
    expect(
      countMoves("sample.ts", source) || panic("The scan missed a move"),
    ).toBe(1);
  });
});

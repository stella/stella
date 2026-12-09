import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule";

const lint = async (lines: readonly string[]) =>
  await lintSingleRule("no-asserted-transaction", lines.join("\n"), {
    sourcePath: "apps/api/src/handlers/example.db.test.ts",
  });

test("rejects a database or double asserted into a transaction type", async () => {
  expect(
    await lint([
      'import type { Transaction } from "@/api/db/root";',
      'import type { CitationGraphTransaction as GraphTx } from "@/api/lib/case-law/citation-graph-transaction";',
      'import type * as root from "@/api/db/root";',
      "type Tx = Transaction;",
      "type Indirect = Tx | null;",
      // The shapes the converted fixtures used.
      "const scopedDb = async (callback) => await callback(db as unknown as Transaction);",
      "const tx = { execute: async () => [] } as unknown as Transaction;",
      "const role = <Transaction>(<unknown>roleTx);",
      // Through an aliased import, a namespace, an alias and a type argument.
      "const graph = db as unknown as GraphTx<Transaction>;",
      "const qualified = db as unknown as root.Transaction;",
      "const viaAlias = db as unknown as Indirect;",
      "const wrapped = db as unknown as Promise<Transaction>;",
      // An import type, and the other write transaction types.
      'const viaImport = db as unknown as import("@/api/db/root").Transaction;',
      "const removal = db as unknown as CaseLawRemovalTransaction;",
      "const driver = db as unknown as PgTransaction<never, never, never>;",
    ]),
  ).toEqual([6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
});

test("accepts other assertions, satisfies, and the shared helpers", async () => {
  expect(
    await lint([
      'import type { Transaction } from "@/api/db/root";',
      'import { testTransaction, transactionDouble, transactionScopedDb } from "@/api/tests/helpers/test-transaction";',
      "const scopedDb = transactionScopedDb(db);",
      "const typed = testTransaction(tx);",
      "const double = transactionDouble({ execute: async () => [] });",
      "const reader = roleTx as unknown as CaseLawPublicReadTransaction;",
      "const shape = { tx } satisfies { tx: Transaction };",
      "const run = async (tx: Transaction) => await tx.execute(query);",
      // A name that only ends like one is not a transaction type.
      "const unrelated = row as unknown as BankTransaction;",
    ]),
  ).toEqual([]);
});

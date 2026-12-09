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

test("rejects a cast helper called with a transaction type argument", async () => {
  expect(
    await lint([
      'import type { Transaction } from "@/api/db/root";',
      'import { asTestRaw as raw } from "@/api/tests/helpers/test-tool-set";',
      'import * as helpers from "@/api/tests/helpers/test-tool-set";',
      "type Tx = Transaction;",
      // A bare database, as a converted test passed one.
      "const direct = asTestRaw<Transaction>(testDb);",
      "const viaAlias = asTestRaw<Tx>(db);",
      "const renamed = raw<Transaction>(db);",
      "const member = helpers.asTestRaw<Transaction>(db);",
      "const nested = asTestRaw<{ tx: Transaction }>({ tx: db });",
      "const instantiated = asTestRaw<Transaction>;",
      // An assertion is still reported beside it.
      "const asserted = db as Transaction;",
    ]),
  ).toEqual([5, 6, 7, 8, 9, 10, 11]);
});

test("rejects an untyped cast helper call and a scoped database cast or assertion", async () => {
  expect(
    await lint([
      'import type { ScopedDb } from "@/api/db/safe-db";',
      'import { asTestRaw as raw } from "@/api/tests/helpers/test-tool-set";',
      // The type comes from the parameter: a database stands in for a
      // transaction with nothing written to read.
      "const pointers = await readPointers(asTestRaw(db), [id]);",
      "const renamed = raw(db);",
      "const member = helpers.asTestRaw(db);",
      // A scoped database double hands its callback a bare database.
      "const scoped = asTestRaw<ScopedDb>(async (callback) => await callback(db));",
      "const ingestion = asTestRaw<IngestionScopedDb>(double);",
      "const asserted = double as unknown as ScopedDb;",
    ]),
  ).toEqual([3, 4, 5, 6, 7, 8]);
});

test("accepts the cast helper for other types and in the helper module", async () => {
  expect(
    await lint([
      "const row = asTestRaw<{ id: string }>(raw);",
      "const reader = asTestRaw<CaseLawPublicReadTransaction>(roleTx);",
      "const other = unrelatedCast<Transaction>(db);",
      "const untypedOther = unrelatedCast(db);",
      "const scopedName = row as unknown as ScopedDbOptions;",
    ]),
  ).toEqual([]);
  expect(
    await lintSingleRule(
      "no-asserted-transaction",
      [
        'import type { Transaction } from "@/api/db/root";',
        "export const testTransaction = (tx) => asTestRaw<Transaction>(tx);",
        "export const untyped = (tx) => asTestRaw(tx);",
      ].join("\n"),
      { sourcePath: "apps/api/src/tests/helpers/test-transaction.ts" },
    ),
  ).toEqual([]);
});

test("accepts other assertions, satisfies, and the shared helpers", async () => {
  expect(
    await lint([
      'import type { Transaction } from "@/api/db/root";',
      'import { scopedDbDouble, testTransaction, transactionDouble, transactionScopedDb } from "@/api/tests/helpers/test-transaction";',
      "const scopedDb = transactionScopedDb(db);",
      "const typed = testTransaction(tx);",
      "const double = transactionDouble({ execute: async () => [] });",
      "const scripted = scopedDbDouble(async () => page);",
      "const reader = roleTx as unknown as CaseLawPublicReadTransaction;",
      "const shape = { tx } satisfies { tx: Transaction };",
      "const run = async (tx: Transaction) => await tx.execute(query);",
      // A name that only ends like one is not a transaction type.
      "const unrelated = row as unknown as BankTransaction;",
    ]),
  ).toEqual([]);
});

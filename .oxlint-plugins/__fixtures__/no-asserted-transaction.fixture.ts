// Passive regression fixture for
// `no-asserted-transaction/no-asserted-transaction`.
/* oxlint-disable no-unjustified-double-assertion/no-unjustified-double-assertion -- fixture: the double assertions are the shapes under test */
import type { Transaction } from "@/api/db/root";
import type { CitationGraphTransaction as GraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import {
  testTransaction,
  transactionDouble,
} from "@/api/tests/helpers/test-transaction";

declare const db: { execute: () => Promise<unknown[]> };
declare const driverTransaction: { rollback: () => never };

type LocalTransaction = Transaction;

// MUST flag: a database handle typed as the transaction it does not hold.
// oxlint-disable-next-line no-asserted-transaction/no-asserted-transaction -- fixture: a database asserted into a transaction
export const asserted = db as unknown as Transaction;

// MUST flag: an aliased import of a transaction type is the same type.
// oxlint-disable-next-line no-asserted-transaction/no-asserted-transaction -- fixture: through an aliased import
export const graph = db as unknown as GraphTransaction<Transaction>;

// MUST flag: a local alias of a transaction type is the same type.
// oxlint-disable-next-line no-asserted-transaction/no-asserted-transaction -- fixture: through a local alias
export const aliased = db as unknown as LocalTransaction;

// Allowed: the driver's own transaction, typed by the helper.
// expect-clean: no-asserted-transaction/no-asserted-transaction
export const typed = testTransaction(driverTransaction);

// Allowed: a scripted double, which can be neither a database nor a
// transaction.
// expect-clean: no-asserted-transaction/no-asserted-transaction
export const double = transactionDouble({ execute: async () => [] });

// Allowed: an assertion to a read pick, which tests assert role
// transactions into; the rule names write transaction types only.
// expect-clean: no-asserted-transaction/no-asserted-transaction
export const reader = db as unknown as CaseLawPublicReadTransaction;

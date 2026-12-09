// Passive regression fixture for
// `no-asserted-transaction/no-asserted-transaction`.
//
// The rule reads an assertion's target type by name, whatever the source:
// the transaction types are declared here under the app's names and each
// assertion widens, so the fixture passes the type-aware rules on its own.
// The `as unknown as` and imported shapes are held by the rule's tests.

type Transaction = {
  readonly inTransaction: true;
  execute: () => Promise<unknown[]>;
};
type CaseLawPublicReadTransaction = { execute: () => Promise<unknown[]> };
type LocalTransaction = Transaction;

declare const handle: Transaction & { readonly pooled: true };
declare const driverTransaction: { rollback: () => never };
declare const testTransaction: (tx: { rollback: () => never }) => Transaction;
declare const transactionDouble: (double: object) => Transaction;

// MUST flag: a handle asserted into a transaction type.
// oxlint-disable-next-line no-asserted-transaction/no-asserted-transaction -- fixture: asserted into a transaction
export const asserted = handle as Transaction;

// MUST flag: a local alias of a transaction type is the same type.
// oxlint-disable-next-line no-asserted-transaction/no-asserted-transaction -- fixture: through a local alias
export const aliased = handle as LocalTransaction;

// MUST flag: a transaction type inside a type argument.
// oxlint-disable-next-line no-asserted-transaction/no-asserted-transaction -- fixture: through a type argument
export const wrapped = Promise.resolve(handle) as Promise<Transaction>;

// Allowed: the driver's own transaction, typed by the helper.
// expect-clean: no-asserted-transaction/no-asserted-transaction
export const typed = testTransaction(driverTransaction);

// Allowed: a scripted double, which can be neither a database nor a
// transaction.
// expect-clean: no-asserted-transaction/no-asserted-transaction
export const double = transactionDouble({
  execute: async () => await Promise.resolve([]),
});

// Allowed: an assertion to a read pick, which tests assert role
// transactions into; the rule names write transaction types only.
// expect-clean: no-asserted-transaction/no-asserted-transaction
export const reader = handle as CaseLawPublicReadTransaction;

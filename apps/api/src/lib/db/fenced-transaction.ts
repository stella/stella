/*
 * A transaction runner that checks something under a lock at the start of
 * every transaction (a source lease, a struck-off proceeding) decides for its
 * callers where that lock falls in the lock order. Wrapped by hand
 * (`(run) => open((tx) => lock(tx).then(() => run(tx)))`) the lock always
 * comes first, so a caller that then takes a lock ranked before it waits for
 * a lock its own holder may be waiting behind. The runner built here names
 * its fence instead: work that takes earlier-ranked locks opens its
 * transaction with `runTransactionAfter`, which takes them, then enters the
 * fence, then runs.
 */
const TRANSACTION_FENCE = Symbol("transaction-fence");

type TransactionFence<TTx> = {
  readonly open: TransactionRunner<TTx>;
  readonly enter: (tx: TTx) => Promise<void>;
};

/** A transaction runner, fenced or not. */
export type TransactionRunner<TTx> = (<T>(
  run: (tx: TTx) => Promise<T>,
) => Promise<T>) & { readonly [TRANSACTION_FENCE]?: TransactionFence<TTx> };

/** A runner that enters its fence in each transaction before the work. */
export type FencedTransactionRunner<TTx> = TransactionRunner<TTx> & {
  readonly [TRANSACTION_FENCE]: TransactionFence<TTx>;
};

/**
 * Run `work` in one transaction of `transact` that takes the locks of `first`
 * before any fence the runner, or a runner it fences, enters. `first` takes
 * locks and nothing else: no fence has been checked when it runs.
 */
export const runTransactionAfter = async <TTx, T>(
  transact: TransactionRunner<TTx>,
  first: (tx: TTx) => Promise<void>,
  work: (tx: TTx) => Promise<T>,
): Promise<T> => {
  const fence = transact[TRANSACTION_FENCE];
  if (fence === undefined) {
    return await transact(async (tx) => {
      await first(tx);
      return await work(tx);
    });
  }
  return await runTransactionAfter(fence.open, first, async (tx) => {
    await fence.enter(tx);
    return await work(tx);
  });
};

/** The one way to build a runner that locks before its callers' work. */
export const fenceTransactions = <TTx>({
  open,
  enter,
}: TransactionFence<TTx>): FencedTransactionRunner<TTx> => {
  const runner = async <T>(run: (tx: TTx) => Promise<T>): Promise<T> =>
    await open(async (tx) => {
      await enter(tx);
      return await run(tx);
    });
  runner[TRANSACTION_FENCE] = { open, enter };
  return runner;
};

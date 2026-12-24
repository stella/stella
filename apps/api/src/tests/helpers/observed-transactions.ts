import { Result } from "better-result";
import type { SQL } from "bun";

/** A transaction about to commit, as it names itself. */
export type ObservedTransaction = {
  /** The top-level ID its rows carry; a savepoint's rows carry their own. */
  xid: string;
  /** Every table it tried to write to, rolled-back savepoints included. */
  tables: readonly string[];
};

/** Told, in the caller's context, of what one transaction or statement wrote. */
type TransactionListener = {
  committing: (transaction: ObservedTransaction) => void;
  /** A statement outside a transaction: it names neither itself nor a table. */
  unnamed: () => void;
};

let listener: (() => TransactionListener | null) | undefined;

/** `open` runs in the context that starts a transaction; null looks away. */
export const listenToTransactions = (
  open: () => TransactionListener | null,
): void => {
  listener = open;
};

/** Reads statistics the session keeps for itself, so it scans no row. */
const OWN_WRITES = `
  SELECT pg_current_xact_id()::text AS xid,
    format('%I.%I', namespaces.nspname, tables.relname) AS name
  FROM pg_catalog.pg_class tables
  JOIN pg_catalog.pg_namespace namespaces
    ON namespaces.oid = tables.relnamespace
  WHERE pg_current_xact_id_if_assigned() IS NOT NULL
    AND tables.relkind = 'r'
    AND pg_stat_get_xact_tuples_inserted(tables.oid)
      + pg_stat_get_xact_tuples_updated(tables.oid)
      + pg_stat_get_xact_tuples_deleted(tables.oid) > 0`;

type Run = (statement: string) => Promise<readonly unknown[]>;

const textField = (row: unknown, key: "name" | "xid"): string => {
  const value: unknown =
    typeof row === "object" && row !== null ? Reflect.get(row, key) : undefined;
  return typeof value === "string" ? value : "";
};

/** Asks an open transaction what it wrote, as its last statement. */
export const tellWrites = async (
  told: TransactionListener | null,
  run: Run,
): Promise<void> => {
  if (told === null) {
    return;
  }
  // A transaction whose statement failed answers nothing and commits nothing.
  const rows = await Result.tryPromise(async () => await run(OWN_WRITES));
  if (rows.isErr() || rows.value.length === 0) {
    return;
  }
  told.committing({
    tables: rows.value.map((row) => textField(row, "name")),
    xid: textField(rows.value[0], "xid"),
  });
};

export const openListener = (): TransactionListener | null =>
  listener?.() ?? null;

const WRITES = /^\s*(?:insert|update|delete|merge|truncate|with)\b/iu;

export const tellStatement = (statement: unknown): void => {
  if (typeof statement === "string" && WRITES.test(statement)) {
    openListener()?.unnamed();
  }
};

/** A client whose transactions and single statements are listened to. */
export const observeSqlTransactions = (client: SQL): SQL => {
  const begin = client.begin.bind(client);
  const observedBegin = async <const T>(
    ...args:
      | [callback: SQL.TransactionContextCallback<T>]
      | [options: string, callback: SQL.TransactionContextCallback<T>]
  ): Promise<SQL.ContextCallbackResult<T>> => {
    const told = openListener();
    const observed =
      (run: SQL.TransactionContextCallback<T>) =>
      async (transaction: SQL.TransactionSQL) => {
        const result = await run(transaction);
        await tellWrites(told, async (text) => await transaction.unsafe(text));
        return result;
      };
    return args.length === 1
      ? await begin(observed(args[0]))
      : await begin(args[0], observed(args[1]));
  };
  for (const name of ["begin", "transaction"] as const) {
    Object.defineProperty(client, name, {
      configurable: true,
      value: observedBegin,
    });
  }
  const unsafe = client.unsafe.bind(client);
  Object.defineProperty(client, "unsafe", {
    configurable: true,
    value: (...args: Parameters<SQL["unsafe"]>) => {
      tellStatement(args[0]);
      return unsafe(...args);
    },
  });
  return client;
};

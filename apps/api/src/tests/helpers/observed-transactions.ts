import { Result } from "better-result";
import type { SQL } from "bun";

/** A transaction about to commit, as it names itself. */
export type ObservedTransaction = {
  /** The top-level ID its rows carry; a savepoint's rows carry their own. */
  xid: string | null;
  /** Every table it tried to write to, rolled-back savepoints included. */
  tables: readonly string[];
};

/** Told, in the caller's context, of what one transaction or statement wrote. */
type TransactionListener = {
  committing: (transaction: ObservedTransaction) => void;
  /** A statement outside a transaction: it names neither itself nor a table. */
  unnamed: () => void;
};

let listener: ((kind: WriteKind) => TransactionListener | null) | undefined;

export type WriteKind = "statement" | "transaction";

/** `open` runs in the context that starts the write; null looks away. */
export const listenToTransactions = (
  open: (kind: WriteKind) => TransactionListener | null,
): void => {
  listener = open;
};

/**
 * The tables this transaction changed, by statistics its session keeps for
 * itself, so it scans no row. Those counts reach back to the last time the
 * session passed them on: it is asked to do so after every transaction, and
 * a table counts only while this transaction holds it for writing.
 */
const OWN_WRITES = `
  SELECT pg_current_xact_id()::text AS xid,
    format('%I.%I', namespaces.nspname, tables.relname) AS name
  FROM pg_catalog.pg_locks locks
  JOIN pg_catalog.pg_class tables ON tables.oid = locks.relation
  JOIN pg_catalog.pg_namespace namespaces
    ON namespaces.oid = tables.relnamespace
  WHERE pg_current_xact_id_if_assigned() IS NOT NULL
    AND (SELECT pg_stat_force_next_flush()::text) IS NOT NULL
    AND locks.pid = pg_backend_pid()
    AND locks.mode IN ('RowExclusiveLock', 'AccessExclusiveLock')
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

export const openListener = (kind: WriteKind): TransactionListener | null =>
  listener?.(kind) ?? null;

const WRITES = /^\s*(?:insert|update|delete|merge|truncate|with)\b/iu;

export const isWriteStatement = (statement: unknown): statement is string =>
  typeof statement === "string" && WRITES.test(statement);

const WRITTEN_TABLE =
  /^\s*(?:insert\s+into|update|delete\s+from)\s+(?:"?(\w+)"?\.)?"?(\w+)"?/iu;

/** Tells of a single statement by its text: the table it names, if one. */
const tellStatement = (statement: unknown): void => {
  if (!isWriteStatement(statement)) {
    return;
  }
  const told = openListener("statement");
  const [, schema = "public", table] = WRITTEN_TABLE.exec(statement) ?? [];
  if (table === undefined) {
    told?.unnamed();
    return;
  }
  // Without its own ID, no row can be told to be its.
  told?.committing({ tables: [`${schema}.${table}`], xid: null });
};

/** A client whose transactions and single statements are listened to. */
export const observeSqlTransactions = (client: SQL): SQL => {
  const begin = client.begin.bind(client);
  const observedBegin = async <const T>(
    ...args:
      | [callback: SQL.TransactionContextCallback<T>]
      | [options: string, callback: SQL.TransactionContextCallback<T>]
  ): Promise<SQL.ContextCallbackResult<T>> => {
    const told = openListener("transaction");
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

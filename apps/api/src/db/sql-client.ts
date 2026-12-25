// The one owner of Bun SQL clients and the drizzle databases on top of them.
//
// Bun 1.4.4 decodes every Postgres int8 as a string unless the client is
// constructed with `bigint: true`; drizzle sets that option after
// construction, which no longer takes effect. A string int8 compares
// lexically ("10" < "9"), so every client is built here with `bigint: true`,
// and int8 columns decode to their declared mode: a BigInt, or a Number
// proven to be a safe integer. Lint (`sql-client-owner`) refuses `new SQL`
// and drizzle's bun-sql factory anywhere else.

import { panic, Result, TaggedError } from "better-result";
import { SQL } from "bun";
import type { AnyRelations, EmptyRelations } from "drizzle-orm";
import { bunSqlPgCodecs, drizzle } from "drizzle-orm/bun-sql/postgres";
import type { DrizzlePgConfig, PgCodecs } from "drizzle-orm/pg-core";

import {
  createDatabasePasswords,
  type DatabaseLoginAttempt,
  type LoginOutcome,
} from "@/api/db/database-password";
import { forceClosePool } from "@/api/db/sql-close";
import { instrumentQueryOrigins } from "@/api/lib/db-query-counter";
import { scopeTransactions } from "@/api/lib/db/transaction-scopes";
import { isPgError, PG_ERROR } from "@/api/lib/pg-error";
import { withTimeout } from "@/api/lib/with-timeout";

/** Options of a Postgres client; `bigint` is always on and cannot be turned off. */
export type SqlClientOptions = Omit<SQL.PostgresOrMySQLOptions, "bigint">;

/** One login of its own, closed at once; no client of the process shares it. */
export const attemptDatabaseLogin = async ({
  url,
  password,
  timeoutMs,
}: DatabaseLoginAttempt): Promise<LoginOutcome> => {
  const client = new SQL({
    url,
    password,
    max: 1,
    bigint: true,
  });
  const login = await Result.tryPromise({
    try: async () => {
      // A client that cannot be closed leaves the password undecided.
      try {
        await withTimeout(
          async () => {
            await client`SELECT 1`;
          },
          { label: "database password login", timeoutMs },
        );
      } finally {
        await forceClosePool(client);
      }
    },
    catch: (cause) => cause,
  });
  if (login.isOk()) {
    return { type: "accepted" };
  }
  return isPgError(login.error, PG_ERROR.INVALID_PASSWORD)
    ? { type: "refused", refusal: login.error }
    : { type: "undecided" };
};

let passwordFor: ReturnType<typeof createDatabasePasswords> | undefined;

const livePassword = ({ url, password }: SqlClientOptions) => {
  if (url === undefined || password !== undefined) {
    return {};
  }
  passwordFor ??= createDatabasePasswords({ logIn: attemptDatabaseLogin });
  const source = passwordFor(url.toString());
  return source === undefined ? {} : { password: source };
};

/**
 * A Bun SQL client whose int8 values decode as BigInt, and whose every
 * transaction and savepoint, on the client or a session it reserves, opens
 * its commit-effect scope (`scopeTransactions`).
 */
export const createSqlClient = (options: SqlClientOptions): SQL =>
  scopeTransactions(
    new SQL({ ...options, ...livePassword(options), bigint: true }),
  );

/** An int8 value in `mode: "number"`: a Number only when it is a safe integer. */
export const int8ToSafeNumber = (value: unknown): number => {
  const decoded =
    typeof value === "bigint" || typeof value === "string"
      ? Number(value)
      : value;
  if (typeof decoded !== "number" || !Number.isSafeInteger(decoded)) {
    return panic(
      `int8 value ${String(value)} is not a safe integer; declare the column in mode "bigint"`,
    );
  }
  return decoded;
};

/** An int8 value in `mode: "bigint"`. */
export const int8ToBigInt = (value: unknown): bigint => {
  if (typeof value === "bigint") {
    return value;
  }
  if (typeof value === "string" && /^-?\d+$/u.test(value)) {
    return BigInt(value);
  }
  return panic(`int8 value ${String(value)} is not an integer`);
};

/** `codecs` with int8 decoded to each column's declared mode. */
export const withInt8Decoders = (codecs: PgCodecs): PgCodecs => ({
  ...codecs,
  bigint: { ...codecs.bigint, normalize: int8ToBigInt },
  bigserial: { ...codecs.bigserial, normalize: int8ToBigInt },
  "bigint:number": { ...codecs["bigint:number"], normalize: int8ToSafeNumber },
  "bigserial:number": {
    ...codecs["bigserial:number"],
    normalize: int8ToSafeNumber,
  },
});

/** Refuses a client contract mismatch before a JSON parameter reaches SQL. */
export class SqlClientCodecError extends TaggedError("SqlClientCodecError")<{
  message: string;
  field: "json";
  cause?: unknown;
}> {}

const jsonCodecFailure = (cause?: unknown) =>
  new SqlClientCodecError({
    message:
      "Expected a Bun SQL client from createSqlClient with a working sql.json binder",
    field: "json",
    cause,
  });

/** drizzle's bun-sql codecs, with the client binding checked before any query. */
const stellaPgCodecs = (client: SQL): PgCodecs => {
  const probe = Result.try({
    try: () => {
      const json: unknown = Reflect.get(client, "json");
      if (typeof json !== "function") {
        return false;
      }
      // Binding a JSON parameter is local. Check wrappers that expose a
      // callable method but cannot make the parameter it must produce.
      Reflect.apply(json, client, [[]]);
      return true;
    },
    catch: jsonCodecFailure,
  });
  if (probe.isErr()) {
    throw probe.error;
  }
  if (!probe.value) {
    throw jsonCodecFailure();
  }
  return withInt8Decoders(bunSqlPgCodecs(client));
};

/** A drizzle database over a client from {@link createSqlClient}, decoding int8 by column mode. */
export const createDatabase = <
  TRelations extends AnyRelations = EmptyRelations,
  TClient extends SQL = SQL,
>(
  config: Omit<DrizzlePgConfig<TRelations>, "codecs"> & { client: TClient },
) => {
  const database = drizzle<TRelations, TClient>({
    ...config,
    codecs: stellaPgCodecs(config.client),
  });
  return config.logger === undefined || config.logger === false
    ? database
    : instrumentQueryOrigins(database);
};

/**
 * A client-less drizzle database for building and inspecting queries. It never
 * decodes rows, so drizzle's mock codecs build the same SQL as {@link stellaPgCodecs}.
 */
export const createMockDatabase = <
  TRelations extends AnyRelations = EmptyRelations,
>(
  config: Omit<DrizzlePgConfig<TRelations>, "codecs"> = {},
) => drizzle.mock<TRelations>(config);

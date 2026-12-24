import type { PGlite, Results, Transaction } from "@electric-sql/pglite";
import type { SQL } from "bun";

import { contextStore } from "@/api/lib/async-context/context-stores";

import { committedSnapshot } from "./committed-writes";
import type { DatabaseRead, WatchedDatabase } from "./committed-writes";
import {
  isWriteStatement,
  openListener,
  tellWrites,
} from "./observed-transactions";

export type ObservedDatabase = WatchedDatabase & {
  engine: "pglite" | "postgres";
  /** Whether a read from here would wait for a transaction this runs in. */
  isEnclosed: () => boolean;
};

/** The databases this process's tests hold, each under what holds it. */
const held = new Map<object, ObservedDatabase>();

export const observedDatabases = (): readonly ObservedDatabase[] => [
  ...held.values(),
];

/** The embedded databases whose open transaction this work runs in. */
const enclosing = contextStore<readonly PGlite[]>(
  "tests.refusal-watch-transaction",
);

/** Taken before a test can replace the timers. */
const startTimer = setTimeout;
const stopTimer = clearTimeout;

/** How long a read waits for a transaction someone else holds open. */
const SESSION_WAIT_MS = 2000;

const withinWait = async <T>(work: Promise<T>): Promise<T> => {
  const late = Promise.withResolvers<never>();
  const timer = startTimer(() => {
    late.reject(new Error("a transaction held the only session"));
  }, SESSION_WAIT_MS);
  try {
    return await Promise.race([work, late.promise]);
  } finally {
    stopTimer(timer);
  }
};

/** Observes an embedded database until it closes. */
export const observePglite = (client: PGlite): void => {
  const query = client.query.bind(client);
  const transaction = client.transaction.bind(client);
  const exec = client.exec.bind(client);
  const close = client.close.bind(client);
  const observed = async <T>(
    told: ReturnType<typeof openListener>,
    run: (tx: Transaction) => Promise<T>,
  ): Promise<T> =>
    await transaction(
      async (tx) =>
        await enclosing.run(
          [...(enclosing.getStore() ?? []), client],
          async () => {
            const result = await run(tx);
            await tellWrites(told, async (text) => (await tx.query(text)).rows);
            return result;
          },
        ),
    );
  client.transaction = async (run) =>
    await observed(openListener("transaction"), run);
  client.query = async <T>(
    ...args: Parameters<typeof client.query>
  ): Promise<Results<T>> => {
    const told = isWriteStatement(args[0]) ? openListener("statement") : null;
    // In a transaction of its own a statement can name what it wrote.
    return told === null
      ? await query<T>(...args)
      : await observed(told, async (tx) => await tx.query<T>(...args));
  };
  client.exec = async (statements, ...rest) => {
    if (isWriteStatement(statements)) {
      openListener("statement")?.unnamed();
    }
    return await exec(statements, ...rest);
  };
  client.close = async () => {
    held.delete(client);
    await close();
  };
  // One session: a read waits for the open transaction, so it counts at once.
  // It passes the statement log by: a budget counts what the product runs.
  const read: DatabaseRead = async (statement) =>
    (await withinWait(query<Record<string, unknown>>(statement))).rows;
  held.set(client, {
    engine: "pglite",
    isEnclosed: () => enclosing.getStore()?.includes(client) === true,
    keep: async (count) => {
      // Counted before the snapshot: a transaction that commits between the
      // two is part of neither and shows as a change.
      const counts = await count(read);
      return {
        counts: async () => await Promise.resolve(counts),
        release: async () => await Promise.resolve(),
        snapshot: await committedSnapshot(read),
      };
    },
    read,
  });
};

const rowsOf = async (
  session: Pick<SQL, "unsafe">,
  statement: string,
): Promise<readonly Record<string, unknown>[]> => [
  // The driver's result is a list with more to it.
  ...(await session.unsafe<Record<string, unknown>[]>(statement)),
];

export const postgresDatabase = (client: SQL): ObservedDatabase => ({
  engine: "postgres",
  isEnclosed: () => false,
  keep: async (count) => {
    const session = await client.reserve();
    const release = async () => {
      try {
        await session.unsafe("ROLLBACK");
      } finally {
        await session.release();
      }
    };
    try {
      await session.unsafe("BEGIN ISOLATION LEVEL REPEATABLE READ READ WRITE");
      const read: DatabaseRead = async (statement, prelude) => {
        if (prelude !== undefined) {
          await session.unsafe(prelude);
        }
        return await rowsOf(session, statement);
      };
      return {
        // Rolled back at once: the reads may hold tables the next one needs.
        counts: async () => {
          try {
            return await count(read);
          } finally {
            await session.unsafe("ROLLBACK");
          }
        },
        release,
        snapshot: await committedSnapshot(read),
      };
    } catch (error) {
      await release();
      throw error;
    }
  },
  read: async (statement, prelude) => {
    if (prelude === undefined) {
      return await rowsOf(client, statement);
    }
    const session = await client.reserve();
    try {
      await session.unsafe("BEGIN");
      await session.unsafe(prelude);
      return await rowsOf(session, statement);
    } finally {
      await session.unsafe("ROLLBACK");
      await session.release();
    }
  },
});

type HeldServer = { client: SQL; holders: number; key: object };

const servers = new Map<string, HeldServer>();

/**
 * Observes the database at `url` until every holder has let go. The last one
 * closes the observer's sessions, so the database can be dropped.
 */
export const observePostgres = (
  url: string,
  open: () => SQL,
): (() => Promise<void>) => {
  const server = servers.get(url) ?? { client: open(), holders: 0, key: {} };
  server.holders += 1;
  servers.set(url, server);
  held.set(server.key, postgresDatabase(server.client));
  return async () => {
    server.holders -= 1;
    if (server.holders > 0) {
      return;
    }
    servers.delete(url);
    held.delete(server.key);
    await server.client.close();
  };
};

import type { PGlite } from "@electric-sql/pglite";
import type { SQL } from "bun";

import { committedSnapshot } from "./committed-writes";
import type { DatabaseRead, WatchedDatabase } from "./committed-writes";

export type ObservedDatabase = WatchedDatabase & {
  engine: "pglite" | "postgres";
  /** Whether a read would wait for a transaction that is open now. */
  isHeld: () => boolean;
};

/** The databases this process's tests hold, each under what holds it. */
const held = new Map<object, ObservedDatabase>();

export const observedDatabases = (): readonly ObservedDatabase[] => [
  ...held.values(),
];

/** One session: a read waits for the open transaction, so it counts at once. */
const pgliteDatabase = (
  client: PGlite,
  isHeld: () => boolean,
): ObservedDatabase => {
  // Past the statement log: a budget counts what the product runs.
  const read: DatabaseRead = async (statement) =>
    (await client.query<Record<string, unknown>>(statement)).rows;
  return {
    engine: "pglite",
    isHeld,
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
  };
};

/** Observes an embedded database until it closes. */
export const observePglite = (client: PGlite): void => {
  let open = 0;
  const transaction = client.transaction.bind(client);
  client.transaction = async (run) => {
    open += 1;
    try {
      return await transaction(run);
    } finally {
      open -= 1;
    }
  };
  held.set(
    client,
    pgliteDatabase(client, () => open > 0),
  );
  const close = client.close.bind(client);
  client.close = async () => {
    held.delete(client);
    await close();
  };
};

const rowsOf = async (
  session: Pick<SQL, "unsafe">,
  statement: string,
): Promise<readonly Record<string, unknown>[]> =>
  await session.unsafe(statement);

export const postgresDatabase = (client: SQL): ObservedDatabase => ({
  engine: "postgres",
  isHeld: () => false,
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

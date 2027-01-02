import { panic, Result } from "better-result";

import { initialBatchState } from "@stll/db-load-gate/health";
import { sha256Hex } from "@stll/sha256/bun";

import { loadGateHealthConfig } from "../env-online-index";
import { isRecord } from "../lib/type-guards";
import type {
  OnlineMigrationConnection,
  OnlineMigrationPool,
} from "./online-migration-connection";
import {
  pendingOnlineUnitDefinition,
  pendingOnlineUnitKey,
} from "./online-migrations";
import type { PendingOnlineUnit } from "./online-migrations";

/** The prefix of a stop count's row name, before the unit's key. */
const STOP_COUNT_PREFIX = "pending-online-unit:";

/**
 * How many times each pending unit was started and stopped since it last
 * completed. A later drain run reads on from it. Every call that cannot reach
 * its count throws, so a run never ends well on a count it did not keep.
 */
export type PendingOnlineStops = {
  /** The keys of the units that hold a count. */
  counted: () => Promise<readonly string[]>;
  /** Counts one more stop and resolves with the unit's count. */
  record: (unit: PendingOnlineUnit) => Promise<number>;
  /** Forgets the count of one unit, by its key. */
  clear: (key: string) => Promise<void>;
};

type PendingOnlineStopsOptions = {
  pool: OnlineMigrationPool;
  /** What the unit builds; a count belongs to one definition. */
  definitionOf?: (unit: PendingOnlineUnit) => string;
};

/**
 * The counts in `database_backfill_states`, beside the backfill checkpoints:
 * `cursor` holds the count, a space and the SHA-256 of the definition it was
 * counted for. A row of another definition, or one that does not read as a
 * count, starts again at one. No batch runs under these rows, so `batch` is
 * the state of a walk that has run none.
 */
export const createPendingOnlineStops = ({
  pool,
  definitionOf = pendingOnlineUnitDefinition,
}: PendingOnlineStopsOptions): PendingOnlineStops => {
  const withConnection = async <T>(
    failure: string,
    work: (connection: OnlineMigrationConnection) => Promise<T>,
  ): Promise<T> => {
    const outcome = await Result.tryPromise({
      try: async () => {
        const connection = await pool.reserve();
        try {
          return await work(connection);
        } finally {
          await connection.release();
        }
      },
      catch: (cause: unknown) => cause,
    });
    return outcome.isOk() ? outcome.value : panic(failure, outcome.error);
  };
  return {
    counted: async () =>
      await withConnection(
        "The stop counts of the pending online units could not be read; no unit was started, run the drain again",
        async (connection) =>
          (
            await connection.query(
              "SELECT substr(name, length($1::text) + 1) AS key FROM public.database_backfill_states WHERE starts_with(name, $1::text)",
              [STOP_COUNT_PREFIX],
            )
          ).map((row) =>
            isRecord(row) && typeof row["key"] === "string"
              ? row["key"]
              : panic("A stop count has no name"),
          ),
      ),
    record: async (unit) => {
      const key = pendingOnlineUnitKey(unit);
      return await withConnection(
        `The stop of ${key} could not be counted, so the run ends; run the drain again`,
        async (connection) => {
          const row = (
            await connection.query(
              `INSERT INTO public.database_backfill_states AS counted (name, cursor, batch)
               VALUES ($1, '1 ' || $2::text, $3::text::jsonb)
               ON CONFLICT (name) DO UPDATE
                 SET cursor = CASE
                       WHEN counted.cursor ~ ('^[0-9]{1,6} ' || $2::text || '$')
                         THEN (split_part(counted.cursor, ' ', 1)::integer + 1)::text || ' ' || $2::text
                       ELSE excluded.cursor
                     END,
                     updated_at = now()
               RETURNING split_part(counted.cursor, ' ', 1)::integer AS stops`,
              [
                `${STOP_COUNT_PREFIX}${key}`,
                sha256Hex(definitionOf(unit)),
                JSON.stringify(initialBatchState(loadGateHealthConfig())),
              ],
            )
          ).at(0);
          return isRecord(row) && typeof row["stops"] === "number"
            ? row["stops"]
            : panic("The stop count is unreadable");
        },
      );
    },
    clear: async (key) => {
      await withConnection(
        `The stop count of ${key} could not be cleared; run the drain again`,
        async (connection) => {
          await connection.execute(
            "DELETE FROM public.database_backfill_states WHERE name = $1",
            [`${STOP_COUNT_PREFIX}${key}`],
          );
        },
      );
    },
  };
};

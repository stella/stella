import { panic } from "better-result";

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
import type { PendingOnlineMigrationStep } from "./online-migrations";

/** The prefix of a stop count's row name, before the unit's key. */
const STOP_COUNT_PREFIX = "pending-online-unit:";

const stopCountName = (step: PendingOnlineMigrationStep) =>
  `${STOP_COUNT_PREFIX}${pendingOnlineUnitKey(step)}`;

/**
 * How many times each pending unit was started and stopped since it last
 * completed. A later drain run reads on from it.
 */
export type PendingOnlineStops = {
  /** Counts one more stop and resolves with the unit's count. */
  record: (step: PendingOnlineMigrationStep) => Promise<number>;
  /** Forgets the count of a unit that completed. */
  clear: (step: PendingOnlineMigrationStep) => Promise<void>;
  /** Forgets every count, once no unit is left to build. */
  clearAll: () => Promise<void>;
};

type PendingOnlineStopsOptions = {
  pool: OnlineMigrationPool;
  /** What the unit builds; a count belongs to one definition. */
  definitionOf?: (step: PendingOnlineMigrationStep) => string;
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
    work: (connection: OnlineMigrationConnection) => Promise<T>,
  ): Promise<T> => {
    const connection = await pool.reserve();
    try {
      return await work(connection);
    } finally {
      await connection.release();
    }
  };
  return {
    record: async (step) =>
      await withConnection(async (connection) => {
        const definition = sha256Hex(definitionOf(step));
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
              stopCountName(step),
              definition,
              JSON.stringify(initialBatchState(loadGateHealthConfig())),
            ],
          )
        ).at(0);
        return isRecord(row) && typeof row["stops"] === "number"
          ? row["stops"]
          : panic(`${stopCountName(step)}: the stop count is unreadable`);
      }),
    clear: async (step) => {
      await withConnection(async (connection) => {
        await connection.execute(
          "DELETE FROM public.database_backfill_states WHERE name = $1",
          [stopCountName(step)],
        );
      });
    },
    clearAll: async () => {
      await withConnection(async (connection) => {
        await connection.execute(
          "DELETE FROM public.database_backfill_states WHERE starts_with(name, $1)",
          [STOP_COUNT_PREFIX],
        );
      });
    },
  };
};

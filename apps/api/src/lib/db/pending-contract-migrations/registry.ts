import { readFileSync } from "node:fs";
import nodePath from "node:path";

/**
 * Contract steps of an expand/contract schema change that must wait until
 * older readers are retired. The expand migration ships in `drizzle/`; its
 * contract SQL lives here, where the migrator never applies it, and is
 * registered with a deadline. The dated-waiver gate enforces elapsed deadlines
 * when this registry changes, while its scheduled full check alerts owners.
 * The registry test also rejects any SQL file here that is unregistered.
 *
 * To retire an entry: move the SQL into `apps/api/drizzle/` under the entry's
 * name with its timestamp replaced by a current one, so a new database applies
 * it after every migration that still changes what it removes; bring the schema
 * in line, and delete the entry and the file.
 */
export type PendingContractMigration = {
  /** Directory-style name; its timestamp is replaced when the step ships. */
  name: string;
  /** Last UTC day on which the step may stay pending (YYYY-MM-DD). */
  expiresAt: string;
  /** Relations whose schema contract the step changes. */
  relations: readonly string[];
};

export const PENDING_CONTRACT_MIGRATIONS_DIR = import.meta.dir;

export const PENDING_CONTRACT_MIGRATIONS = [
  {
    name: "20261114200100_chat_turn_ordinals_contract",
    expiresAt: "2026-11-28",
    relations: ["chat_turns"],
  },
] as const satisfies readonly PendingContractMigration[];

export const pendingContractSqlPath = (
  migration: PendingContractMigration,
): string =>
  nodePath.join(PENDING_CONTRACT_MIGRATIONS_DIR, `${migration.name}.sql`);

/**
 * The SQL of every pending step, in registry order. The Postgres reader test
 * applies them in a rolled back transaction to hold the step to its purpose.
 */
export const readPendingContractSources = (): string[] =>
  PENDING_CONTRACT_MIGRATIONS.map((migration) =>
    readFileSync(pendingContractSqlPath(migration), "utf-8"),
  );

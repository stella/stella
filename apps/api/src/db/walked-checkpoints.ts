import { panic } from "better-result";

import { isRecord } from "../lib/type-guards";
import type {
  OnlineMigrationConnection,
  OnlineMigrationParam,
} from "./online-migration-connection";

/** The cursor of every checkpoint row, by name. */
const readCursors = async (
  connection: Pick<OnlineMigrationConnection, "query">,
): Promise<ReadonlyMap<string, string | null>> =>
  new Map(
    (
      await connection.query(
        "SELECT name, cursor FROM public.database_backfill_states",
      )
    ).map((row) =>
      isRecord(row) &&
      typeof row["name"] === "string" &&
      (row["cursor"] === null || typeof row["cursor"] === "string")
        ? [row["name"], row["cursor"]]
        : panic("A backfill checkpoint has an invalid shape"),
    ),
  );

/**
 * Watches the durable checkpoints one walk works from. A repair names its
 * rows as it likes, and other sessions move theirs meanwhile, so the rows
 * that count are those the walk's own statements bind by name.
 *
 * `haveMoved` compares where the walk left each cursor with where it found
 * it: a walk that only ran again, over the whole table even, moved none.
 *
 * A repair whose finished rows leave its selection keeps no cursor, so it never
 * shows progress here, and how many rows it changed stays inside its walk:
 * `list-comments-into-comments`, `sharepoint-connection-scope`,
 * `library-usage-all-time-uncounted`, `file-object-reconciliation` and
 * `polarity-rule-kind`. Only the drain's wait limit reads this, and only after
 * another unit spent its starts; the next drain takes such a repair up again.
 */
export const watchWalkedCheckpoints = async (
  connection: OnlineMigrationConnection,
): Promise<{
  /** The same session, for the walk. */
  connection: OnlineMigrationConnection;
  haveMoved: () => Promise<boolean>;
}> => {
  const found = await readCursors(connection);
  const bound = new Set<OnlineMigrationParam>();
  const note = (
    statement: string,
    parameters: readonly OnlineMigrationParam[] = [],
  ) => {
    if (statement.includes("database_backfill_states")) {
      for (const parameter of parameters) {
        bound.add(parameter);
      }
    }
  };
  return {
    connection: {
      ...connection,
      execute: async (statement, parameters) => {
        note(statement, parameters);
        await connection.execute(statement, parameters);
      },
      query: async (statement, parameters) => {
        note(statement, parameters);
        return await connection.query(statement, parameters);
      },
    },
    haveMoved: async () => {
      const left = await readCursors(connection);
      return new Set([...found.keys(), ...left.keys()])
        .intersection(bound)
        .values()
        .some((name) => (found.get(name) ?? null) !== (left.get(name) ?? null));
    },
  };
};

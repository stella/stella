import {
  ONLINE_MIGRATION_INDEX_CUTOVERS,
  ONLINE_MIGRATION_INDEXES,
} from "../db/online-migrations";

const READY_INDEXES = [
  ...ONLINE_MIGRATION_INDEXES,
  ...ONLINE_MIGRATION_INDEX_CUTOVERS.map(({ final }) => final),
];

/**
 * The rows a database whose online indexes are all built answers the index
 * and ledger reads with; `undefined` for every other statement, which the
 * caller sends to its engine. Index handling has its own suite.
 */
export const readReadyOnlineCatalog = (
  statement: string,
  parameters: readonly unknown[],
  newestAppliedMigration: string,
): readonly unknown[] | undefined => {
  if (statement.includes("FROM drizzle.__drizzle_migrations")) {
    return [{ name: newestAppliedMigration }];
  }
  if (!statement.includes("pg_catalog.pg_index")) {
    return undefined;
  }
  if (statement.includes("starts_with")) {
    return [];
  }
  const index = READY_INDEXES.find(({ name }) => name === parameters.at(1));
  return index === undefined
    ? []
    : [
        {
          name: index.name,
          isReady: true,
          isUnique: index.isUnique,
          isValid: true,
          definition: `CREATE ${index.isUnique ? "UNIQUE " : ""}INDEX ${index.name} ${index.definitionBody}`,
        },
      ];
};

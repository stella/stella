/**
 * An index a migration must leave behind, as Postgres reports it. Kept free of
 * imports so repository scripts can name it without pulling in the migrator.
 */
export type RequiredMigrationIndex = {
  definitionBody: string;
  isUnique: boolean;
  name: string;
  tableName: string;
};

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

type IndexDefinition = Pick<
  RequiredMigrationIndex,
  "definitionBody" | "isUnique"
>;

/**
 * Whether two indexes have one definition. The migration runner compares a
 * declared index with the built one through this, so `definitionBody` is the
 * spelling Postgres prints and needs no further normalization.
 */
export const isSameIndexDefinition = (
  left: IndexDefinition,
  right: IndexDefinition,
): boolean =>
  left.isUnique === right.isUnique &&
  left.definitionBody === right.definitionBody;

/** A key list of names alone, each with its operator class and order. */
const COLUMN_KEYS =
  /^ON \S+ USING \w+ \((?:"[^"]+"|\w+)(?: [\w."]+)*(?:, (?:"[^"]+"|\w+)(?: [\w."]+)*)*\)(?: |$)/u;

/**
 * Whether every key of an index is a column, read from the definition body as
 * Postgres prints it. An expression is always printed with a parenthesis, its
 * own or that of its function call.
 */
export const indexesOnlyColumns = (
  definitionBody: RequiredMigrationIndex["definitionBody"],
): boolean => COLUMN_KEYS.test(definitionBody);

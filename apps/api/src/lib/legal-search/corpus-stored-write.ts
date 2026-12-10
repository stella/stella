import { sql } from "drizzle-orm";
import type { Column, SQL } from "drizzle-orm";

/**
 * The corpus pointer columns as a decision or legislation row stores them.
 *
 * Apart from the storage client, so planners and SQL that read these columns
 * load without storage settings.
 */
export type StoredCorpusWriteColumns = {
  textS3Key: string | null;
  normalizedS3Key: string | null;
  astS3Key: string | null;
  contentHash: string | null;
};

/** The complete corpus pointer tuple shared by row reads and writes. */
const storedCorpusWriteValues = <T>({
  textS3Key,
  normalizedS3Key,
  astS3Key,
  contentHash,
}: { [K in keyof StoredCorpusWriteColumns]: T }) => [
  textS3Key,
  normalizedS3Key,
  astS3Key,
  contentHash,
];

export const storedCorpusWriteIsComplete = (
  row: StoredCorpusWriteColumns,
): row is { [K in keyof StoredCorpusWriteColumns]: string } =>
  storedCorpusWriteValues(row).every((value) => value !== null);

/** SQL twin of the complete pointer tuple required by `storedCorpusWrite`. */
export const storedCorpusWriteIsCompleteSql = (columns: {
  [K in keyof StoredCorpusWriteColumns]: Column | SQL;
}): SQL<boolean> =>
  sql<boolean>`(${sql.join(
    storedCorpusWriteValues(columns).map(
      (column) => sql`${column} is not null`,
    ),
    sql` and `,
  )})`;

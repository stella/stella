/**
 * Stamp order of migration directories. This module imports nothing, so a
 * workflow can run it with `bun --no-install` before any dependency exists.
 */

export const MIGRATION_TIMESTAMP = /(?:^|\/)([0-9]{14})_[^/]+$/u;

export type StaleMigrationStamp = {
  type: "stale-timestamp";
  directory: string;
  newestBaseDirectory: string;
};

/** Added migrations stamped at or before the newest base migration. */
export const findMigrationTimestampViolations = ({
  addedDirectories,
  baseDirectories,
}: {
  addedDirectories: readonly string[];
  baseDirectories: readonly string[];
}): StaleMigrationStamp[] => {
  let newestBase: { directory: string; stamp: string } | undefined;
  for (const directory of baseDirectories) {
    const stamp = MIGRATION_TIMESTAMP.exec(directory)?.at(1);
    if (
      stamp !== undefined &&
      (newestBase === undefined || stamp > newestBase.stamp)
    ) {
      newestBase = { directory, stamp };
    }
  }
  if (newestBase === undefined) {
    return [];
  }
  return addedDirectories.flatMap((directory) => {
    const stamp = MIGRATION_TIMESTAMP.exec(directory)?.at(1);
    return stamp !== undefined && stamp <= newestBase.stamp
      ? [
          {
            type: "stale-timestamp" as const,
            directory,
            newestBaseDirectory: newestBase.directory,
          },
        ]
      : [];
  });
};

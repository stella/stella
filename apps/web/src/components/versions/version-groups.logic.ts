/** Fewer ordinary saves than this stay in sight. */
const FOLD_FROM = 3;

type GroupableVersion = { id: string; label: string | null };

type VersionGroup<T> =
  | { type: "version"; version: T }
  | { type: "saves"; id: string; versions: T[] };

type GroupVersionsOptions<T> = {
  /** Newest first. */
  versions: readonly T[];
  /** Whether the version always shows: open, current, first or with a warning. */
  staysInSight: (version: T) => boolean;
};

/**
 * Named versions stand on their own. A run of ordinary saves folds only under
 * a newer named version: the work since then is what the reader came to see.
 */
export const groupVersions = <T extends GroupableVersion>({
  versions,
  staysInSight,
}: GroupVersionsOptions<T>): VersionGroup<T>[] => {
  const groups: VersionGroup<T>[] = [];
  let saves: T[] = [];
  let hasNewerName = false;
  const flush = () => {
    const [first] = saves;
    if (first !== undefined && hasNewerName && saves.length >= FOLD_FROM) {
      groups.push({ type: "saves", id: first.id, versions: saves });
    } else {
      for (const version of saves) {
        groups.push({ type: "version", version });
      }
    }
    saves = [];
  };
  for (const version of versions) {
    if (version.label === null && !staysInSight(version)) {
      saves.push(version);
      continue;
    }
    flush();
    groups.push({ type: "version", version });
    hasNewerName ||= version.label !== null;
  }
  flush();
  return groups;
};

import path from "node:path";

import {
  acquireCurrentSnapshot,
  SnapshotBuildError,
  snapshotCacheDir,
  snapshotKey,
  snapshotMatchesDigest,
} from "../../scripts/test-db-snapshot-cache";
import { SNAPSHOT_BUILDER_PATH } from "../../scripts/test-db-snapshot-inputs";

/** Set as PGLITE_TEST_SNAPSHOT by a caller that wants the full schema build. */
export const PGLITE_FULL_BUILD = "full-build";

// Another process's build normally ends well inside this wait. Past it, a
// process builds its own schema.
const DIRECT_LOCK_TIMEOUT_MS = 60_000;

const API_ROOT = path.resolve(import.meta.dir, "../..");
const REPOSITORY_ROOT = path.resolve(API_ROOT, "../..");
export const SNAPSHOT_BUILDER = path.join(
  REPOSITORY_ROOT,
  SNAPSHOT_BUILDER_PATH,
);

// A child process, so the schema push's memory peak never lands in the test's
// own process.
const buildSnapshot = async (snapshotPath: string): Promise<void> => {
  const exitCode = await Bun.spawn(
    [process.execPath, SNAPSHOT_BUILDER, snapshotPath],
    { cwd: API_ROOT, stdin: "ignore", stdout: "ignore", stderr: "ignore" },
  ).exited;
  if (exitCode !== 0) {
    throw new SnapshotBuildError({
      message: "PGlite snapshot build failed.",
      exitCode,
    });
  }
};

type DirectSnapshotOptions = {
  environment: NodeJS.ProcessEnv;
  build?: (snapshotPath: string) => Promise<void>;
  key?: () => string;
  timeoutMs?: number;
};

/**
 * The current schema's cached snapshot, built when missing, for a test process
 * no runner handed one. `undefined` means no snapshot can be used here and the
 * caller builds the schema itself.
 */
export const acquireDirectSnapshot = async ({
  environment,
  build = buildSnapshot,
  key = () => snapshotKey(REPOSITORY_ROOT, SNAPSHOT_BUILDER),
  timeoutMs = DIRECT_LOCK_TIMEOUT_MS,
}: DirectSnapshotOptions): Promise<string | undefined> => {
  // As in the batching runner, CI caches only where it names a directory.
  if (
    environment["CI"] !== undefined &&
    !environment["STELLA_PGLITE_SNAPSHOT_CACHE_DIR"]
  ) {
    return undefined;
  }
  try {
    const result = await acquireCurrentSnapshot({
      cacheDir: snapshotCacheDir(environment),
      key,
      build,
      validate: snapshotMatchesDigest,
      timeoutMs,
    });
    if (result.status === "fallback") {
      return undefined;
    }
    // `bun test` runs no exit handler that could release the lease later.
    // Acquiring marked the entry as the newest, so pruning reaches it last,
    // and a process that still loses it builds its own schema.
    result.snapshot.release();
    return result.snapshot.path;
  } catch {
    // The caller's own build reports whatever is wrong with the schema.
    return undefined;
  }
};

type OpenTestDatabaseOptions<Database> = {
  /** PGLITE_TEST_SNAPSHOT: a snapshot path, PGLITE_FULL_BUILD, or unset. */
  configured: string | undefined;
  /** The cached snapshot of the current schema, when there is one. */
  cached: string | undefined;
  load: (snapshotPath: string) => Promise<Database>;
  buildFull: () => Promise<Database>;
};

export const openTestDatabase = async <Database>({
  configured,
  cached,
  load,
  buildFull,
}: OpenTestDatabaseOptions<Database>): Promise<Database> => {
  if (configured === PGLITE_FULL_BUILD) {
    return await buildFull();
  }
  if (configured !== undefined && configured.length > 0) {
    return await load(configured);
  }
  if (cached === undefined) {
    return await buildFull();
  }
  try {
    return await load(cached);
  } catch {
    return await buildFull();
  }
};

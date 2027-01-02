// GitHub drops the least recently read cache once a repository stores more
// than its limit, so a new large cache quietly evicts the ones other jobs wait
// for. Every cache main saves is listed here with its measured size, and the
// sum must stay within the limit.
import { CI_INSTALL_ACTION } from "./workflow-actions";
import { cacheSaveReason } from "./workflow-cache-policy";
import { flattenWorkflowSteps } from "./workflow-steps";

export const CACHE_LIMIT_MIB = 10 * 1024;

/**
 * Compressed MiB of all entries of a step that are in use at once: matrix rows
 * and kept days added up. Read the size from the save step's log. Keys are
 * `<repo-relative file>#<job id>#<step name>`.
 */
export const MAIN_CACHES: Record<string, number> = {
  // Counted at each caller that saves.
  ".github/actions/ci-install/action.yml#composite#Save newly sealed install store": 0,
  ".github/actions/desktop-windows-build/action.yml#composite#Install trusted-signing-cli": 3,
  ".github/actions/mobile-bundle-start/action.yml#composite#Save the engine": 3,
  ".github/actions/osv-scanner/action.yml#composite#Save OSV-Scanner binary": 20,
  ".github/actions/safe-chain/action.yml#composite#Save Safe Chain binary": 20,
  ".github/actions/setup-vulkan-sdk/action.yml#composite#Save the Vulkan SDK": 355,
  ".github/workflows/ci.yml#api-test-durations#Save API test durations": 1,
  ".github/workflows/ci.yml#api-test-durations#Save Postgres test durations": 1,
  // Windows x64 1385, Windows ARM64 1211.
  ".github/workflows/ci.yml#desktop-windows-dry-run#Save Rust dependencies and build artifacts": 2596,
  // macOS 2591, Windows 2206.
  ".github/workflows/ci.yml#desktop-rust-tests#Save Rust dependencies and build artifacts": 4797,
  // One entry of 8 per commit, about 40 kept.
  ".github/workflows/ci.yml#generated-sources#Save generated sources": 330,
  ".github/workflows/ci.yml#scan-engine-wasm-drift#Save Rust build cache": 167,
  // One entry of 57 a day; an unread entry goes after seven days.
  ".github/workflows/dependency-audit.yml#cargo-advisories#Save advisory database": 399,
  ".github/workflows/dependency-audit.yml#cargo-advisories#Save dependency crates": 125,
  // One small JSON file per day, under 1 MiB across the retention window.
  ".github/workflows/deploy-landing.yml#build#Cache the complete community snapshot": 1,
  // The entry of the desktop build action, counted there.
  ".github/workflows/publish-npm.yml#cli-native-sign#Install desktop Windows signing CLI": 0,
};

/** What setup actions store without a save step of their own. */
export const SETUP_CACHES: Record<string, number> = {
  "Bun executable on four platforms": 288,
  "Turborepo task results": 430,
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const savesInstallStore = (step: Record<string, unknown>) => {
  const inputs = isRecord(step["with"]) ? step["with"] : {};
  return (
    step["uses"] === CI_INSTALL_ACTION &&
    (inputs["cache-write"] ?? "restore") !== "restore"
  );
};

/** The `MAIN_CACHES` key of every step that can save a cache on main. */
export const mainCacheSaves = (file: string, workflow: unknown): string[] =>
  !isRecord(workflow) || !isRecord(workflow["jobs"])
    ? []
    : Object.entries(workflow["jobs"]).flatMap(([name, job]) =>
        isRecord(job)
          ? flattenWorkflowSteps(job["steps"] ?? [])
              .filter(
                (step) =>
                  cacheSaveReason(step) !== null || savesInstallStore(step),
              )
              .map(
                (step) =>
                  `${file}#${name}#${String(step["name"] ?? step["uses"])}`,
              )
          : [],
      );

type CacheRoomProblemsOptions = {
  saves: readonly string[];
  sizes?: Record<string, number>;
};

export const cacheRoomProblems = ({
  saves,
  sizes = MAIN_CACHES,
}: CacheRoomProblemsOptions): string[] => {
  const all = Object.entries({ ...sizes, ...SETUP_CACHES });
  const total = all.reduce((sum, [, size]) => sum + size, 0);
  const problems = [
    ...saves
      .filter((save) => !(save in sizes))
      .map(
        (save) =>
          `${save} saves a cache of unknown size: measure it and add it to MAIN_CACHES (scripts/main-cache-room.ts); the listed caches take ${total} of ${CACHE_LIMIT_MIB} MiB`,
      ),
    ...Object.keys(sizes)
      .filter((save) => !saves.includes(save))
      .map((save) => `${save} is listed in MAIN_CACHES but saves nothing`),
  ];
  if (total > CACHE_LIMIT_MIB) {
    problems.push(
      [
        `Main's caches take ${total} of ${CACHE_LIMIT_MIB} MiB, so GitHub evicts some before they are read:`,
        ...all
          .toSorted(([, a], [, b]) => b - a)
          .map(([save, size]) => `  ${size} MiB  ${save}`),
      ].join("\n"),
    );
  }
  return problems;
};

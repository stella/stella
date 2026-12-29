import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { discoverEach, mayLaunchWorker } from "./api-worker-discovery.ts";
import reviewed from "./package-launches.json" with { type: "json" };

/**
 * How many launches each package file has whose module cannot be read from the
 * source: platform tools, compiler and fixture commands, forwarded arguments.
 * A count, because a launch's line moves with every edit above it.
 */
export const REVIEWED_PACKAGE_LAUNCHES: Readonly<Record<string, number>> =
  reviewed;

/** The given package files whose launches differ from the reviewed count. */
export const unreviewedPackageLaunches = async (
  root: string,
  files: readonly string[],
): Promise<string[]> => {
  const sources = files.flatMap((file) => {
    const absolute = path.join(root, file);
    const source = existsSync(absolute) ? readFileSync(absolute, "utf-8") : "";
    return mayLaunchWorker(source) ? [[file, source] as const] : [];
  });
  const discovered = await discoverEach(sources);
  const found = new Map(
    sources.map(([file], index) => [
      file,
      discovered[index]?.unresolved.length,
    ]),
  );
  return files.flatMap((file) => {
    const count = found.get(file) ?? 0;
    const expected = REVIEWED_PACKAGE_LAUNCHES[file] ?? 0;
    return count === expected
      ? []
      : [`${file}: ${count} process launches to review, ${expected} reviewed`];
  });
};

if (import.meta.main) {
  const problems = await unreviewedPackageLaunches(
    path.resolve(import.meta.dir, ".."),
    process.argv.slice(2),
  );
  for (const problem of problems) {
    console.error(problem);
  }
  if (problems.length > 0) {
    console.error(
      "Review each launch, then set its file's count in scripts/package-launches.json.",
    );
    process.exitCode = 1;
  }
}

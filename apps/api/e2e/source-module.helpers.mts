import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * Loads API code as one ES module bundle. apps/api is not an ES module
 * package, and Playwright would otherwise load its sources as CommonJS, which
 * cannot require the ES modules they depend on.
 */
export const importSourceModule = async (source: URL): Promise<unknown> => {
  const bundleDir = mkdtempSync(path.join(tmpdir(), "api-e2e-"));
  const bundle = path.join(bundleDir, "source.mjs");
  try {
    execFileSync(
      "bun",
      [
        "build",
        fileURLToPath(source),
        "--target=node",
        "--format=esm",
        `--outfile=${bundle}`,
      ],
      { maxBuffer: 2 ** 30, timeout: 60_000 },
    );
    const loaded: unknown = await import(pathToFileURL(bundle).href);
    return loaded;
  } finally {
    rmSync(bundleDir, { force: true, recursive: true });
  }
};

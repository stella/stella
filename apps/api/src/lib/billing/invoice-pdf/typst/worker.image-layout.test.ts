/**
 * Builds the Typst renderer the way apps/api/Dockerfile does and renders an
 * invoice through it from a directory outside the checkout, with Bun's
 * install cache disabled.
 *
 * The class this pins: a spawned entry or an asset resolved from the
 * module's source location (`new URL("worker.ts", import.meta.url)`, a
 * package resolved at runtime) exists in a checkout but not in the runner
 * image, which ships bundles and the files they import. The image build's
 * smoke stage runs the same check (scripts/image-smoke-typst.ts) against the
 * real image as the enforced backstop.
 */

import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { createTestState } from "@stll/test-state";

import { RUNTIME_WORKER_FILES } from "@/api/lib/runtime-worker-path";
import { checkTypstInvoiceRenderer } from "@/api/scripts/image-smoke-typst";

const REPO_ROOT = path.resolve(import.meta.dir, "../../../../../../..");
const WORKER_SOURCE = path.join(import.meta.dir, "worker.ts");
const state = createTestState({ file: import.meta.path, config: {} });

describe("typst renderer image layout", () => {
  test("the bundle renders with only the files it ships", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "typst-image-layout-"));
    try {
      const workersDir = path.join(root, "workers");
      await mkdir(workersDir, { recursive: true });
      const build = Bun.spawn(
        [
          "bun",
          "build",
          "--minify",
          "--keep-names",
          "--target",
          "bun",
          "--outdir",
          workersDir,
          "--public-path",
          `${workersDir}/`,
          "--entry-naming",
          RUNTIME_WORKER_FILES.typstRenderer,
          WORKER_SOURCE,
        ],
        { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
      );
      const [buildError, buildExit] = await Promise.all([
        new Response(build.stderr).text(),
        build.exited,
      ]);
      // The build output is in the record so a failure shows why.
      expect({ buildExit, buildError }).toMatchObject({ buildExit: 0 });
      // The bundle carries its WASM compiler and fonts as sibling files.
      const shipped = await readdir(workersDir);
      expect(shipped.some((name) => name.endsWith(".wasm"))).toBe(true);

      const emptyBunInstall = path.join(root, "empty-bun-install");
      await mkdir(emptyBunInstall, { recursive: true });
      state.setEnv("STELLA_WORKER_DIR", workersDir);
      // No global cache: nothing may resolve outside the shipped files.
      state.setEnv("BUN_INSTALL", emptyBunInstall);

      await checkTypstInvoiceRenderer();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 120_000); // timeout: a minified bundle build, then a cold renderer start and render
});

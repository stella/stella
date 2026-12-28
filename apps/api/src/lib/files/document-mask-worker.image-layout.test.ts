/**
 * Builds the document mask worker the way apps/api/Dockerfile does and
 * searches a text through it from a directory outside the checkout.
 *
 * The class this pins: the engine's native addon resolved from the package's
 * own location exists in a checkout but not in the runner image, which ships
 * the bundle and the files it emits. The image build's smoke stage runs the
 * same check (scripts/image-smoke-document-mask.ts) against the real image.
 */

import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { createTestState } from "@stll/test-state";

import { RUNTIME_WORKER_FILES } from "@/api/lib/runtime-worker-path";
import { checkDocumentMaskWorker } from "@/api/scripts/image-smoke-document-mask";

const REPO_ROOT = path.resolve(import.meta.dir, "../../../../..");
const WORKER_SOURCE = path.join(import.meta.dir, "document-mask-worker.ts");
const state = createTestState({ file: import.meta.path, config: {} });

test("the bundle searches with only the files it ships", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "document-mask-layout-"));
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
        RUNTIME_WORKER_FILES.documentMask,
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
    const shipped = await readdir(workersDir);
    expect(shipped.some((name) => name.endsWith(".node"))).toBe(true);

    state.setEnv("STELLA_WORKER_DIR", workersDir);

    await checkDocumentMaskWorker();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 120_000); // timeout: a minified bundle build, then a cold worker start

import { expect, test } from "bun:test";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as v from "valibot";

import { rejectionOf } from "@stll/property-testing/rejection";

import { runRestorationPlan } from "@/api/scripts/decision-body-restoration-output";
import { entry, reader } from "@/api/tests/fixtures/decision-body-restoration";

test("the actual CLI receipt loop counts published target and holder pages", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "restoration-output-"),
  );
  try {
    const manifestPath = path.join(directory, "manifest.json");
    const outputDirectory = path.join(directory, "receipts");
    await writeFile(manifestPath, JSON.stringify([entry]));
    const summary = await runRestorationPlan({
      manifestPath,
      outputDirectory,
      codeProvenance: { type: "source-files", digests: {} },
      createReader: async () => reader(),
    });
    expect(summary.distinctAffectedPages).toBe(2);
    const stored = v.parse(
      v.object({
        distinctAffectedPages: v.number(),
        distinctRowsNeedingCleanup: v.number(),
        productionWrites: v.number(),
      }),
      JSON.parse(
        await readFile(path.join(outputDirectory, "summary.json"), "utf-8"),
      ),
    );
    expect(stored).toMatchObject({
      distinctAffectedPages: 2,
      distinctRowsNeedingCleanup: 2,
      productionWrites: 0,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("repository and symlinked repository paths fail before any reader or output", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "restoration-locations-"),
  );
  try {
    const repository = path.join(directory, "checkout");
    await mkdir(repository);
    await writeFile(
      path.join(repository, ".git"),
      "gitdir: /private/test-git-dir\n",
    );
    const manifest = path.join(directory, "manifest.json");
    await writeFile(manifest, JSON.stringify([entry]));
    const link = path.join(directory, "linked-checkout");
    await symlink(repository, link);
    const repositoryManifest = path.join(repository, "manifest.json");
    await writeFile(repositoryManifest, JSON.stringify([entry]));
    let readerCalls = 0;
    const createReader = async () => {
      readerCalls += 1;
      return reader();
    };
    const cases: readonly (readonly [string, string])[] = [
      [manifest, path.join(repository, "receipts")],
      [manifest, path.join(link, "receipts")],
      [repositoryManifest, path.join(directory, "safe-output")],
    ];
    for (const [manifestPath, outputDirectory] of cases) {
      expect(
        await rejectionOf(
          runRestorationPlan({
            manifestPath,
            outputDirectory,
            codeProvenance: { type: "source-files", digests: {} },
            createReader,
          }),
        ),
      ).toMatchObject({ _tag: "RestorationPlanError" });
    }
    expect(readerCalls).toBe(0);
    expect(
      await rejectionOf(lstat(path.join(repository, "receipts"))),
    ).toMatchObject({ code: "ENOENT" });
    expect(
      await rejectionOf(lstat(path.join(directory, "safe-output"))),
    ).toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

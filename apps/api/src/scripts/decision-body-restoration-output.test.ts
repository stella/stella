import { expect, test } from "bun:test";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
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
import { assertRestorationOutputParent } from "@/api/scripts/decision-body-restoration-paths";
import {
  type RestorationObservation,
  RestorationPlanError,
} from "@/api/scripts/decision-body-restoration-plan";
import {
  entry,
  holderId,
  observation,
  reader,
  rootId,
} from "@/api/tests/fixtures/decision-body-restoration";

const secondId = "00000000-0000-4000-8000-000000000005";
const secondEntry = {
  ...entry,
  decisionId: secondId,
  publisher: { ...entry.publisher, sourceDocumentId: "publisher-document-two" },
};

const sharedHolderReader = (
  change: (row: RestorationObservation) => RestorationObservation,
) => {
  let selected = rootId;
  return reader({
    observe: async (id) => {
      if (id === rootId || id === secondId) {
        selected = id;
      }
      const row = observation(id);
      if (id === secondId) {
        return { ...row, identity: secondEntry.publisher };
      }
      return id === holderId && selected === secondId ? change(row) : row;
    },
  });
};

test("different repeated pages write only an ids-only refusal receipt", async () => {
  const changes: readonly ((
    row: RestorationObservation,
  ) => RestorationObservation)[] = [
    (row) => ({ ...row, pointers: ["objects/changed"] }),
    (row) => ({ ...row, uploadPointers: ["uploads/changed"] }),
    (row) => ({ ...row, counts: { outgoingCitations: 7, provisionRows: 3 } }),
  ];
  for (const change of changes) {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "restoration-observation-"),
    );
    try {
      const manifestPath = path.join(directory, "manifest.json");
      const outputDirectory = path.join(directory, "receipts");
      await writeFile(manifestPath, JSON.stringify([entry, secondEntry]));
      expect(
        await rejectionOf(
          runRestorationPlan({
            manifestPath,
            outputDirectory,
            codeProvenance: { type: "source-files", digests: {} },
            createReader: async () => sharedHolderReader(change),
          }),
        ),
      ).toMatchObject({
        _tag: "RestorationPlanError",
        reason: "inconsistent-page-observations",
        conflict: {
          repeatedPageId: holderId,
          firstManifestDecisionId: rootId,
          conflictingManifestDecisionId: secondId,
        },
      });
      expect(await readdir(outputDirectory)).toEqual(["refusal.json"]);
      const refusal = v.parse(
        v.strictObject({
          schemaVersion: v.literal(1),
          mode: v.literal("plan"),
          outcome: v.literal("inconsistent-page-observations"),
          manifestSha256: v.string(),
          codeProvenance: v.strictObject({
            type: v.literal("source-files"),
            digests: v.record(v.string(), v.string()),
          }),
          conflict: v.strictObject({
            repeatedPageId: v.string(),
            firstManifestDecisionId: v.string(),
            conflictingManifestDecisionId: v.string(),
          }),
          receiptSha256: v.string(),
        }),
        JSON.parse(
          await readFile(path.join(outputDirectory, "refusal.json"), "utf-8"),
        ),
      );
      expect(refusal.conflict).toEqual({
        repeatedPageId: holderId,
        firstManifestDecisionId: rootId,
        conflictingManifestDecisionId: secondId,
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
});

test("identical shared pages retain distinct-id totals regardless of count-key order", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "restoration-shared-"),
  );
  try {
    const manifestPath = path.join(directory, "manifest.json");
    const outputDirectory = path.join(directory, "receipts");
    await writeFile(manifestPath, JSON.stringify([entry, secondEntry]));
    const summary = await runRestorationPlan({
      manifestPath,
      outputDirectory,
      codeProvenance: { type: "source-files", digests: {} },
      createReader: async () =>
        sharedHolderReader((row) => ({
          ...row,
          counts: { provisionRows: 3, outgoingCitations: 2 },
        })),
    });
    expect(summary).toMatchObject({
      distinctAffectedPages: 3,
      distinctRowsNeedingCleanup: 3,
      standaloneObjectDeleteUpperBound: 3,
      derivedRowDeleteUpperBound: 15,
      derivedRowsByKind: { outgoingCitations: 6, provisionRows: 9 },
      publisherRequestsFirstAttempt: 2,
      derivedRowCountBasis: {
        type: "independent-page-transactions",
        pointInTimeAcrossPages: false,
      },
    });
    const receipt = v.parse(
      v.object({
        readConsistency: v.object({
          countBasis: v.object({
            type: v.literal("independent-page-transactions"),
            pointInTimeAcrossPages: v.literal(false),
          }),
        }),
      }),
      JSON.parse(
        await readFile(path.join(outputDirectory, `${rootId}.json`), "utf-8"),
      ),
    );
    expect(receipt.readConsistency.countBasis.pointInTimeAcrossPages).toBe(
      false,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("output parent policy requires the running owner and private write permissions", () => {
  const parent = { ownerUid: 501, mode: 0o700, directory: true };
  expect(() => assertRestorationOutputParent(parent, 501)).not.toThrow();
  for (const runningUid of [502, undefined]) {
    expect(() => assertRestorationOutputParent(parent, runningUid)).toThrow(
      RestorationPlanError,
    );
  }
  expect(() =>
    assertRestorationOutputParent({ ...parent, directory: false }, 501),
  ).toThrow(RestorationPlanError);
});

test("group- or other-writable output parents refuse before reader creation", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "restoration-parent-"),
  );
  try {
    const manifestPath = path.join(directory, "manifest.json");
    await writeFile(manifestPath, JSON.stringify([entry]));
    let readerCalls = 0;
    const createReader = async () => {
      readerCalls += 1;
      return reader();
    };
    for (const mode of [0o770, 0o707]) {
      await chmod(directory, mode);
      const outputDirectory = path.join(directory, "receipts");
      expect(
        await rejectionOf(
          runRestorationPlan({
            manifestPath,
            outputDirectory,
            codeProvenance: { type: "source-files", digests: {} },
            createReader,
          }),
        ),
      ).toMatchObject({
        _tag: "RestorationPlanError",
        reason: "unsafe-output-parent",
      });
      expect(await rejectionOf(lstat(outputDirectory))).toMatchObject({
        code: "ENOENT",
      });
    }
    expect(readerCalls).toBe(0);
  } finally {
    await chmod(directory, 0o700);
    await rm(directory, { recursive: true, force: true });
  }
});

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

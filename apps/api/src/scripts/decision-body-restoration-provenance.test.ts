import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { rejectionOf } from "@stll/property-testing/rejection";
import { BUILD_KIND } from "@stll/runtime-mode";

import { RestorationPlanError } from "@/api/scripts/decision-body-restoration-plan";
import { readRestorationCodeProvenance } from "@/api/scripts/decision-body-restoration-provenance";

test("source plans retain the exact selected file digests", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "restoration-source-provenance-"),
  );
  try {
    const contents = [
      "export const revision = 1;\n",
      "export const revision = 2;\n",
    ];
    const sourceFiles = [];
    for (const [index, text] of contents.entries()) {
      const label = `source-${index}.ts`;
      const filename = path.join(directory, label);
      await writeFile(filename, text);
      sourceFiles.push({ label, url: pathToFileURL(filename) });
    }
    const actual = await readRestorationCodeProvenance({
      buildKind: BUILD_KIND.source,
      version: undefined,
      commitSha: undefined,
      sourceFiles,
    });
    expect(actual).toEqual({
      type: "source-files",
      digests: Object.fromEntries([
        [
          "source-0.ts",
          "0841fcee2ca0a6ed6dcc20b11759943ff61e183a850381cdacbd85ee7f46a9d8",
        ],
        [
          "source-1.ts",
          "cad459036f9a038a80f2d3a9f4acffce950d54f3dcee9024c3844e8af2a38232",
        ],
      ]),
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("release plans record build stamps without opening any source", async () => {
  let sourceReads = 0;
  const actual = await readRestorationCodeProvenance({
    buildKind: BUILD_KIND.release,
    version: "0.9.105",
    commitSha: "e".repeat(40),
    sourceFiles: [
      { label: "unshipped.ts", url: new URL("file:///unshipped.ts") },
    ],
    readSource: async () => {
      sourceReads += 1;
      throw new RestorationPlanError({
        message: "A release artifact cannot read source files",
      });
    },
  });
  expect(actual).toEqual({
    type: "release-build-stamps",
    version: "0.9.105",
    commitSha: "e".repeat(40),
  });
  expect(sourceReads).toBe(0);
});

test("missing release stamps refuse before any source read", async () => {
  let sourceReads = 0;
  const readSource = async () => {
    sourceReads += 1;
    throw new RestorationPlanError({
      message: "No source fallback is permitted",
    });
  };
  const cases = [
    { version: undefined, commitSha: "e".repeat(40) },
    { version: "", commitSha: "e".repeat(40) },
    { version: "dev", commitSha: "e".repeat(40) },
    { version: "0.9.105", commitSha: undefined },
    { version: "0.9.105", commitSha: "dev" },
    { version: "0.9.105", commitSha: "e".repeat(39) },
  ];
  for (const stamps of cases) {
    expect(
      await rejectionOf(
        readRestorationCodeProvenance({
          buildKind: BUILD_KIND.release,
          ...stamps,
          sourceFiles: [
            { label: "unshipped.ts", url: new URL("file:///unshipped.ts") },
          ],
          readSource,
        }),
      ),
    ).toMatchObject({ _tag: "RestorationPlanError" });
  }
  expect(sourceReads).toBe(0);
});

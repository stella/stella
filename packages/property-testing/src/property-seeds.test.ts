import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { repoRelativePath } from "@stll/portable-path";

import { PropertyTestConfigError } from "./index";
import { parsePinnedSeeds, readPinnedSeeds } from "./pinned-seeds";
import {
  checkPropertyIdFiles,
  PROPERTY_ID_FILE_PATTERN,
  readPropertyIds,
} from "./property-ids";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");

const TEST_FILES = [
  ...new Bun.Glob(PROPERTY_ID_FILE_PATTERN).scanSync({ cwd: REPO_ROOT }),
];
// Every file is read, so the shards keep each test's share of the repository
// far below its time limit.
const SHARD_COUNT = 12;
const SHARDS = Array.from({ length: SHARD_COUNT }, (_, shard) => ({
  shard,
  files: TEST_FILES.filter((_file, index) => index % SHARD_COUNT === shard),
}));

test("the shards hold every test file of the repository once", () => {
  expect(TEST_FILES).toContain(repoRelativePath(REPO_ROOT, import.meta.path));
  expect(SHARDS.flatMap(({ files }) => files).toSorted()).toEqual(
    TEST_FILES.toSorted(),
  );
});

test.each(SHARDS)(
  "every property id matches its enclosing test across workspaces: shard $shard",
  ({ files }) => {
    expect(files.length).toBeGreaterThan(0);
    expect(
      checkPropertyIdFiles(REPO_ROOT, files).map(({ message }) => message),
    ).toEqual([]);
  },
);

test("every pinned seed names an existing test using its explicit property id", () => {
  for (const [key, entries] of Object.entries(readPinnedSeeds().unwrap())) {
    const separator = key.lastIndexOf("::");
    expect(separator).toBeGreaterThan(0);
    const file = key.slice(0, separator);
    const id = key.slice(separator + 2);
    expect(id.length).toBeGreaterThan(0);
    expect(file).toMatch(/^(apps|packages|scripts)\/.+\.test\.tsx?$/u);
    expect(file.split("/")).not.toContain("..");
    const source = readFileSync(path.join(REPO_ROOT, file), "utf-8");
    expect(readPropertyIds(file, source).unwrap().has(id)).toBe(true);
    expect(entries.length).toBeGreaterThan(0);
  }
});

test("rejects malformed paths and missing pin metadata while ignoring comment keys", () => {
  const entry = {
    seed: 123,
    path: "0:1:2",
    note: "Regression coverage",
    date: "2026-09-30",
  };
  expect(
    parsePinnedSeeds({ $comment: "ignored", "file::id": [entry] }).unwrap(),
  ).toEqual({ "file::id": [entry] });
  for (const invalid of [
    { ...entry, path: "" },
    { ...entry, path: "0:x" },
    { ...entry, note: "" },
    { ...entry, date: undefined },
    { ...entry, seed: 1.5 },
  ]) {
    const result = parsePinnedSeeds({ "file::id": [invalid] });
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error).toBeInstanceOf(PropertyTestConfigError);
      expect(result.error.message).toBe(
        "file::id: invalid seed, path, note or date",
      );
    }
  }
});

test("returns configuration errors for invalid registry and seed-list shapes", () => {
  for (const [value, message] of [
    [null, "Property seeds must be an object"],
    [[], "Property seeds must be an object"],
    [{ "file::id": {} }, "file::id: expected an array of pinned seeds"],
  ] as const) {
    const result = parsePinnedSeeds(value);
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error).toBeInstanceOf(PropertyTestConfigError);
      expect(result.error.message).toBe(message);
    }
  }
});

test("rejects property seed keys outside canonical order", () => {
  const entry = {
    seed: 123,
    note: "Regression coverage",
    date: "2026-09-30",
  };
  const result = parsePinnedSeeds({
    "z.test.ts::z": [entry],
    "a.test.ts::a": [entry],
  });

  expect(result.isErr()).toBe(true);
  if (result.isErr()) {
    expect(result.error.message).toBe(
      "Property seed keys must be sorted and duplicate-free",
    );
  }
});

import { Result } from "better-result";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  FolderNotRemovedError,
  removeFolder,
} from "@stll/concurrency/remove-folder";
import { Temporal } from "@stll/time";

import {
  makeProcessTempDir,
  recordTempDirOwner,
  sweepTempDirs,
} from "./state-dir";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

const newConfigDir = () => {
  const configDir = mkdtempSync(path.join(tmpdir(), "stella-state-dir-"));
  cleanups.push(async () => {
    (await removeFolder(configDir)).unwrap();
  });
  return configDir;
};

const hoursFromNow = (hours: number) =>
  Temporal.Now.instant().add({ hours }).epochMilliseconds;

describe("sweepTempDirs", () => {
  test("removes an old folder unless its process still runs", async () => {
    const configDir = newConfigDir();
    const left = makeProcessTempDir(configDir);
    const inUse = makeProcessTempDir(configDir);
    expect(recordTempDirOwner(inUse, process.pid)).toBe(true);

    expect(await sweepTempDirs({ configDir, nowMs: hoursFromNow(1) })).toEqual(
      [],
    );
    expect([left, inUse].map((dir) => existsSync(dir))).toEqual([true, true]);

    expect(await sweepTempDirs({ configDir, nowMs: hoursFromNow(25) })).toEqual(
      [],
    );
    expect([left, inUse].map((dir) => existsSync(dir))).toEqual([false, true]);
  });

  test("names each folder that stays and goes on with the others", async () => {
    const configDir = newConfigDir();
    const dirs = [makeProcessTempDir(configDir), makeProcessTempDir(configDir)];
    const tried: string[] = [];
    const stayed = await sweepTempDirs({
      configDir,
      nowMs: hoursFromNow(25),
      remove: async (dir) => {
        tried.push(dir);
        return Result.err(
          new FolderNotRemovedError({
            message: "held",
            code: "EBUSY",
            cause: dir,
          }),
        );
      },
    });
    expect(tried.toSorted()).toEqual(dirs.toSorted());
    expect(stayed.map(({ cause }) => cause)).toEqual(tried);
  });
});

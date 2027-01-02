import { Result } from "better-result";
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  FolderNotRemovedError,
  removeFolder,
} from "@stll/concurrency/remove-folder";
import { Temporal } from "@stll/time";

import {
  isFirstNaming,
  makeProbeDir,
  makeProcessTempDir,
  recordDirOwner,
  sweepProbeDirs,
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
    expect(recordDirOwner(inUse, process.pid)).toBe(true);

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
    expect(stayed.map(({ dir }) => dir)).toEqual(tried);
    expect(stayed.map(({ error }) => error.cause)).toEqual(tried);
  });
});

/** The id of a process that ran and has ended. */
const endedPid = async () => {
  const child = Bun.spawn([process.execPath, "-e", ""]);
  await child.exited;
  return child.pid;
};

describe("sweepProbeDirs", () => {
  test("removes an old probe's folder once its process has ended", async () => {
    const configDir = newConfigDir();
    const ended = makeProbeDir(configDir).unwrap();
    const running = makeProbeDir(configDir).unwrap();
    expect(recordDirOwner(ended, await endedPid())).toBe(true);
    // As a probe of an earlier release leaves one.
    const empty = mkdtempSync(path.join(configDir, "probe-"));
    const there = () =>
      [ended, running, empty].map((folder) => existsSync(folder));

    await sweepProbeDirs({ configDir, nowMs: hoursFromNow(23) });
    expect(there()).toEqual([true, true, true]);
    expect(
      await sweepProbeDirs({ configDir, nowMs: hoursFromNow(25) }),
    ).toEqual([]);
    expect(there()).toEqual([false, true, false]);
  });

  test("leaves everything else in the agent's state directory", async () => {
    const configDir = newConfigDir();
    const pid = await endedPid();
    for (const name of [
      "probe",
      "probe-",
      "probe-abc12",
      "probe-abc1234",
      "probe-abc_12",
      "Probe-abc123",
      "my-probe-abc123",
      "probes-abc123",
    ]) {
      const dir = path.join(configDir, name);
      mkdirSync(dir);
      recordDirOwner(dir, pid);
    }
    // The agent's own folder can have a name of the same form.
    mkdirSync(path.join(configDir, "probe-models"));
    writeFileSync(path.join(configDir, "probe-models", "list.json"), "[]");
    writeFileSync(path.join(configDir, "probe-file12"), "");
    const before = readdirSync(configDir).toSorted();
    expect(before).toHaveLength(10);

    await sweepProbeDirs({ configDir, nowMs: hoursFromNow(25) });
    expect(readdirSync(configDir).toSorted()).toEqual(before);
  });

  test("a link of that name stays, and so does what it leads to", async () => {
    const configDir = newConfigDir();
    const elsewhere = newConfigDir();
    const link = path.join(configDir, "probe-abc123");
    // A junction on Windows, which needs no permission of its own.
    symlinkSync(elsewhere, link, "junction");

    await sweepProbeDirs({ configDir, nowMs: hoursFromNow(25) });
    expect(readdirSync(configDir)).toEqual(["probe-abc123"]);
    expect(existsSync(elsewhere)).toBe(true);
  });

  test("tries each folder once", async () => {
    const configDir = newConfigDir();
    const dir = makeProbeDir(configDir).unwrap();
    recordDirOwner(dir, await endedPid());
    const tried: unknown[] = [];
    const error = new FolderNotRemovedError({
      message: "held",
      code: "EBUSY",
      cause: null,
    });
    const left = await sweepProbeDirs({
      configDir,
      nowMs: hoursFromNow(25),
      remove: async (folder, options) => {
        tried.push([folder, options]);
        return Result.err(error);
      },
    });
    expect(tried).toEqual([[dir, { limitMs: 0 }]]);
    expect(left).toEqual([{ dir, error }]);
  });
});

test("a folder that stays is named once, another one too", () => {
  const configDir = newConfigDir();
  const [first, second] = [
    path.join(configDir, "a"),
    path.join(configDir, "b"),
  ];
  expect([first, first, second, first, second].map(isFirstNaming)).toEqual([
    true,
    false,
    true,
    false,
    false,
  ]);
});

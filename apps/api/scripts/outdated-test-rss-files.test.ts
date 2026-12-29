import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  filesChangedSince,
  outdatedTestRssFiles,
  PLANNED_FILE_SECONDS,
} from "./outdated-test-rss-files";
import { TEST_BATCH_KIND } from "./test-batch-plan";

const row = (runId: string) => ({
  peakMb: 42,
  baselineMb: 30,
  source: { runId, job: "measure" },
});
const run = (commit: string) => ({
  commit,
  measuredAt: "2026-10-04T03:10:00.000Z",
});

test("a file is outdated without a row or when it changed since its own run", () => {
  const changes = new Map([
    [
      "sunday",
      new Map([
        ["src/early.test.ts", 1],
        ["src/late.test.ts", 1],
      ]),
    ],
    ["tuesday", new Map([["src/early.test.ts", 2]])],
  ]);
  expect(
    outdatedTestRssFiles({
      files: [
        "src/early.test.ts",
        "src/late.test.ts",
        "src/new.test.ts",
        "src/same.test.ts",
      ],
      table: {
        runs: { "1": run("sunday"), "2": run("tuesday") },
        files: {
          "src/early.test.ts": row("2"),
          // Changed on Monday and measured on Tuesday.
          "src/late.test.ts": row("2"),
          "src/same.test.ts": row("1"),
          "src/deleted.test.ts": row("1"),
        },
      },
      changedSince: (commit) => changes.get(commit) ?? new Map(),
      kindOf: () => TEST_BATCH_KIND.regular,
    }),
  ).toEqual({
    selected: ["src/new.test.ts", "src/early.test.ts"],
    waiting: [],
  });
});

test("a run with too many files takes those without a row, then the longest changed", () => {
  const [a, b, c, d, e] = [
    "src/a.test.ts",
    "src/b.test.ts",
    "src/c.test.ts",
    "src/d.test.ts",
    "src/e.test.ts",
  ] as const;
  const options = {
    files: [a, b, c, d, e],
    table: {
      runs: { "1": run("early"), "2": run("late") },
      files: {
        [a]: row("1"),
        [b]: row("1"),
        [d]: row("2"),
      },
    },
    changedSince: (commit: string) =>
      new Map(
        commit === "early"
          ? [
              [a, 30],
              [b, 10],
            ]
          : [[d, 20]],
      ),
    kindOf: () => TEST_BATCH_KIND.regular,
  };
  expect(
    outdatedTestRssFiles({
      ...options,
      seconds: 3 * PLANNED_FILE_SECONDS.regular,
    }),
  ).toEqual({
    selected: [c, e, b],
    waiting: [d, a],
  });
});

test("a run takes fewer files when they need a database", () => {
  const files = Array.from({ length: 900 }, (_, i) => `src/${i}.test.ts`);
  const options = {
    files,
    table: { runs: {}, files: {} },
    changedSince: () => new Map<string, number>(),
  };
  const { db, regular } = TEST_BATCH_KIND;
  expect(
    outdatedTestRssFiles({ ...options, kindOf: () => regular }).waiting,
  ).toEqual([]);
  const { selected, waiting } = outdatedTestRssFiles({
    ...options,
    kindOf: () => db,
  });
  expect(selected).toEqual(files.slice(0, 200));
  expect(waiting).toEqual(files.slice(200));
});

test("changes since a commit are read from the whole history after it", () => {
  const root = mkdtempSync(path.join(tmpdir(), "outdated-test-rss-"));
  let day = 0;
  const git = (...args: string[]) => {
    const date = `2026-10-0${day + 1}T03:10:00Z`;
    const result = Bun.spawnSync(
      [
        "git",
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      {
        cwd: root,
        env: { ...process.env, GIT_COMMITTER_DATE: date },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(result.exitCode).toBe(0);
    return result.stdout.toString().trim();
  };
  const api = path.join(root, "apps/api");
  const write = (file: string, content: string) =>
    writeFileSync(path.join(api, file), content);
  const commit = (message: string) => {
    git("add", "-A");
    git("commit", "-q", "-m", message);
    day += 1;
    return git("rev-parse", "HEAD");
  };
  try {
    git("init", "-q");
    mkdirSync(path.join(api, "src"), { recursive: true });
    for (const file of ["changed", "moved", "same"]) {
      write(`src/${file}.test.ts`, `// ${file}\n`);
    }
    writeFileSync(path.join(root, "outside.test.ts"), "");
    const measured = commit("measured");
    write("src/changed.test.ts", "// changed again\n");
    writeFileSync(path.join(root, "outside.test.ts"), "// changed\n");
    commit("the next day");
    renameSync(
      path.join(api, "src/moved.test.ts"),
      path.join(api, "src/ünïcode name.test.ts"),
    );
    write("src/changed.test.ts", "// and again\n");
    const head = commit("the day after");
    const seconds = (date: string) => Date.parse(date) / 1000;
    expect(Object.fromEntries(filesChangedSince(api, measured))).toEqual({
      "src/changed.test.ts": seconds("2026-10-02T03:10:00Z"),
      "src/moved.test.ts": seconds("2026-10-03T03:10:00Z"),
      "src/ünïcode name.test.ts": seconds("2026-10-03T03:10:00Z"),
    });
    expect(filesChangedSince(api, head).size).toBe(0);
    // "Could not compare" never reads as "nothing changed".
    expect(() => filesChangedSince(api, "0".repeat(40))).toThrow(
      "Cannot compare the API tests with",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

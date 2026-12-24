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
} from "./outdated-test-rss-files";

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
    ["sunday", new Set(["src/early.test.ts", "src/late.test.ts"])],
    ["tuesday", new Set(["src/early.test.ts"])],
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
      changedSince: (commit) => changes.get(commit) ?? new Set(),
    }),
  ).toEqual({
    selected: ["src/new.test.ts", "src/early.test.ts"],
    waiting: [],
  });
});

test("a run with too many files takes those without a row, then the oldest rows", () => {
  const files = ["a", "b", "c", "d", "e"].map((name) => `src/${name}.test.ts`);
  const [a, b, c, d, e] = files;
  const options = {
    files,
    table: {
      runs: {
        "1": { commit: "early", measuredAt: "2026-10-04T03:10:00.000Z" },
        "2": { commit: "late", measuredAt: "2026-10-06T03:10:00.000Z" },
      },
      files: {
        "src/a.test.ts": row("2"),
        "src/b.test.ts": row("1"),
        "src/d.test.ts": row("1"),
      },
    },
    changedSince: () => new Set(files),
  };
  expect(outdatedTestRssFiles({ ...options, limit: 3 })).toEqual({
    selected: [c, e, b],
    waiting: [d, a],
  });
});

test("changes since a commit are read from the whole history after it", () => {
  const root = mkdtempSync(path.join(tmpdir(), "outdated-test-rss-"));
  const git = (...args: string[]) => {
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
      { cwd: root, stdout: "pipe", stderr: "pipe" },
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
    const head = commit("the day after");
    expect([...filesChangedSince(api, measured)].toSorted()).toEqual([
      "src/changed.test.ts",
      "src/moved.test.ts",
      "src/ünïcode name.test.ts",
    ]);
    expect(filesChangedSince(api, head).size).toBe(0);
    // "Could not compare" never reads as "nothing changed".
    expect(() => filesChangedSince(api, "0".repeat(40))).toThrow(
      "Cannot compare the API tests with",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  headsToRead,
  type RestampCandidate,
  restampDecisions,
} from "./migration-restamp-targets";

const env = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
);

let root = "";
const git = (...args: string[]) => {
  const result = Bun.spawnSync(["git", "-C", root, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return result.stdout.toString().trim();
};
const migration = (name: string) => {
  const directory = path.join(root, "apps/api/drizzle", name);
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "migration.sql"), `-- ${name}\n`);
};
const commit = (message: string) => {
  git("add", "-A");
  git("commit", "--quiet", "-m", message);
  return git("rev-parse", "HEAD");
};
/** A branch from `start` that runs `change` and returns its head commit. */
const branchFrom = (start: string, name: string, change: () => void) => {
  git("switch", "--quiet", "-c", name, start);
  change();
  const head = commit(name);
  git("switch", "--quiet", "main");
  return head;
};

const heads: Record<string, string> = {};
let main = "";

// Main gains a migration after every branch below started, except the one
// that merged main again and the one already re-stamped past it.
beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "migration-restamp-targets-"));
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "commit.gpgsign", "false");
  migration("20260101000000_initial");
  writeFileSync(path.join(root, "README.md"), "fixture\n");
  const start = commit("initial");
  const stale = () => {
    migration("20260101010000_feature");
  };
  heads["stale"] = branchFrom(start, "stale", stale);
  heads["second"] = branchFrom(start, "second", () => {
    migration("20260101010000_first");
    migration("20260101030000_second");
  });
  heads["newest"] = branchFrom(start, "newest", () => {
    migration("20260101030000_feature");
  });
  heads["no-migration"] = branchFrom(start, "no-migration", () => {
    writeFileSync(path.join(root, "README.md"), "changed\n");
  });
  for (const name of ["draft", "unarmed", "fork", "queued", "dispatched"]) {
    heads[name] = branchFrom(start, name, stale);
  }
  heads["release"] = branchFrom(start, "release/v1.0.0", stale);
  migration("20260101020000_main");
  main = commit("main migration");
  heads["merged-main"] = branchFrom(main, "merged-main", () => {
    migration("20260101010000_feature");
  });
  heads["restamped"] = branchFrom(main, "restamped", () => {
    migration("20260101020001_feature");
  });
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const pull = (
  name: string,
  number: number,
  overrides: Partial<RestampCandidate> = {},
): RestampCandidate => ({
  number,
  isDraft: false,
  isCrossRepository: false,
  headRefName: name === "release" ? "release/v1.0.0" : name,
  headRefOid: heads[name] ?? "",
  armed: true,
  queued: false,
  ...overrides,
});

describe("armed pull requests a newer main migration passed", () => {
  test("picks each armed same-repository head whose migration sorts before main's newest", () => {
    const pulls = [
      pull("stale", 1),
      pull("second", 2),
      pull("newest", 3),
      pull("no-migration", 4),
      pull("draft", 5, { isDraft: true }),
      pull("unarmed", 6, { armed: false }),
      pull("fork", 7, { isCrossRepository: true }),
      pull("queued", 8, { queued: true }),
      pull("dispatched", 9),
      pull("release", 10),
      pull("merged-main", 11),
      pull("restamped", 12),
    ];
    const dispatchedHeads = new Set([heads["dispatched"] ?? ""]);
    expect(
      restampDecisions({ cwd: root, baseRef: main, pulls, dispatchedHeads }),
    ).toEqual([
      {
        type: "restamp",
        number: 1,
        headRefName: "stale",
        headRefOid: heads["stale"] ?? "",
        stale: ["apps/api/drizzle/20260101010000_feature"],
      },
      // Only the migration that sorts before main's moves; the re-stamp
      // keeps the later one's order.
      {
        type: "restamp",
        number: 2,
        headRefName: "second",
        headRefOid: heads["second"] ?? "",
        stale: ["apps/api/drizzle/20260101010000_first"],
      },
      { type: "skip", number: 3, reason: "no-stale-migration" },
      { type: "skip", number: 4, reason: "no-stale-migration" },
      { type: "skip", number: 5, reason: "draft" },
      { type: "skip", number: 6, reason: "unarmed" },
      { type: "skip", number: 7, reason: "fork" },
      { type: "skip", number: 8, reason: "queued" },
      { type: "skip", number: 9, reason: "already-dispatched" },
      { type: "skip", number: 10, reason: "release-branch" },
      // Main's own migrations on a branch that merged main are not its own.
      {
        type: "restamp",
        number: 11,
        headRefName: "merged-main",
        headRefOid: heads["merged-main"] ?? "",
        stale: ["apps/api/drizzle/20260101010000_feature"],
      },
      // A head re-stamped once is a no-op for every later run.
      { type: "skip", number: 12, reason: "no-stale-migration" },
    ]);
    // Only heads that pass the metadata checks are fetched and read.
    expect(
      headsToRead({ pulls, dispatchedHeads }).map(({ number }) => number),
    ).toEqual([1, 2, 3, 4, 11, 12]);
  });

  test("a head stamped exactly at main's newest is stale", () => {
    const head = branchFrom(main, "same-stamp", () => {
      migration("20260101020000_other");
    });
    expect(
      restampDecisions({
        cwd: root,
        baseRef: main,
        pulls: [
          {
            ...pull("stale", 13),
            headRefName: "same-stamp",
            headRefOid: head,
          },
        ],
        dispatchedHeads: new Set(),
      }),
    ).toEqual([
      {
        type: "restamp",
        number: 13,
        headRefName: "same-stamp",
        headRefOid: head,
        stale: ["apps/api/drizzle/20260101020000_other"],
      },
    ]);
  });

  test("a head the fetch could not bring skips only itself", () => {
    expect(
      restampDecisions({
        cwd: root,
        baseRef: main,
        pulls: [pull("stale", 19), pull("second", 20)],
        dispatchedHeads: new Set(),
        unavailableHeads: new Set([heads["stale"] ?? ""]),
      }).map((decision) =>
        decision.type === "skip" ? decision.reason : decision.number,
      ),
    ).toEqual(["head-unavailable", 20]);
  });

  test("an unsafe branch name or head is never read", () => {
    const pulls = [
      pull("stale", 14, { headRefName: "-stale" }),
      pull("stale", 15, { headRefName: "a..b" }),
      pull("stale", 16, { headRefName: "main" }),
      pull("stale", 17, { headRefName: "with space" }),
      pull("stale", 18, { headRefOid: "HEAD" }),
    ];
    expect(headsToRead({ pulls, dispatchedHeads: new Set() })).toEqual([]);
    expect(
      restampDecisions({
        cwd: root,
        baseRef: main,
        pulls,
        dispatchedHeads: new Set(),
      }).map((decision) => decision.type === "skip" && decision.reason),
    ).toEqual(Array.from({ length: 5 }, () => "unsafe-branch"));
  });
});

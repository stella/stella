import { panic } from "better-result";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseSync } from "oxc-parser";

import {
  gitRenameArguments,
  parseGitRenames,
} from "@stll/scripts/src/git-renames";
import { treeBaseRevision } from "@stll/scripts/src/tree-base-revision";

import { replayImportClosure } from "../case-law-replay-imports.ts";
import { REPLAY_WRITER_REGISTRY } from "../case-law-replay-writer-registry.ts";
import type { ReplayWriterOwner } from "../case-law-replay-writer-registry.ts";
import { getPropertyName, isAstNode, staticStringValue } from "../utils.ts";
import { auditReplayWriters } from "./case-law-replay-census.ts";
import { lintSingleRule } from "./lint-single-rule.ts";
import {
  addedPendingSites,
  readReplayWriterDebt,
  replayWriterDebt,
} from "./read-replay-writer-registry.ts";

const root = path.resolve(import.meta.dir, "../..");

setDefaultTimeout(30_000);
// The census parses every module the replay writers import and lints each
// candidate: 7 s alone, 22-30 s beside the other rule suites on CI runners.
const CENSUS_TIMEOUT_MS = 90_000;

const key = ({ file, owner }: { file: string; owner: string }) =>
  `${file}::${owner}`;

const registered: readonly ReplayWriterOwner[] = REPLAY_WRITER_REGISTRY;

describe.serial("replay writer classifications", () => {
  test("replay follows workspace links without scanning installed dependencies", () => {
    const files = [...replayImportClosure(root)];
    expect(files.some((file) => file.startsWith("packages/"))).toBe(true);
    expect(
      files.filter((file) => file.split("/").includes("node_modules")),
    ).toEqual([]);
  });

  test(
    "every unguarded replay owner has exactly one current classification",
    async () => {
      const actual = await auditReplayWriters(root);
      // Sorted like the census: a missing, extra or miscounted owner shows up
      // as one differing row.
      expect(
        registered.map(({ file, owner, sites }) => ({
          file,
          owner,
          sites: sites ?? 1,
        })),
      ).toEqual(actual);
      expect(new Set(registered.map(key)).size).toBe(registered.length);
      for (const { sites } of registered) {
        expect(sites === undefined || sites > 1).toBe(true);
      }
    },
    CENSUS_TIMEOUT_MS,
  );
  test("pending owners cannot be added against the merge base", () => {
    const relative = ".oxlint-plugins/case-law-replay-writer-registry.ts";
    const base = treeBaseRevision({ repoRoot: root });
    const tracked = execFileSync(
      "git",
      ["ls-tree", "--name-only", base, relative],
      { cwd: root, encoding: "utf-8", maxBuffer: 2 ** 30 },
    ).trim();
    if (tracked === "") {
      return;
    }
    const previous = execFileSync("git", ["show", `${base}:${relative}`], {
      cwd: root,
      encoding: "utf-8",
      maxBuffer: 2 ** 30,
    });
    const renames = parseGitRenames(
      execFileSync("git", gitRenameArguments(base), {
        cwd: root,
        encoding: "utf-8",
        maxBuffer: 2 ** 30,
      }),
    );
    expect(
      addedPendingSites(
        replayWriterDebt(registered),
        readReplayWriterDebt(previous),
        new Map(renames.map(({ from, to }) => [from, to])),
      ),
    ).toEqual([]);
  });
  test("adding pending debt fails while resolving it can only shrink the registry", () => {
    const original = replayWriterDebt(registered);
    const newFile = "apps/api/src/lib/new-replay-writer.ts";
    const extra = { file: newFile, kind: "pending", sites: 1 } as const;
    expect(addedPendingSites([...original, extra], original)).toEqual([
      { file: newFile, added: 1 },
    ]);
    expect(addedPendingSites(original.slice(1), original)).toEqual([]);
    const firstPending =
      original.find(({ kind }) => kind === "pending") ??
      panic("The registry has no pending debt to exercise");
    const firstFile = firstPending.file;
    // A pending write that moves to another owner in its file adds no debt;
    // one more in an owner already listed does.
    const regrouped = [
      ...original.filter(({ file }) => file !== firstFile),
      {
        file: firstFile,
        kind: "pending",
        sites: original
          .filter(({ file, kind }) => file === firstFile && kind === "pending")
          .reduce((total, { sites }) => total + sites, 0),
      } as const,
    ];
    expect(addedPendingSites(regrouped, original)).toEqual([]);
    const grown = original.map((debt) =>
      debt === firstPending ? { ...debt, sites: debt.sites + 1 } : debt,
    );
    expect(addedPendingSites(grown, original)).toEqual([
      { file: firstFile, added: 1 },
    ]);
    // A moved file keeps its debt under its new path, and gains none.
    const movedPath = "apps/api/src/lib/moved-owner.ts";
    const movedFile = original.map((debt) =>
      debt.file === firstFile ? { ...debt, file: movedPath } : debt,
    );
    const firstFilePending = original
      .filter(({ file, kind }) => file === firstFile && kind === "pending")
      .reduce((total, { sites }) => total + sites, 0);
    expect(firstFilePending).toBeGreaterThan(0);
    expect(addedPendingSites(movedFile, original)).toEqual([
      { file: movedPath, added: firstFilePending },
    ]);
    const renamed = new Map([[firstFile, movedPath]]);
    expect(addedPendingSites(movedFile, original, renamed)).toEqual([]);
    expect(
      addedPendingSites(
        [...movedFile, { ...extra, file: movedPath }],
        original,
        renamed,
      ),
    ).toEqual([{ file: movedPath, added: 1 }]);
    // The source reader agrees with the registry it reads.
    expect(
      readReplayWriterDebt(
        readFileSync(
          path.join(root, ".oxlint-plugins/case-law-replay-writer-registry.ts"),
          "utf-8",
        ),
      ),
    ).toEqual(original);
  });
  test("the rule lets through only the writes an owner lists, wherever they sit", async () => {
    const listed =
      registered.find(
        ({ owner, sites }) => sites === 2 && !owner.includes("."),
      ) ?? panic("The registry lists no top-level owner with two writes");
    const lint = async (source: string) =>
      await lintSingleRule("no-unguarded-case-law-replay-write", source, {
        sourcePath: listed.file,
        ruleOptions: { mode: "enforce" },
      });
    const owner = (writes: number, padding: number) =>
      [
        ...Array.from({ length: padding }, () => ""),
        `export const ${listed.owner} = async (tx, table) => {`,
        ...Array.from(
          { length: writes },
          (_, index) => `  await tx.update(table).set({ column${index}: 1 });`,
        ),
        "};",
      ].join("\n");
    // Concurrent cases share one oxlint run.
    const [listedCount, movedDown, oneMore, nestedNamesake] = await Promise.all(
      [
        owner(2, 0),
        owner(2, 40),
        owner(3, 0),
        [
          "export const other = async (tx, table) => {",
          `  const ${listed.owner} = async () => {`,
          "    await tx.update(table).set({ column: 1 });",
          "  };",
          `  await ${listed.owner}();`,
          "};",
        ].join("\n"),
      ].map(lint),
    );
    // The listed count passes at any line; one more write is reported.
    expect(listedCount).toEqual([]);
    expect(movedDown).toEqual([]);
    expect(oneMore).toEqual([4]);
    // A same-named function nested elsewhere is another owner.
    expect(nestedNamesake).toEqual([3]);
  });
  test("a stated site count is above one", () => {
    const registry = (entry: string) =>
      `export const REPLAY_WRITER_REGISTRY = [${entry}] as const;`;
    expect(() =>
      readReplayWriterDebt(
        registry(`{ file: "a.ts", owner: "f", sites: 1, kind: "pending" }`),
      ),
    ).toThrow("sites must be an integer above one");
    expect(
      readReplayWriterDebt(
        registry(`{ file: "a.ts", owner: "f", sites: 2, kind: "pending" }`),
      ),
    ).toEqual([{ file: "a.ts", kind: "pending", sites: 2 }]);
  });
  test("each permanent transition names a real executable invariant", () => {
    for (const owner of registered) {
      switch (owner.kind) {
        case "pending":
          break;
        case "transition": {
          const source = readFileSync(
            path.join(root, owner.invariant.file),
            "utf-8",
          );
          const parsed = parseSync(owner.invariant.file, source, {
            range: true,
          });
          let found = false;
          const visit = (node: unknown): void => {
            if (!isAstNode(node)) {
              return;
            }
            // A test inside a skipped or todo suite never runs, so it proves
            // nothing.
            if (
              node.type === "CallExpression" &&
              isAstNode(node.callee) &&
              node.callee.type === "MemberExpression" &&
              isAstNode(node.callee.object) &&
              node.callee.object.type === "Identifier" &&
              node.callee.object.name === "describe" &&
              ["skip", "todo"].includes(getPropertyName(node.callee) ?? "")
            ) {
              return;
            }
            if (
              node.type === "CallExpression" &&
              isAstNode(node.callee) &&
              getPropertyName(node.callee) === "test" &&
              Array.isArray(node.arguments) &&
              staticStringValue(node.arguments.at(0)) === owner.invariant.test
            ) {
              found = true;
            }
            for (const [property, value] of Object.entries(node)) {
              if (property === "parent") {
                continue;
              }
              if (Array.isArray(value)) {
                for (const child of value) {
                  visit(child);
                }
              } else {
                visit(value);
              }
            }
          };
          visit(parsed.program);
          expect({
            owner: key(owner),
            invariant: owner.invariant,
            found,
          }).toEqual({
            owner: key(owner),
            invariant: owner.invariant,
            found: true,
          });
          break;
        }
        default:
          owner satisfies never;
      }
    }
  });
});

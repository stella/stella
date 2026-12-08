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

import { REPLAY_WRITER_REGISTRY } from "../case-law-replay-writer-registry.ts";
import { getPropertyName, isAstNode, staticStringValue } from "../utils.ts";
import { auditReplayWriters } from "./case-law-replay-census.ts";
import {
  addedPendingOwners,
  readReplayWriterRegistry,
} from "./read-replay-writer-registry.ts";

const root = path.resolve(import.meta.dir, "../..");

setDefaultTimeout(30_000);

const key = ({ file, line }: { file: string; line: number }) =>
  `${file}:${line}`;

describe.serial("replay writer classifications", () => {
  test("every unguarded replay owner has exactly one current classification", async () => {
    const actual = await auditReplayWriters(root);
    expect(REPLAY_WRITER_REGISTRY.map(key)).toEqual(actual.map(key));
    expect(new Set(REPLAY_WRITER_REGISTRY.map(key)).size).toBe(
      REPLAY_WRITER_REGISTRY.length,
    );
  });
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
      addedPendingOwners(
        REPLAY_WRITER_REGISTRY,
        readReplayWriterRegistry(previous),
        new Map(renames.map(({ from, to }) => [from, to])),
      ),
    ).toEqual([]);
  });
  test("adding pending debt fails while resolving it can only shrink the registry", () => {
    const original = [...REPLAY_WRITER_REGISTRY];
    const extra = {
      file: "apps/api/src/lib/new-replay-writer.ts",
      line: 1,
      kind: "pending",
    } as const;
    expect(addedPendingOwners([...original, extra], original)).toEqual([extra]);
    expect(addedPendingOwners(original.slice(1), original)).toEqual([]);
    // An edit above a pending owner moves its line; that adds no debt.
    const moved = original.map((owner, index) =>
      index === 0 ? { ...owner, line: owner.line + 3 } : owner,
    );
    expect(addedPendingOwners(moved, original)).toEqual([]);
    const sameFile = { ...extra, file: original[0]?.file ?? extra.file };
    expect(addedPendingOwners([...original, sameFile], original)).toHaveLength(
      1,
    );
    // A moved file keeps its debt under its new path, and gains none.
    const firstFile = original[0]?.file ?? extra.file;
    const movedFile = original.map((owner) =>
      owner.file === firstFile
        ? { ...owner, file: "apps/api/src/lib/moved-owner.ts" }
        : owner,
    );
    const firstFilePending = original.filter(
      (owner) => owner.file === firstFile && owner.kind === "pending",
    ).length;
    expect(firstFilePending).toBeGreaterThan(0);
    expect(addedPendingOwners(movedFile, original)).toHaveLength(
      firstFilePending,
    );
    expect(
      addedPendingOwners(
        movedFile,
        original,
        new Map([[firstFile, "apps/api/src/lib/moved-owner.ts"]]),
      ),
    ).toEqual([]);
    expect(
      addedPendingOwners(
        [...movedFile, { ...extra, file: "apps/api/src/lib/moved-owner.ts" }],
        original,
        new Map([[firstFile, "apps/api/src/lib/moved-owner.ts"]]),
      ),
    ).toHaveLength(1);
    expect(
      readReplayWriterRegistry(
        readFileSync(
          path.join(root, ".oxlint-plugins/case-law-replay-writer-registry.ts"),
          "utf-8",
        ),
      ),
    ).toEqual(original);
  });
  test("each permanent transition names a real executable invariant", () => {
    for (const owner of REPLAY_WRITER_REGISTRY) {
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

import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";

import {
  PRUNABLE_BASELINE_WRITERS,
  PRUNABLE_BASELINES,
  pruneViolations,
} from "./autofix-baseline-prune";
import { isAutofixProtectedPath } from "./autofix-protected-paths";
import { BASELINE_PATHS } from "./baseline-paths";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const atPath = (value: unknown, collection: readonly string[]): unknown => {
  let current = value;
  for (const key of collection) {
    current = isRecord(current) ? current[key] : undefined;
  }
  return current;
};

test("only protected, registered baselines are prunable", () => {
  const registered = new Set<string>(Object.values(BASELINE_PATHS));
  for (const { path } of PRUNABLE_BASELINES) {
    expect(registered.has(path), path).toBe(true);
    // Protection stays the default; pruning is an exception the workflow
    // grants after verification, never a removal from the protected list.
    expect(isAutofixProtectedPath(path), path).toBe(true);
  }
  expect(new Set(PRUNABLE_BASELINES.map(({ path }) => path)).size).toBe(
    PRUNABLE_BASELINES.length,
  );
  for (const { write } of PRUNABLE_BASELINE_WRITERS) {
    expect(readFileSync(write[1], "utf-8").length).toBeGreaterThan(0);
  }
});

test("each committed baseline exposes its entries where the registry says", () => {
  for (const { path, collection } of PRUNABLE_BASELINES) {
    const text = readFileSync(path, "utf-8");
    const entries = atPath(JSON.parse(text), collection);
    expect(typeof entries === "object" && entries !== null, path).toBe(true);
    expect(pruneViolations(path, text, text), path).toEqual([]);
  }
});

test("the design lint backlog only permits lower counts", () => {
  const before = JSON.stringify({
    "shadcn/no-restyle": {
      "apps/web/src/example.tsx": 2,
    },
  });
  const rewritten = (entries: Record<string, number>) =>
    JSON.stringify({ "shadcn/no-restyle": entries });

  expect(
    pruneViolations(
      BASELINE_PATHS.designLint,
      before,
      rewritten({ "apps/web/src/example.tsx": 1 }),
    ),
  ).toEqual([]);
  expect(
    pruneViolations(
      BASELINE_PATHS.designLint,
      before,
      rewritten({ "apps/web/src/example.tsx": 3 }),
    ),
  ).not.toEqual([]);
  expect(
    pruneViolations(
      BASELINE_PATHS.designLint,
      before,
      rewritten({
        "apps/web/src/example.tsx": 2,
        "apps/web/src/new-example.tsx": 1,
      }),
    ),
  ).not.toEqual([]);
});

test("deleting a committed entry is applied and adding one is refused", () => {
  let exercised = 0;
  for (const { path, collection } of PRUNABLE_BASELINES) {
    const text = readFileSync(path, "utf-8");
    const document: unknown = JSON.parse(text);
    const entries = atPath(document, collection);
    const replace = (next: unknown) =>
      JSON.stringify(
        collection.length === 0 || !isRecord(document)
          ? next
          : { ...document, [collection.join(".")]: next },
        null,
        2,
      );
    if (Array.isArray(entries)) {
      const first: unknown = entries[0];
      if (first === undefined) {
        continue;
      }
      expect(
        pruneViolations(path, text, replace(entries.slice(1))),
        path,
      ).toEqual([]);
      expect(
        pruneViolations(path, text, replace([...entries, first])),
        path,
      ).not.toEqual([]);
      exercised += 1;
    } else if (typeof entries === "object" && entries !== null) {
      const keys = Object.keys(entries);
      const [firstKey] = keys;
      if (firstKey === undefined) {
        continue;
      }
      const rest = Object.fromEntries(
        Object.entries(entries).filter(([key]) => key !== firstKey),
      );
      expect(pruneViolations(path, text, replace(rest)), path).toEqual([]);
      expect(
        pruneViolations(
          path,
          text,
          replace({
            ...entries,
            "autofix-test::new-entry": Reflect.get(entries, firstKey),
          }),
        ),
        path,
      ).not.toEqual([]);
      exercised += 1;
    }
  }
  expect(exercised).toBeGreaterThanOrEqual(4);
});

test("an unregistered baseline is never prunable", () => {
  expect(pruneViolations(BASELINE_PATHS.bundle, '{"a":1}', "{}")).toEqual([
    `${BASELINE_PATHS.bundle} is not a shrink-only baseline`,
  ]);
  expect(pruneViolations(".changeset/release.md", "x", "")).not.toEqual([]);
});

test("determinism baselines only permit lower counts and deleted files", () => {
  const before = JSON.stringify({
    "apps/api/src/example.test.ts": {
      count: 3,
      owner: "api",
      reason: "pre-kit census; migrate to @stll/test-kit",
    },
  });
  const lowered = JSON.stringify({
    "apps/api/src/example.test.ts": {
      count: 1,
      owner: "api",
      reason: "pre-kit census; migrate to @stll/test-kit",
    },
  });
  const raised = JSON.stringify({
    "apps/api/src/example.test.ts": {
      count: 4,
      owner: "api",
      reason: "pre-kit census; migrate to @stll/test-kit",
    },
  });
  const reworded = JSON.stringify({
    "apps/api/src/example.test.ts": {
      count: 1,
      owner: "api",
      reason: "changed reason",
    },
  });

  for (const path of [
    BASELINE_PATHS.testAmbientTime,
    BASELINE_PATHS.testRealTimers,
  ]) {
    expect(pruneViolations(path, before, lowered), path).toEqual([]);
    expect(pruneViolations(path, before, "{}"), path).toEqual([]);
    expect(pruneViolations(path, before, raised), path).not.toEqual([]);
    expect(pruneViolations(path, before, reworded), path).not.toEqual([]);
  }
});

test("a failed format restores the original baseline and retry prunes to stable formatted metadata", () => {
  const cwd = mkdtempSync(nodePath.join(tmpdir(), "baseline-prune-"));
  try {
    const file = BASELINE_PATHS.mutationQueryInvalidation;
    const target = nodePath.join(cwd, file);
    mkdirSync(nodePath.dirname(target), { recursive: true });
    const metadata = { migratedMutationTargets: { save: ["list", "detail"] } };
    const after = { entries: { kept: "existing" }, ...metadata };
    const before = JSON.stringify({
      ...metadata,
      entries: { ...after.entries, stale: "removed" },
    });
    writeFileSync(target, before);
    const writer = PRUNABLE_BASELINE_WRITERS.find(({ baselines }) =>
      baselines.some(({ path }) => path === file),
    );
    if (!writer) {
      throw new TypeError("Missing query invalidation writer");
    }
    const writerPath = nodePath.join(cwd, writer.write[1]);
    const rewrite = `await Bun.write(${JSON.stringify(file)}, ${JSON.stringify(JSON.stringify(after, null, 2))});`;
    const prune = () =>
      Bun.spawnSync(
        [
          process.execPath,
          nodePath.join(import.meta.dir, "autofix-baseline-prune.ts"),
          "prune",
        ],
        { cwd },
      );
    // Make the configuration invalid only after the writer has finished.
    writeFileSync(
      writerPath,
      `${rewrite}\nawait Bun.write("bunfig.toml", "[fmt");`,
    );
    const failed = prune();
    expect(failed.exitCode).toBe(1);
    expect(failed.stderr.toString()).toContain("bunfig.toml");
    expect(readFileSync(target, "utf-8")).toBe(before);
    rmSync(nodePath.join(cwd, "bunfig.toml"));
    writeFileSync(writerPath, rewrite);
    const successfulPrune = () => {
      const result = prune();
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      return readFileSync(target, "utf-8");
    };
    const first = successfulPrune();
    expect(JSON.parse(first)).toEqual(after);
    const check = Bun.spawnSync([process.execPath, "fmt", "--check", file], {
      cwd,
    });
    expect(check.exitCode, check.stderr.toString()).toBe(0);
    expect(successfulPrune()).toBe(first);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

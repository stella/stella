import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  capabilityCatalogFreshness,
  writeCatalogInputStamp,
} from "./capability-catalog-freshness";

const STAMP = "cli/.cache/catalog-input-hash";

type Fixture = {
  options: {
    root: string;
    inputs: string[];
    derivedOutputs: string[];
    stamp: string;
  };
  write: (file: string, contents: string) => Promise<void>;
  git: (...args: string[]) => void;
};

const withRepository = async (run: (fixture: Fixture) => Promise<void>) => {
  const root = await mkdtemp(path.join(tmpdir(), "catalog-freshness-"));
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: root });
    expect(result.exitCode).toBe(0);
  };
  const write = async (file: string, contents: string) => {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), contents);
  };
  try {
    git("init", "--quiet");
    await write("api/handlers/widgets.ts", "export const list = 1;\n");
    await write("api/handlers/gadgets.ts", "export const list = 2;\n");
    await write("api/generated/runtime.ts", "export const runtime = 1;\n");
    await write("web/page.tsx", "export const page = 1;\n");
    git("add", ".");
    git(
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--quiet",
      "--message=fixture",
    );
    const options = {
      root,
      inputs: ["api/**"],
      derivedOutputs: ["api/generated/**", "cli/capabilities/**"],
      stamp: STAMP,
    };
    writeCatalogInputStamp(options);
    await run({ options, write, git });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

test("shards stamped from the current source are fresh", async () => {
  await withRepository(async ({ options }) => {
    expect(capabilityCatalogFreshness(options)).toEqual({ status: "fresh" });
  });
});

test("an edit to an input after the export makes the shards stale", async () => {
  await withRepository(async ({ options, write }) => {
    await write("api/handlers/widgets.ts", "export const list = 3;\n");
    expect(capabilityCatalogFreshness(options)).toEqual({ status: "stale" });
  });
});

test("a removed input makes the shards stale", async () => {
  await withRepository(async ({ options, git }) => {
    git("rm", "--quiet", "api/handlers/gadgets.ts");
    expect(capabilityCatalogFreshness(options)).toEqual({ status: "stale" });
  });
});

test("other generators' outputs and files outside the inputs do not", async () => {
  await withRepository(async ({ options, write }) => {
    await write("api/generated/runtime.ts", "export const runtime = 2;\n");
    await write("web/page.tsx", "export const page = 2;\n");
    expect(capabilityCatalogFreshness(options)).toEqual({ status: "fresh" });
  });
});

test("shards with no stamp are refused, not assumed fresh", async () => {
  await withRepository(async ({ options }) => {
    await rm(path.join(options.root, STAMP));
    expect(capabilityCatalogFreshness(options)).toEqual({
      status: "unstamped",
    });
  });
});

// Every command that exports into the repository's shard directory (no
// `--out`) must stamp after it, or registry codegen refuses the shards it left.
test("every export into the repository's shard directory stamps", () => {
  const repoRoot = path.resolve(import.meta.dir, "..");
  const listed = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: repoRoot });
  expect(listed.exitCode).toBe(0);
  const exporters = listed.stdout
    .toString()
    .split("\0")
    .filter(
      (file) =>
        /\.(?:ts|json|ya?ml|sh)$/u.test(file) &&
        !file.includes(".test.") &&
        file !== "apps/api/scripts/export-capability-catalog.ts",
    )
    .filter((file) => {
      const source = readFileSync(path.join(repoRoot, file), "utf-8");
      return (
        source.includes("export-capability-catalog.ts") &&
        source.includes("--catalog-only") &&
        !source.includes('"--out"')
      );
    });
  expect(exporters.length).toBeGreaterThan(0);
  const unstamped = exporters.filter(
    (file) =>
      !/capability-catalog-freshness\.ts"?(?:,\s*"|\s+)--stamp/u.test(
        readFileSync(path.join(repoRoot, file), "utf-8"),
      ),
  );
  expect(unstamped).toEqual([]);
});

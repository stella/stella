import { expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { trackedPaths } from "../packages/scripts/src/git-tracked-paths";
import {
  capabilityCatalogFreshness,
  exportCatalogAndStamp,
} from "./capability-catalog-freshness";

const STAMP = "cli/.cache/catalog-input-hash";

type Fixture = {
  options: {
    root: string;
    inputs: string[];
    derivedOutputs: string[];
    stamp: string;
    shards: string;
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
    await write("cli/capabilities/widgets.list.json", '{"id":1}\n');
    await write("cli/capabilities/gadgets.list.json", '{"id":2}\n');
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
      shards: "cli/capabilities",
    };
    expect(exportCatalogAndStamp(options, () => 0)).toEqual({
      status: "stamped",
    });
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

test("an input deleted without staging is stale, and stamps like any tree", async () => {
  await withRepository(async ({ options }) => {
    const deleted = path.join(options.root, "api/handlers/gadgets.ts");
    await rm(deleted);
    expect(capabilityCatalogFreshness(options)).toEqual({ status: "stale" });
    expect(exportCatalogAndStamp(options, () => 0)).toEqual({
      status: "stamped",
    });
    expect(capabilityCatalogFreshness(options)).toEqual({ status: "fresh" });
    await writeFile(deleted, "export const list = 2;\n");
    expect(capabilityCatalogFreshness(options)).toEqual({ status: "stale" });
  });
});

test("an input edited while the export runs leaves the stamp behind the tree", async () => {
  await withRepository(async ({ options }) => {
    const outcome = exportCatalogAndStamp(options, () => {
      writeFileSync(
        path.join(options.root, "api/handlers/widgets.ts"),
        "export const list = 3;\n",
      );
      writeFileSync(
        path.join(options.root, "cli/capabilities/widgets.list.json"),
        '{"id":1}\n',
      );
      return 0;
    });
    expect(outcome).toEqual({ status: "stamped" });
    expect(capabilityCatalogFreshness(options)).toEqual({ status: "stale" });
  });
});

test("a failed export reports its exit code and leaves no fresh stamp", async () => {
  await withRepository(async ({ options }) => {
    const outcome = exportCatalogAndStamp(options, () => {
      rmSync(path.join(options.root, "cli/capabilities/gadgets.list.json"));
      return 3;
    });
    expect(outcome).toEqual({ status: "failed", exitCode: 3 });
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

test("a shard edited or removed after the export is stale", async () => {
  await withRepository(async ({ options, write }) => {
    await write("cli/capabilities/widgets.list.json", '{"id":3}\n');
    expect(capabilityCatalogFreshness(options)).toEqual({ status: "stale" });
  });
  await withRepository(async ({ options }) => {
    await rm(path.join(options.root, "cli/capabilities/gadgets.list.json"));
    expect(capabilityCatalogFreshness(options)).toEqual({ status: "stale" });
  });
});

test("a stamp restored without its shards is stale", async () => {
  await withRepository(async ({ options }) => {
    await rm(path.join(options.root, "cli/capabilities"), {
      recursive: true,
    });
    expect(capabilityCatalogFreshness(options)).toEqual({ status: "stale" });
  });
});

test("a tree without a Git index records no stamp and reports that it cannot compare", async () => {
  await withRepository(async ({ options }) => {
    await rm(path.join(options.root, STAMP));
    await rm(path.join(options.root, ".git"), { recursive: true });
    let exported = false;
    expect(
      exportCatalogAndStamp(options, () => {
        exported = true;
        return 0;
      }),
    ).toEqual({ status: "unversioned" });
    expect(exported).toBe(true);
    expect(existsSync(path.join(options.root, STAMP))).toBe(false);
    expect(capabilityCatalogFreshness(options)).toEqual({
      status: "unversioned",
    });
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

// One export command runs from the script path to the end of its argument
// list (TypeScript) or shell command (a line, joining `\` continuations);
// `--out` sends its shards elsewhere.
const COMMAND_END = {
  typescript: /\]|&&|;|\n\s*\n/u,
  shell: /\]|&&|;|\n/u,
} as const;
const shardExports = (source: string, syntax: keyof typeof COMMAND_END) =>
  source
    .replaceAll(/\\\r?\n/gu, " ")
    .split("export-capability-catalog.ts")
    .slice(1)
    .map((rest) => rest.split(COMMAND_END[syntax]).at(0) ?? "")
    .some(
      (command) =>
        command.includes("--catalog-only") && !command.includes("--out"),
    );

test("an export command is told apart from one writing elsewhere", () => {
  expect(
    shardExports(
      "bun apps/api/scripts/export-capability-catalog.ts --catalog-only && bun x",
      "shell",
    ),
  ).toBe(true);
  expect(
    shardExports(
      '["bun", "apps/api/scripts/export-capability-catalog.ts", "--catalog-only"],',
      "typescript",
    ),
  ).toBe(true);
  expect(
    shardExports(
      '[\n "apps/api/scripts/export-capability-catalog.ts",\n "--catalog-only",\n "--out",\n output,\n],\n["bun", "apps/api/scripts/export-capability-catalog.ts", "--catalog-only"]',
      "typescript",
    ),
  ).toBe(true);
  expect(
    shardExports(
      '[\n "apps/api/scripts/export-capability-catalog.ts",\n "--catalog-only",\n "--out",\n output,\n]',
      "typescript",
    ),
  ).toBe(false);
  expect(
    shardExports(
      "bun apps/api/scripts/export-capability-catalog.ts --catalog-only\nbun x --out y",
      "shell",
    ),
  ).toBe(true);
  expect(
    shardExports(
      "bun apps/api/scripts/export-capability-catalog.ts --catalog-only \\\n  --out y",
      "shell",
    ),
  ).toBe(false);
});

// The stamp hashes the inputs before the export runs, so only the freshness
// script may export into the repository's shard directory (no `--out`);
// any other exporter leaves shards that registry codegen refuses or, worse,
// shards stamped by a later, unrelated run.
test("only the stamping export writes the repository's shard directory", () => {
  const repoRoot = path.resolve(import.meta.dir, "..");
  const listed = trackedPaths(repoRoot);
  expect(listed).toContain("apps/api/scripts/export-capability-catalog.ts");
  const exporters = listed
    .filter(
      (file) =>
        /\.(?:ts|json|ya?ml|sh)$/u.test(file) &&
        !file.includes(".test.") &&
        file !== "apps/api/scripts/export-capability-catalog.ts",
    )
    .filter((file) =>
      shardExports(
        readFileSync(path.join(repoRoot, file), "utf-8"),
        file.endsWith(".ts") ? "typescript" : "shell",
      ),
    );
  expect(exporters).toEqual(["scripts/capability-catalog-freshness.ts"]);
});

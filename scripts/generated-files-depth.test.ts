import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";

import {
  computeChangedFileScope,
  DEFAULT_DETECTORS,
  type ScopeOutput,
} from "./ci-plan-scope";
import { generationInputs } from "./generated-files.test-support";

// The generator manifest tests that run real subprocesses or scope detectors
// for every input. Every other manifest invariant lives in
// generated-files.test.ts, which runs on each pull request.

const scopedOutput = (file: string, output: ScopeOutput) =>
  computeChangedFileScope(
    {
      changedFiles: [file],
      comparisonBase: "base",
      scopeUnknown: false,
      eventName: "pull_request",
      suiteDepth: "fast",
      heavyOnly: false,
      prTitle: "",
    },
    {
      ...DEFAULT_DETECTORS,
      packageChecks: () => true,
      landingBuild: () => false,
      landingDeploy: () => false,
      desktopBrowser: () => false,
    },
  )[output];

// timeout: exercises real scope detectors and subprocesses for every input; measured 27.3 s.
test("CI determinism selectors cover the cached generators' input contracts", () => {
  for (const [name, output] of [
    ["generate:api-types", "web_api_types_required"],
    ["generate:route-tree", "route_tree_required"],
  ] as const) {
    // Turbo accepts brace sets; each alternative must be covered on its own.
    const expandBraces = (glob: string): string[] => {
      const match = /\{([^{}]+)\}/u.exec(glob);
      if (match === null) {
        return [glob];
      }
      const [set, alternatives = ""] = match;
      return alternatives
        .split(",")
        .flatMap((alternative) =>
          expandBraces(
            `${glob.slice(0, match.index)}${alternative}${glob.slice(match.index + set.length)}`,
          ),
        );
    };
    for (const glob of generationInputs(name).flatMap(expandBraces)) {
      const rooted = glob.startsWith("$TURBO_ROOT$/")
        ? glob.replace("$TURBO_ROOT$/", "")
        : `apps/web/${glob}`;
      // Shell case * crosses directory separators, unlike Bun.Glob's *.
      const sample = rooted
        .replace(/\*\*/gu, "nested")
        .replace(/\*/gu, "fixture")
        .replace(/\?/gu, "x");
      expect(
        scopedOutput(sample, output),
        `${name} CI selector covers ${rooted}`,
      ).toBe("true");
    }
  }
}, 60_000);

// Runs in a copy of the tracked files the checks read, never by deleting the
// checkout's declarations: other test files read them concurrently.
// timeout: measured p95 is 19.8 s; runs the real web catalog checker in that copy.
test("web catalog checks pass without the derived message declarations", async () => {
  const repo = fileURLToPath(new URL("..", import.meta.url));
  const tracked = Bun.spawnSync(
    [
      "git",
      "ls-files",
      "-z",
      "--",
      "apps/web/package.json",
      "apps/web/src",
      "apps/web/scripts",
      "apps/web/public/prepaint-init.js",
      "apps/api/src/lib/case-law/withdrawn-decision-labels.gen.json",
      "packages/ai-catalog/src",
      "packages/workspace-ui/src",
    ],
    { cwd: repo, stdout: "pipe", stderr: "pipe" },
  );
  expect(tracked.exitCode).toBe(0);
  const files = tracked.stdout.toString().split("\0").filter(Boolean);
  expect(files).not.toContain("apps/web/src/i18n/langs/messages.gen.ts");
  const copy = await mkdtemp(nodePath.join(tmpdir(), "web-catalog-check-"));
  try {
    for (const file of files) {
      await mkdir(nodePath.dirname(nodePath.join(copy, file)), {
        recursive: true,
      });
      await writeFile(
        nodePath.join(copy, file),
        await Bun.file(nodePath.join(repo, file)).bytes(),
      );
    }
    // Code and dependencies are shared read-only with the checkout.
    for (const link of [
      "node_modules",
      "apps/web/node_modules",
      "packages/scripts",
    ]) {
      if (existsSync(nodePath.join(repo, link))) {
        await symlink(nodePath.join(repo, link), nodePath.join(copy, link));
      }
    }
    const check = Bun.spawnSync(["bun", "run", "i18n:check"], {
      cwd: nodePath.join(copy, "apps/web"),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(new TextDecoder().decode(check.stderr)).not.toContain("error");
    expect(check.exitCode).toBe(0);
    expect(
      existsSync(
        nodePath.join(copy, "apps/web/src/i18n/langs/messages.gen.ts"),
      ),
    ).toBe(false);
  } finally {
    await rm(copy, { recursive: true, force: true });
  }
}, 40_000);

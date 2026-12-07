import { panic } from "better-result";
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import { parseChangesetEntry } from "./changeset-entry";
import {
  checkChangesetPackages,
  decideChangesetGate,
  loadChangesetPolicy,
} from "./changeset-guard";
import { GENERATORS, matchesGeneratedGlob } from "./generated-files";
import {
  generateApiReport,
  publishedPackageDirs,
  REPORT_FILE,
  ROOT,
} from "./package-api-report";
import { selectReportPackages } from "./package-api-report-write";
import { workflowJobSteps, workflowStepByName } from "./workflow-steps";

const workflowDocument = Bun.YAML.parse(
  await Bun.file(
    new URL("../.github/workflows/model-catalog-check.yml", import.meta.url),
  ).text(),
);

const workflow = v.parse(
  v.object({
    jobs: v.object({
      "model-catalog-check": v.object({
        steps: v.array(
          v.object({ id: v.optional(v.string()), run: v.optional(v.string()) }),
        ),
      }),
    }),
  }),
  workflowDocument,
);
const restore = workflow.jobs["model-catalog-check"].steps.find(
  ({ id }) => id === "benchmark-state",
)?.run;
if (!restore) {
  panic("Missing benchmark state restore step");
}

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

type RestoreFixture = {
  artifacts: unknown;
  listExit?: number;
  downloadExit?: number;
};
const restoreState = async ({
  artifacts,
  listExit = 0,
  downloadExit = 0,
}: RestoreFixture) => {
  const directory = await mkdtemp(path.join(tmpdir(), "benchmark-restore-"));
  directories.push(directory);
  const artifactFile = path.join(directory, "artifacts.json");
  const zipFile = path.join(directory, "state.zip");
  await Bun.write(artifactFile, JSON.stringify(artifacts));
  await Bun.write(
    path.join(directory, "state.json"),
    '{"consecutiveInconclusive":2}',
  );
  const zip = Bun.spawn(["zip", "-q", zipFile, "state.json"], {
    cwd: directory,
  });
  expect(await zip.exited).toBe(0);
  const ghFile = path.join(directory, "gh");
  await Bun.write(
    ghFile,
    `#!/bin/sh
case "$2" in
  */zip) [ "$DOWNLOAD_EXIT" = 0 ] || exit "$DOWNLOAD_EXIT"; cat "$FAKE_ZIP_FILE" ;;
  *) [ "$LIST_EXIT" = 0 ] || exit "$LIST_EXIT"; cat "$FAKE_ARTIFACT_FILE" ;;
esac
`,
  );
  await chmod(ghFile, 0o755);
  const child = Bun.spawn(["bash", "-e", "-o", "pipefail", "-c", restore], {
    cwd: directory,
    env: {
      ...process.env,
      PATH: [directory, process.env["PATH"]]
        .filter((entry) => entry !== undefined)
        .join(path.delimiter),
      GH_REPO: "fixture/repository",
      GH_RETRY_SCRIPT: path.resolve(import.meta.dir, "gh-retry.sh"),
      FAKE_ZIP_FILE: zipFile,
      FAKE_ARTIFACT_FILE: artifactFile,
      LIST_EXIT: String(listExit),
      DOWNLOAD_EXIT: String(downloadExit),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [output, error, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return {
    exitCode,
    output: output + error,
    stateFile: Bun.file(path.join(directory, ".benchmark-state/state.json")),
  };
};

describe("scheduled benchmark state restore", () => {
  test("starts a new streak only when no saved artifact exists", async () => {
    const result = await restoreState({ artifacts: { artifacts: [] } });
    expect(result.exitCode).toBe(0);
    expect(await result.stateFile.exists()).toBe(false);
  });

  test("restores the saved streak for the next scheduled check", async () => {
    const result = await restoreState({
      artifacts: { artifacts: [{ id: 42, expired: false }] },
    });
    expect(result.exitCode).toBe(0);
    expect(await result.stateFile.json()).toEqual({
      consecutiveInconclusive: 2,
    });
  });

  test.each([
    { artifacts: {}, listExit: 1 },
    { artifacts: {} },
    { artifacts: { artifacts: [{ expired: false }] } },
    { artifacts: { artifacts: [{ id: 42, expired: true }] } },
    { artifacts: { artifacts: [{ id: 42, expired: false }] }, downloadExit: 1 },
  ])(
    "alerts on unavailable, malformed, or expired state: %j",
    async (fixture) => {
      const result = await restoreState(fixture);
      expect(result.exitCode).not.toBe(0);
    },
  );
});

const catalogSteps = workflowJobSteps(workflowDocument, "model-catalog-check");
const refreshStep = workflowStepByName(
  catalogSteps,
  "Refresh upstream catalog snapshots",
);
const refreshCommand = v.parse(v.string(), refreshStep["run"]);

const exportTargetStrings = (value: unknown): string[] => {
  if (typeof value === "string") {
    return [value];
  }
  if (typeof value !== "object" || value === null) {
    return [];
  }
  return Object.values(value).flatMap(exportTargetStrings);
};

const derivedOutputs = GENERATORS.flatMap((generator) =>
  generator.outputKind === "derived" ? generator.outputs : [],
);

/** Export targets of a package that only a derived generator writes. */
const derivedExportTargets = (dir: string): string[] => {
  const manifest = v.parse(
    v.object({ exports: v.unknown() }),
    JSON.parse(readFileSync(path.join(ROOT, dir, "package.json"), "utf-8")),
  );
  return exportTargetStrings(manifest.exports)
    .map((target) => path.posix.join(dir, target))
    .filter((file) =>
      derivedOutputs.some((glob) => matchesGeneratedGlob(glob, file)),
    );
};

const runRefresh = async (
  mode:
    | "unchanged"
    | "changed"
    | "rates"
    | "capabilities"
    | "api"
    | "unexpected"
    | "failed",
  existingChangeset?: string,
) => {
  const directory = await mkdtemp(path.join(tmpdir(), "catalog-refresh-"));
  directories.push(directory);
  for (const child of [
    ".changeset",
    ".benchmark-state",
    "packages/ai-catalog/upstream",
    "packages/ai-catalog/src",
  ]) {
    await mkdir(path.join(directory, child), { recursive: true });
  }
  await Bun.write(
    path.join(directory, "packages/ai-catalog/upstream/models.dev.gen.json"),
    "{}\n",
  );
  await Bun.write(
    path.join(directory, "packages/ai-catalog/upstream/openrouter.gen.json"),
    "[]\n",
  );
  await Bun.write(
    path.join(directory, "packages/ai-catalog/src/model-rates.gen.ts"),
    "// rates\n",
  );
  await Bun.write(
    path.join(directory, "packages/ai-catalog/src/capabilities.gen.ts"),
    "// capabilities\n",
  );
  await Bun.write(
    path.join(directory, "packages/ai-catalog/api-report.json"),
    "{}\n",
  );
  if (existingChangeset !== undefined) {
    await Bun.write(
      path.join(directory, ".changeset/model-catalog-refresh.md"),
      existingChangeset,
    );
  }
  for (const command of [
    ["git", "init", "-q"],
    ["git", "add", "packages", ".changeset"],
    [
      "git",
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "fixture",
    ],
  ]) {
    const child = Bun.spawn(command, {
      cwd: directory,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await child.exited).toBe(0);
  }
  // Restored benchmark state must not enter the catalog proposal.
  await Bun.write(path.join(directory, ".benchmark-state/state.json"), "{}\n");
  // Tooling lives outside the checkout's write-confinement boundary.
  const tooling = await mkdtemp(path.join(tmpdir(), "catalog-refresh-tools-"));
  directories.push(tooling);
  const bunFile = path.join(tooling, "bun");
  await Bun.write(
    bunFile,
    `#!/bin/bash
printf '%s\\n' "$*" >> "$RUNNER_TEMP/calls"
if [[ "$*" == *gen:rates* ]]; then
  case "$FIXTURE_MODE" in
    failed) exit 1 ;;
    changed) echo '{"updated":true}' > packages/ai-catalog/upstream/models.dev.gen.json ;;
    rates | api) echo '// updated rates' > packages/ai-catalog/src/model-rates.gen.ts ;;
    unexpected) echo unexpected > packages/ai-catalog/src/unexpected.ts ;;
  esac
fi
if [[ "$*" == *package-api-report-write* && "$FIXTURE_MODE" == api ]]; then
  echo '{"updated":true}' > packages/ai-catalog/api-report.json
fi
if [[ "$*" == *gen:capabilities* && "$FIXTURE_MODE" == capabilities ]]; then
  echo '// updated capabilities' > packages/ai-catalog/src/capabilities.gen.ts
fi
if [[ "$1" == fmt ]]; then
  exec "$REAL_BUN" "$@"
fi
`,
  );
  await chmod(bunFile, 0o755);
  const outputFile = path.join(tooling, "output");
  const child = Bun.spawn(
    ["bash", "-e", "-o", "pipefail", "-c", refreshCommand],
    {
      cwd: directory,
      env: {
        ...process.env,
        PATH: [tooling, process.env["PATH"]]
          .filter((entry) => entry !== undefined)
          .join(path.delimiter),
        FIXTURE_MODE: mode,
        // The formatter itself runs, so the written changeset is the one CI
        // checks.
        REAL_BUN: process.execPath,
        RUNNER_TEMP: tooling,
        GITHUB_OUTPUT: outputFile,
        REFRESH_CHANGESET: ".changeset/model-catalog-refresh.md",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const changed = Bun.spawn(
    ["git", "ls-files", "--modified", "--others", "--exclude-standard"],
    { cwd: directory, stdout: "pipe", stderr: "pipe" },
  );
  const changedFiles = (await new Response(changed.stdout).text())
    .trim()
    .split("\n")
    .filter((file) => file !== "");
  expect(await changed.exited).toBe(0);
  return {
    changedFiles,
    exitCode,
    log: stdout + stderr,
    output: (await Bun.file(outputFile).exists())
      ? await Bun.file(outputFile).text()
      : "",
    calls: await Bun.file(path.join(tooling, "calls")).text(),
    changeset: Bun.file(
      path.join(directory, ".changeset/model-catalog-refresh.md"),
    ),
    changesetPath: path.join(directory, ".changeset/model-catalog-refresh.md"),
  };
};

describe("scheduled catalog refresh", () => {
  test.each([
    ["LF", '---\n"@stll/ai-catalog": patch\n---\n\nAdd a new model route.\n'],
    [
      "CRLF",
      '---\r\n"@stll/ai-catalog": patch\r\n---\r\n\r\nAdd a new model route.\r\n',
    ],
    ["no frontmatter", "Add a new model route.\n"],
    [
      "extra package",
      '---\n"@stll/ai-catalog": patch\n"@stll/web": patch\n---\n\nRefresh upstream model rates and request capabilities.\n',
    ],
    [
      "major bump",
      '---\n"@stll/ai-catalog": major\n---\n\nRefresh upstream model rates and request capabilities.\n',
    ],
  ])(
    "a hand-written changeset (%s) at the refresh path stops the refresh",
    async (_, note) => {
      const result = await runRefresh("rates", note);
      expect(result.exitCode).toBe(1);
      expect(result.log).toContain("move it to its own changeset file");
      expect(await result.changeset.text()).toBe(note);
    },
  );

  test("the refresh replaces its own earlier changesets", async () => {
    for (const earlier of [
      "---\n---\n",
      // The shape an earlier refresh wrote before it was formatted.
      "---\n\n---\n\n\n",
      '---\n"@stll/ai-catalog": patch\n---\n\nRefresh upstream model rates and request capabilities.\n',
      '---\n"@stll/ai-catalog": patch\n---\nRefresh upstream model rates and request capabilities.\n',
      '---\n"@stll/ai-catalog": minor\n---\n\nRefresh upstream model rates and request capabilities.\n',
    ]) {
      const result = await runRefresh("rates", earlier);
      expect(result.exitCode, result.log).toBe(0);
      expect(
        parseChangesetEntry(await result.changeset.text()).packages,
      ).toEqual(["@stll/ai-catalog"]);
    }
  });

  test.each(["changed", "rates"] as const)(
    "the %s refresh writes its changeset in the formatter's own shape",
    async (mode) => {
      const result = await runRefresh(mode);
      expect(result.exitCode, result.log).toBe(0);
      expect(result.calls).toContain("fmt .changeset/model-catalog-refresh.md");
      const written = await result.changeset.text();
      const check = Bun.spawnSync(
        [process.execPath, "fmt", "--check", result.changesetPath],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(check.exitCode, written + check.stderr.toString()).toBe(0);
    },
  );

  test("unchanged inputs produce no proposal", async () => {
    const result = await runRefresh("unchanged");
    expect(result.exitCode).toBe(0);
    expect(result.output).toBe("changed=false\n");
    expect(await result.changeset.exists()).toBe(false);
  });

  test("snapshot-only drift produces empty intent accepted by the release guard", async () => {
    const result = await runRefresh("changed");
    expect(result.exitCode).toBe(0);
    expect(result.output).toBe("changed=true\n");
    const contents = await result.changeset.text();
    expect(parseChangesetEntry(contents).packages).toEqual([]);
    const policy = loadChangesetPolicy();
    const file = ".changeset/model-catalog-refresh.md";
    expect(
      checkChangesetPackages({
        changedFiles: result.changedFiles,
        entries: [{ file, contents }],
        policy,
      }),
    ).toEqual([]);
    expect(
      decideChangesetGate({
        changedFiles: result.changedFiles,
        addedFiles: [file],
        releasePaths: policy.releasePaths,
      }).status,
    ).toBe("not-required");
    expect(() =>
      checkChangesetPackages({
        changedFiles: result.changedFiles,
        entries: [
          {
            file,
            contents: '---\n"@stll/ai-catalog": patch\n---\nRefresh models.\n',
          },
        ],
        policy,
      }),
    ).toThrow("Changeset packages have no changed release-gated files");
  });

  test.each(["rates", "capabilities"] as const)(
    "%s output drift produces a patch accepted and required by the release guard",
    async (mode) => {
      const result = await runRefresh(mode);
      expect(result.exitCode).toBe(0);
      expect(result.output).toBe("changed=true\n");
      const contents = await result.changeset.text();
      expect(parseChangesetEntry(contents).packages).toEqual([
        "@stll/ai-catalog",
      ]);
      const policy = loadChangesetPolicy();
      const file = ".changeset/model-catalog-refresh.md";
      expect(
        checkChangesetPackages({
          changedFiles: result.changedFiles,
          entries: [{ file, contents }],
          policy,
        }),
      ).toEqual([]);
      expect(
        decideChangesetGate({
          changedFiles: result.changedFiles,
          addedFiles: [file],
          releasePaths: policy.releasePaths,
        }).status,
      ).toBe("satisfied");
      expect(
        decideChangesetGate({
          changedFiles: result.changedFiles,
          addedFiles: [],
          releasePaths: policy.releasePaths,
        }).status,
      ).toBe("missing");
    },
  );

  test.each([
    ["rates", "patch", false],
    ["api", "minor", true],
  ] as const)(
    "%s drift releases a %s and carries the API report",
    async (mode, releaseType, reportChanged) => {
      const result = await runRefresh(mode);
      expect(result.exitCode, result.log).toBe(0);
      expect(result.calls).toContain("scripts/package-api-report-write.ts");
      expect(
        result.changedFiles.includes("packages/ai-catalog/api-report.json"),
      ).toBe(reportChanged);
      const contents = await result.changeset.text();
      expect(contents).toContain(`"@stll/ai-catalog": ${releaseType}`);
      expect(
        checkChangesetPackages({
          changedFiles: result.changedFiles,
          entries: [{ file: ".changeset/model-catalog-refresh.md", contents }],
          policy: loadChangesetPolicy(),
        }),
      ).toEqual([]);
    },
  );

  // timeout: the report type-checks the catalog's sources, about 2 seconds
  // locally and several times that on a loaded CI runner.
  test("the refresh writes only the API reports its proposal carries, from committed files", () => {
    const proposal = workflowStepByName(
      catalogSteps,
      "Open or update the refresh PR",
    );
    const proposedReports = (
      v.parse(v.record(v.string(), v.string()), proposal["with"])["paths"] ?? ""
    )
      .trim()
      .split("\n")
      .filter((file) => file.endsWith(`/${REPORT_FILE}`))
      .map((file) => path.posix.dirname(file));
    const writes = [
      ...refreshCommand.matchAll(
        /^\s*bun scripts\/package-api-report-write\.ts(?<packages>.*)$/gmu,
      ),
    ];
    expect(writes).toHaveLength(1);
    const requested = (writes[0]?.groups?.["packages"] ?? "")
      .trim()
      .split(/\s+/u)
      .filter((dir) => dir !== "");
    // With no packages named the writer regenerates every report, and
    // reports outside the proposal would fail the unexpected-change guard.
    expect(requested).not.toEqual([]);
    expect(selectReportPackages(requested, publishedPackageDirs())).toEqual(
      proposedReports,
    );
    // The job installs without scripts and runs no other generator, so a
    // report it writes cannot read derived (uncommitted) export targets.
    for (const dir of requested) {
      expect(derivedExportTargets(dir)).toEqual([]);
      // The real report generator reproduces the committed report.
      expect(generateApiReport(path.join(ROOT, dir))).toEqual(
        JSON.parse(readFileSync(path.join(ROOT, dir, REPORT_FILE), "utf-8")),
      );
    }
    // Sampled hit: the CLI's capability shards are such targets.
    expect(derivedExportTargets("packages/cli")).toContain(
      "packages/cli/capabilities/*.json",
    );
  }, 30_000);

  test("unrelated generator writes cannot enter a proposal", async () => {
    const result = await runRefresh("unexpected");
    expect(result.exitCode).not.toBe(0);
    expect(result.log).toContain(
      "The refresh changed files outside the catalog snapshots.",
    );
    expect(result.output).not.toContain("changed=true");
  });

  test("upstream refresh failures alert without proposing partial output", async () => {
    const result = await runRefresh("failed");
    expect(result.exitCode).not.toBe(0);
    expect(result.output).not.toContain("changed=true");
    expect(await result.changeset.exists()).toBe(false);
  });

  test("one app-authenticated signed branch is maintained even when discovery alerts", () => {
    const token = workflowStepByName(catalogSteps, "Mint app token");
    const proposal = workflowStepByName(
      catalogSteps,
      "Open or update the refresh PR",
    );
    const discovery = workflowStepByName(
      catalogSteps,
      "Discover models and validate IDs, rates, and capabilities",
    );
    expect(token["uses"]).toMatch(
      /^actions\/create-github-app-token@[a-f0-9]{40}$/u,
    );
    expect(token["if"]).toContain("!cancelled()");
    expect(token["if"]).toContain("github.repository == 'stella/stella'");
    expect(token["if"]).toContain("github.ref == 'refs/heads/main'");
    expect(token["if"]).toContain("steps.refresh.outcome == 'success'");
    expect(proposal["if"]).toContain("!cancelled()");
    expect(proposal["if"]).toContain("steps.app-token.outcome == 'success'");
    expect(proposal["uses"]).toMatch(
      /^stella\/\.github\/\.github\/actions\/signed-commit@[a-f0-9]{40}$/u,
    );
    const inputs = v.parse(v.record(v.string(), v.string()), proposal["with"]);
    expect(inputs["token"]).toBe(`\${{ steps.app-token.outputs.token }}`);
    expect(inputs["mode"]).toBe("refresh-pr");
    expect(inputs["branch"]).toBe(`\${{ env.REFRESH_BRANCH }}`);
    expect(inputs["paths"]?.trim().split("\n")).toEqual([
      "packages/ai-catalog/upstream/models.dev.gen.json",
      "packages/ai-catalog/upstream/openrouter.gen.json",
      "packages/ai-catalog/src/model-rates.gen.ts",
      "packages/ai-catalog/src/capabilities.gen.ts",
      "packages/ai-catalog/api-report.json",
      ".changeset/model-catalog-refresh.md",
    ]);
    expect(discovery["continue-on-error"]).toBeUndefined();
    expect(discovery["run"]).toContain(
      "bun packages/scripts/src/model-catalog-upstream.ts",
    );
    expect(catalogSteps.indexOf(refreshStep)).toBeLessThan(
      catalogSteps.indexOf(discovery),
    );
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import { strictEqual } from "node:assert";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  decideDependabotChangeset,
  renderChangeset,
  runDependabotChangeset,
} from "./dependabot-changeset";

// Dynamic reads consume temporary Git fixtures, never repository Markdown.
export const CI_MARKDOWN_READER_INPUTS = [] as const;

const policy = {
  releasePaths: [
    "packages/workspace-ui/package.json",
    "packages/workspace-ui/README.md",
    "packages/workspace-ui/src/**",
    "packages/ui/package.json",
    "packages/ui/README.md",
    "packages/ui/src/**",
  ],
  generatedPaths: [],
  packageFiles: [
    "packages/workspace-ui/package.json",
    "packages/ui/package.json",
  ],
} as const;

const workspaceUiManifest = "packages/workspace-ui/package.json";
const uiManifest = "packages/ui/package.json";

type ManifestFixture = {
  readonly packagePath: string;
  readonly base: string;
  readonly head: string;
};

const manifest = ({ packagePath, base, head }: ManifestFixture) => ({
  packagePath,
  base,
  head,
});

const json = (value: unknown): string => JSON.stringify(value);

const basePackage = {
  name: "@stll/workspace-ui",
  version: "0.6.2",
  dependencies: { "@stll/ui": "workspace:^", "tailwind-merge": "^3.6.0" },
  peerDependencies: { react: ">=19" },
  devDependencies: { "@tanstack/react-table": "9.2.2" },
};

const devBump = {
  ...basePackage,
  devDependencies: { "@tanstack/react-table": "9.2.3" },
};

const runtimeBump = {
  ...basePackage,
  dependencies: { ...basePackage.dependencies, "tailwind-merge": "^3.7.0" },
};

const decide = (
  input: Partial<Parameters<typeof decideDependabotChangeset>[0]> = {},
) =>
  decideDependabotChangeset({
    policy,
    changedFiles: [],
    addedChangesetFiles: [],
    manifests: [],
    ...input,
  });

const decideSingle = (head: unknown) =>
  decide({
    changedFiles: [workspaceUiManifest],
    manifests: [
      manifest({
        packagePath: workspaceUiManifest,
        base: json(basePackage),
        head: json(head),
      }),
    ],
  });

const testRoots: string[] = [];

afterEach(() => {
  for (const root of testRoots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

const runGit = (root: string, args: readonly string[]): string => {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: root,
    stderr: "pipe",
    stdout: "pipe",
  });
  strictEqual(
    result.exitCode,
    0,
    `git ${args.join(" ")} failed: ${result.stderr.toString()}`,
  );
  return result.stdout.toString().trim();
};

type GitFixtureChange =
  "bump" | "runtime-bump" | "added" | "deleted" | "executable";

type GitFixture = {
  readonly root: string;
  readonly base: string;
  readonly head: string;
  readonly output: string;
};

const makeGitFixture = (change: GitFixtureChange): GitFixture => {
  const root = mkdtempSync(path.join(tmpdir(), "stella-dependabot-changeset-"));
  testRoots.push(root);

  const packagePath = "packages/sample/package.json";
  mkdirSync(path.join(root, ".changeset"), { recursive: true });
  mkdirSync(path.join(root, "scripts"), { recursive: true });
  mkdirSync(path.join(root, "packages/sample"), { recursive: true });
  writeFileSync(
    path.join(root, "scripts/changeset-policy.json"),
    JSON.stringify({
      releasePaths: [packagePath, "packages/sample/src/**"],
      generatedPaths: [],
      packageFiles: [packagePath],
    }),
  );

  const baseManifest = {
    name: "@stll/sample",
    version: "0.1.0",
    dependencies: { zod: "^4.0.0" },
    devDependencies: { vitest: "^3.0.0" },
  };
  const headManifest =
    change === "runtime-bump"
      ? { ...baseManifest, dependencies: { zod: "^4.1.0" } }
      : { ...baseManifest, devDependencies: { vitest: "^3.1.0" } };
  const manifestPath = path.join(root, packagePath);

  runGit(root, ["init", "--quiet"]);
  runGit(root, ["config", "user.email", "test@example.com"]);
  runGit(root, ["config", "user.name", "Test"]);

  if (change !== "added") {
    writeFileSync(manifestPath, `${JSON.stringify(baseManifest)}\n`);
  }
  runGit(root, ["add", "."]);
  runGit(root, ["commit", "--quiet", "-m", "base"]);
  const base = runGit(root, ["rev-parse", "HEAD"]);

  if (change === "deleted") {
    rmSync(manifestPath);
    runGit(root, ["add", "-u", "."]);
  } else {
    writeFileSync(manifestPath, `${JSON.stringify(headManifest)}\n`);
    if (change === "executable") {
      chmodSync(manifestPath, 0o755);
    }
    runGit(root, ["add", "."]);
    if (change === "executable") {
      runGit(root, ["update-index", "--chmod=+x", packagePath]);
    }
  }
  runGit(root, ["commit", "--quiet", "-m", "head"]);
  const head = runGit(root, ["rev-parse", "HEAD"]);

  return {
    root,
    base,
    head,
    output: ".changeset/dependabot-dependencies-123.md",
  };
};

/** A published package shipping `jszip` from the root catalog, then a bump. */
const makeCatalogFixture = (): GitFixture => {
  const root = mkdtempSync(path.join(tmpdir(), "stella-dependabot-catalog-"));
  testRoots.push(root);

  const packagePath = "packages/sample/package.json";
  mkdirSync(path.join(root, "scripts"), { recursive: true });
  mkdirSync(path.join(root, ".changeset"), { recursive: true });
  mkdirSync(path.join(root, "packages/sample"), { recursive: true });
  writeFileSync(
    path.join(root, "scripts/changeset-policy.json"),
    JSON.stringify({
      releasePaths: [packagePath, "packages/sample/src/**"],
      generatedPaths: [],
      packageFiles: [packagePath],
    }),
  );
  writeFileSync(
    path.join(root, packagePath),
    `${JSON.stringify({
      name: "@stll/sample",
      version: "0.1.0",
      dependencies: { jszip: "catalog:" },
    })}\n`,
  );
  const writeRoot = (jszip: string) =>
    writeFileSync(
      path.join(root, "package.json"),
      `${JSON.stringify({ name: "root", private: true, catalog: { jszip } })}\n`,
    );

  runGit(root, ["init", "--quiet"]);
  runGit(root, ["config", "user.email", "test@example.com"]);
  runGit(root, ["config", "user.name", "Test"]);
  writeRoot("3.10.1");
  runGit(root, ["add", "."]);
  runGit(root, ["commit", "--quiet", "-m", "base"]);
  const base = runGit(root, ["rev-parse", "HEAD"]);
  writeRoot("3.10.2");
  runGit(root, ["commit", "--quiet", "-am", "head"]);
  const head = runGit(root, ["rev-parse", "HEAD"]);

  return {
    root,
    base,
    head,
    output: ".changeset/dependabot-dependencies-124.md",
  };
};

const runFixture = (fixture: GitFixture, ...extra: readonly string[]) =>
  runDependabotChangeset(
    [
      "--base",
      fixture.base,
      "--head",
      fixture.head,
      "--output",
      fixture.output,
      ...extra,
    ],
    fixture.root,
  );

describe("Dependabot changeset decision", () => {
  test("does nothing when no release-gated path changed", () => {
    expect(
      decide({ changedFiles: ["bun.lock", "apps/web/src/routes.tsx"] }),
    ).toEqual({ status: "noop", reason: "no-release-paths" });
  });

  test("does nothing when a changeset already exists", () => {
    expect(
      decide({
        changedFiles: [workspaceUiManifest],
        addedChangesetFiles: [".changeset/quiet-bears-wave.md"],
      }),
    ).toEqual({ status: "noop", reason: "existing-changeset" });
  });

  test("records no bump for a devDependency-only manifest change", () => {
    expect(decideSingle(devBump)).toEqual({
      status: "create",
      entries: [{ packageName: "@stll/workspace-ui", updates: [] }],
    });
  });

  test("records the moved floor for a same-major runtime dependency bump", () => {
    expect(decideSingle(runtimeBump)).toEqual({
      status: "create",
      entries: [
        {
          packageName: "@stll/workspace-ui",
          updates: [{ name: "tailwind-merge", range: "^3.7.0" }],
        },
      ],
    });
  });

  test("accepts a runtime bump alongside a devDependency bump in one manifest", () => {
    expect(
      decideSingle({
        ...runtimeBump,
        devDependencies: devBump.devDependencies,
      }),
    ).toEqual({
      status: "create",
      entries: [
        {
          packageName: "@stll/workspace-ui",
          updates: [{ name: "tailwind-merge", range: "^3.7.0" }],
        },
      ],
    });
  });

  test("accepts an optionalDependencies bump as a runtime floor move", () => {
    const base = {
      ...basePackage,
      optionalDependencies: { fsevents: "~2.3.2" },
    };
    expect(
      decide({
        changedFiles: [workspaceUiManifest],
        manifests: [
          manifest({
            packagePath: workspaceUiManifest,
            base: json(base),
            head: json({
              ...base,
              optionalDependencies: { fsevents: "~2.3.3" },
            }),
          }),
        ],
      }),
    ).toEqual({
      status: "create",
      entries: [
        {
          packageName: "@stll/workspace-ui",
          updates: [{ name: "fsevents", range: "~2.3.3" }],
        },
      ],
    });
  });

  test("derives every eligible published package from the policy manifests", () => {
    const uiBase = { ...basePackage, name: "@stll/ui" };

    expect(
      decide({
        changedFiles: [workspaceUiManifest, uiManifest],
        manifests: [
          manifest({
            packagePath: workspaceUiManifest,
            base: json(basePackage),
            head: json(devBump),
          }),
          manifest({
            packagePath: uiManifest,
            base: json(uiBase),
            head: json({ ...runtimeBump, name: "@stll/ui" }),
          }),
        ],
      }),
    ).toEqual({
      status: "create",
      entries: [
        { packageName: "@stll/workspace-ui", updates: [] },
        {
          packageName: "@stll/ui",
          updates: [{ name: "tailwind-merge", range: "^3.7.0" }],
        },
      ],
    });
  });

  test.each([
    [
      "a runtime major bump",
      {
        ...basePackage,
        dependencies: {
          ...basePackage.dependencies,
          "tailwind-merge": "^4.0.0",
        },
      },
      "major-change",
    ],
    [
      "a runtime range the fixer cannot compare",
      {
        ...basePackage,
        dependencies: {
          ...basePackage.dependencies,
          "tailwind-merge": "catalog:",
        },
      },
      "unsupported-range",
    ],
    [
      "an added runtime dependency",
      {
        ...basePackage,
        dependencies: { ...basePackage.dependencies, zod: "^4.0.0" },
      },
      "dependency-set-change",
    ],
    [
      "a removed runtime dependency",
      { ...basePackage, dependencies: { "@stll/ui": "workspace:^" } },
      "dependency-set-change",
    ],
    [
      "peer dependency changes",
      { ...basePackage, peerDependencies: { react: ">=20" } },
      "peer-change",
    ],
    [
      "a manifest field outside the dependency maps",
      { ...basePackage, version: "0.6.3" },
      "manifest-change",
    ],
  ] as const)("refuses %s", (_label, head, reason) => {
    expect(decideSingle(head)).toEqual({ status: "refuse", reason });
  });

  describe("a runtime bump below 1.0.0", () => {
    const base = {
      ...basePackage,
      dependencies: { "@stll/ui": "workspace:^", lib: "^0.6.0" },
    };
    const decideBump = (range: string) =>
      decide({
        changedFiles: [workspaceUiManifest],
        manifests: [
          manifest({
            packagePath: workspaceUiManifest,
            base: json(base),
            head: json({
              ...base,
              dependencies: { ...base.dependencies, lib: range },
            }),
          }),
        ],
      });

    test("is a patch changeset when only the patch moves", () => {
      expect(decideBump("^0.6.4")).toEqual({
        status: "create",
        entries: [
          {
            packageName: "@stll/workspace-ui",
            updates: [{ name: "lib", range: "^0.6.4" }],
          },
        ],
      });
    });

    test("is refused when the minor moves", () => {
      expect(decideBump("^0.7.0")).toEqual({
        status: "refuse",
        reason: "major-change",
      });
    });
  });

  test("refuses source changes next to a manifest bump", () => {
    expect(
      decide({
        changedFiles: [
          workspaceUiManifest,
          "packages/workspace-ui/src/table.tsx",
        ],
        manifests: [
          manifest({
            packagePath: workspaceUiManifest,
            base: json(basePackage),
            head: json(devBump),
          }),
        ],
      }),
    ).toEqual({ status: "refuse", reason: "source-change" });
  });

  test("refuses a group mixing an eligible bump with a refused one", () => {
    const uiBase = { ...basePackage, name: "@stll/ui" };

    expect(
      decide({
        changedFiles: [workspaceUiManifest, uiManifest],
        manifests: [
          manifest({
            packagePath: workspaceUiManifest,
            base: json(basePackage),
            head: json(devBump),
          }),
          manifest({
            packagePath: uiManifest,
            base: json(uiBase),
            head: json({ ...uiBase, peerDependencies: { react: ">=20" } }),
          }),
        ],
      }),
    ).toEqual({ status: "refuse", reason: "mixed-change" });
  });

  test("refuses formatting-only manifest changes", () => {
    expect(
      decide({
        changedFiles: [workspaceUiManifest],
        manifests: [
          manifest({
            packagePath: workspaceUiManifest,
            base: json(basePackage),
            head: JSON.stringify(basePackage, null, 2),
          }),
        ],
      }),
    ).toEqual({ status: "refuse", reason: "format-only" });
  });

  test.each([
    [
      "invalid JSON",
      manifest({
        packagePath: workspaceUiManifest,
        base: json(basePackage),
        head: "{",
      }),
    ],
    ["missing manifest pair", undefined],
    [
      "non-string devDependency",
      manifest({
        packagePath: workspaceUiManifest,
        base: json(basePackage),
        head: json({ ...basePackage, devDependencies: { react: 19 } }),
      }),
    ],
    [
      "non-string runtime dependency",
      manifest({
        packagePath: workspaceUiManifest,
        base: json(basePackage),
        head: json({ ...basePackage, dependencies: { "tailwind-merge": 3 } }),
      }),
    ],
  ] as const)("refuses a malformed manifest pair: %s", (_label, pair) => {
    expect(
      decide({
        changedFiles: [workspaceUiManifest],
        manifests: pair === undefined ? [] : [pair],
      }),
    ).toEqual({ status: "refuse", reason: "malformed-manifest" });
  });

  test("refuses non-manifest files even when they are outside release paths", () => {
    expect(
      decide({
        changedFiles: [workspaceUiManifest, "apps/web/src/routes.tsx"],
        manifests: [
          manifest({
            packagePath: workspaceUiManifest,
            base: json(basePackage),
            head: json(devBump),
          }),
        ],
      }),
    ).toEqual({ status: "refuse", reason: "source-change" });
  });
});

describe("a root catalog bump", () => {
  const rootManifest = (jszip: string) =>
    json({
      name: "stella",
      private: true,
      workspaces: ["packages/*"],
      catalog: { jszip, react: "19.2.8" },
    });
  const catalogConsumer = {
    ...basePackage,
    dependencies: { ...basePackage.dependencies, jszip: "catalog:" },
  };
  const decideCatalog = (
    consumers: ReadonlyMap<string, unknown>,
    head = "3.10.2",
  ) =>
    decide({
      changedFiles: ["package.json", "bun.lock"],
      catalog: {
        base: rootManifest("3.10.1"),
        head: rootManifest(head),
        manifests: new Map(
          [...consumers].map(([packagePath, value]): [string, string] => [
            packagePath,
            json(value),
          ]),
        ),
      },
    });

  test("records the moved floor for each published package that ships the entry", () => {
    expect(
      decideCatalog(
        new Map([
          [workspaceUiManifest, catalogConsumer],
          [uiManifest, { ...catalogConsumer, name: "@stll/ui" }],
        ]),
      ),
    ).toEqual({
      status: "create",
      entries: [
        {
          packageName: "@stll/workspace-ui",
          updates: [{ name: "jszip", range: "3.10.2" }],
        },
        {
          packageName: "@stll/ui",
          updates: [{ name: "jszip", range: "3.10.2" }],
        },
      ],
    });
  });

  test("merges with a manifest bump of the same package", () => {
    expect(
      decide({
        changedFiles: ["package.json", "bun.lock", workspaceUiManifest],
        manifests: [
          manifest({
            packagePath: workspaceUiManifest,
            base: json(catalogConsumer),
            head: json({
              ...catalogConsumer,
              dependencies: {
                ...catalogConsumer.dependencies,
                "tailwind-merge": "^3.7.0",
              },
            }),
          }),
        ],
        catalog: {
          base: rootManifest("3.10.1"),
          head: rootManifest("3.10.2"),
          manifests: new Map([[workspaceUiManifest, json(catalogConsumer)]]),
        },
      }),
    ).toEqual({
      status: "create",
      entries: [
        {
          packageName: "@stll/workspace-ui",
          updates: [
            { name: "tailwind-merge", range: "^3.7.0" },
            { name: "jszip", range: "3.10.2" },
          ],
        },
      ],
    });
  });

  test("changes nothing for an entry shipped only as a devDependency or by a private package", () => {
    expect(
      decideCatalog(
        new Map<string, unknown>([
          [
            workspaceUiManifest,
            { ...basePackage, devDependencies: { jszip: "catalog:" } },
          ],
          [uiManifest, { ...catalogConsumer, name: "@stll/ui", private: true }],
        ]),
      ),
    ).toEqual({ status: "noop", reason: "no-release-paths" });
  });

  test.each([
    ["a major move", catalogConsumer, "4.0.0", "major-change"],
    [
      "a peer range",
      { ...basePackage, peerDependencies: { jszip: "catalog:" } },
      "3.10.2",
      "peer-change",
    ],
  ] as const)("refuses %s", (_label, consumer, head, reason) => {
    expect(
      decideCatalog(new Map([[workspaceUiManifest, consumer]]), head),
    ).toEqual({ status: "refuse", reason });
  });
});

describe("Dependabot changeset rendering", () => {
  test("renders an empty changeset when no package needs a bump", () => {
    expect(
      renderChangeset([
        { packageName: "@stll/ui", updates: [] },
        { packageName: "@stll/workspace-ui", updates: [] },
      ]),
    ).toBe("---\n---\n");
  });

  test("lists only bumped packages and each moved floor once", () => {
    expect(
      renderChangeset([
        { packageName: "@stll/workspace-ui", updates: [] },
        {
          packageName: "@stll/ui",
          updates: [
            { name: "tailwind-merge", range: "^3.7.0" },
            { name: "clsx", range: "^2.1.2" },
          ],
        },
        {
          packageName: "@stll/chat",
          updates: [{ name: "tailwind-merge", range: "^3.7.0" }],
        },
      ]),
    ).toBe(
      [
        "---",
        '"@stll/ui": patch',
        '"@stll/chat": patch',
        "---",
        "",
        "Update `tailwind-merge` to `^3.7.0`.",
        "Update `clsx` to `^2.1.2`.",
        "",
      ].join("\n"),
    );
  });
});

describe("Dependabot changeset CLI boundary", () => {
  test.each([
    ".changeset/../outside.md",
    ".changeset/dependabot-dev-dependencies-123.md",
    ".changeset/dependabot-dependencies-0.md",
    ".changeset/dependabot-dependencies-not-a-number.md",
  ])("rejects an invalid output path: %s", (output) => {
    expect(() =>
      runDependabotChangeset([
        "--base",
        "0".repeat(40),
        "--head",
        "1".repeat(40),
        "--output",
        output,
      ]),
    ).toThrow(/invalid dependabot changeset output path/iu);
  });

  test("writes exactly an empty changeset for an eligible devDependency bump", () => {
    const fixture = makeGitFixture("bump");

    expect(runFixture(fixture)).toBe(0);
    expect(readFileSync(path.join(fixture.root, fixture.output), "utf-8")).toBe(
      "---\n---\n",
    );
  });

  test("writes a patch changeset for an eligible runtime bump", () => {
    const fixture = makeGitFixture("runtime-bump");

    expect(runFixture(fixture)).toBe(0);
    expect(readFileSync(path.join(fixture.root, fixture.output), "utf-8")).toBe(
      '---\n"@stll/sample": patch\n---\n\nUpdate `zod` to `^4.1.0`.\n',
    );
  });

  test("verifies the written changeset against the recomputed decision", () => {
    const fixture = makeGitFixture("runtime-bump");
    const outputPath = path.join(fixture.root, fixture.output);

    expect(runFixture(fixture)).toBe(0);
    expect(runFixture(fixture, "--check")).toBe(0);

    writeFileSync(outputPath, '---\n"@stll/sample": minor\n---\n');
    expect(() => runFixture(fixture, "--check")).toThrow(/does not match/u);
  });

  test("writes and verifies a patch changeset for a root catalog bump", () => {
    const fixture = makeCatalogFixture();
    const outputPath = path.join(fixture.root, fixture.output);

    expect(runFixture(fixture)).toBe(0);
    expect(readFileSync(outputPath, "utf-8")).toBe(
      '---\n"@stll/sample": patch\n---\n\nUpdate `jszip` to `3.10.2`.\n',
    );
    expect(runFixture(fixture, "--check")).toBe(0);

    writeFileSync(outputPath, "---\n---\n");
    expect(() => runFixture(fixture, "--check")).toThrow(/does not match/u);
  });

  test("check mode rejects a changeset that is not due", () => {
    const fixture = makeGitFixture("added");
    const outputPath = path.join(fixture.root, fixture.output);

    expect(runFixture(fixture, "--check")).toBe(0);

    writeFileSync(outputPath, "---\n---\n");
    expect(() => runFixture(fixture, "--check")).toThrow(/no .* is due/u);
  });

  test("check mode rejects a symlink at the output path", () => {
    const fixture = makeGitFixture("bump");
    const outputPath = path.join(fixture.root, fixture.output);
    const targetPath = path.join(fixture.root, "target.md");
    writeFileSync(targetPath, "---\n---\n");
    symlinkSync(targetPath, outputPath);

    expect(() => runFixture(fixture, "--check")).toThrow(/regular file/u);
  });

  test("rejects a checked-out repository whose HEAD differs from --head", () => {
    const fixture = makeGitFixture("bump");

    expect(() =>
      runDependabotChangeset(
        [
          "--base",
          fixture.base,
          "--head",
          fixture.base,
          "--output",
          fixture.output,
        ],
        fixture.root,
      ),
    ).toThrow(/Checked-out HEAD .* does not match/u);
  });

  test("refuses to overwrite an existing output file", () => {
    const fixture = makeGitFixture("bump");
    const outputPath = path.join(fixture.root, fixture.output);
    writeFileSync(outputPath, "keep this file\n");

    expect(() => runFixture(fixture)).toThrow(/overwrite/u);
    expect(readFileSync(outputPath, "utf-8")).toBe("keep this file\n");
  });

  test("refuses to follow a symlink at the output path", () => {
    const fixture = makeGitFixture("bump");
    const outputPath = path.join(fixture.root, fixture.output);
    const targetPath = path.join(fixture.root, "target.md");
    writeFileSync(targetPath, "keep the target\n");
    symlinkSync(targetPath, outputPath);

    expect(() => runFixture(fixture)).toThrow(/overwrite/u);
    expect(lstatSync(outputPath).isSymbolicLink()).toBe(true);
    expect(readFileSync(targetPath, "utf-8")).toBe("keep the target\n");
  });

  test.each([
    ["added", "added"],
    ["deleted", "deleted"],
    ["executable", "executable mode"],
  ] as const)("refuses a %s manifest without creating output", (change) => {
    const fixture = makeGitFixture(change);

    expect(runFixture(fixture)).toBe(0);
    expect(existsSync(path.join(fixture.root, fixture.output))).toBe(false);
  });
});

const ZOD_CHANGESET =
  '---\n"@stll/sample": patch\n---\n\nUpdate `zod` to `^4.1.0`.\n';

/**
 * Commits the written output as the autofix push does, runs `beforeMerge` on
 * the branch, then merges a later base commit into it the way a maintainer's
 * update does. The merged base becomes the fixture's base, as in CI.
 */
const landOutputThenMergeBase = (
  fixture: GitFixture,
  beforeMerge: (root: string) => void = () => {},
): GitFixture => {
  const { root } = fixture;
  runGit(root, ["add", fixture.output]);
  runGit(root, ["commit", "--quiet", "-m", "autofix"]);
  beforeMerge(root);
  const branch = runGit(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
  runGit(root, ["checkout", "--quiet", "-b", "later-base", fixture.base]);
  writeFileSync(path.join(root, "unrelated.txt"), "later base\n");
  runGit(root, ["add", "unrelated.txt"]);
  runGit(root, ["commit", "--quiet", "-m", "later base"]);
  const base = runGit(root, ["rev-parse", "HEAD"]);
  runGit(root, ["checkout", "--quiet", branch]);
  runGit(root, ["merge", "--quiet", "--no-ff", "--no-edit", "later-base"]);
  return { ...fixture, base, head: runGit(root, ["rev-parse", "HEAD"]) };
};

describe("a branch that already carries its Dependabot changeset", () => {
  test("re-derives the changeset after a merge and verifies the committed bytes", () => {
    const written = makeGitFixture("runtime-bump");
    expect(runFixture(written)).toBe(0);
    const fixture = landOutputThenMergeBase(written);
    const outputPath = path.join(fixture.root, fixture.output);

    expect(runFixture(fixture)).toBe(0);
    expect(readFileSync(outputPath, "utf-8")).toBe(ZOD_CHANGESET);
    expect(runGit(fixture.root, ["status", "--porcelain"])).toBe("");
    expect(runFixture(fixture, "--check")).toBe(0);
  });

  test("keeps a committed changeset that differs from the decision and fails the check", () => {
    const written = makeGitFixture("runtime-bump");
    expect(runFixture(written)).toBe(0);
    const outputPath = path.join(written.root, written.output);
    const edited = '---\n"@stll/sample": minor\n---\n\nA maintainer edit.\n';
    writeFileSync(outputPath, edited);
    const fixture = landOutputThenMergeBase(written);

    expect(() => runFixture(fixture)).toThrow(/overwrite/u);
    expect(readFileSync(outputPath, "utf-8")).toBe(edited);
    expect(() => runFixture(fixture, "--check")).toThrow(/does not match/u);
  });

  test("keeps both changesets once a hand-written one covers the branch and names the file to remove", () => {
    const written = makeGitFixture("runtime-bump");
    expect(runFixture(written)).toBe(0);
    const handWritten = ".changeset/hand-written-note.md";
    const handWrittenText = '---\n"@stll/sample": minor\n---\n\nA note.\n';
    const fixture = landOutputThenMergeBase(written, (root) => {
      writeFileSync(path.join(root, handWritten), handWrittenText);
      runGit(root, ["add", handWritten]);
      runGit(root, ["commit", "--quiet", "-m", "hand-written changeset"]);
    });
    const outputPath = path.join(fixture.root, fixture.output);

    expect(runFixture(fixture)).toBe(0);
    expect(readFileSync(outputPath, "utf-8")).toBe(ZOD_CHANGESET);
    expect(readFileSync(path.join(fixture.root, handWritten), "utf-8")).toBe(
      handWrittenText,
    );
    expect(() => runFixture(fixture, "--check")).toThrow(
      /no Dependabot changeset is due \(existing-changeset\); remove it/u,
    );

    runGit(fixture.root, ["rm", "--quiet", fixture.output]);
    runGit(fixture.root, ["commit", "--quiet", "-m", "drop generated"]);
    const cleaned = {
      ...fixture,
      head: runGit(fixture.root, ["rev-parse", "HEAD"]),
    };
    expect(runFixture(cleaned, "--check")).toBe(0);
  });
});

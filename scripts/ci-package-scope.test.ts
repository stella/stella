import { expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";

import { trackedPaths } from "../packages/scripts/src/git-tracked-paths";
import { dependencyScope } from "./ci-dependency-scope";
import {
  isReaderSource,
  markdownChecks,
  markdownReaderInputNames,
  markdownReaders,
  readerCandidateFiles,
  requiresDesktopBrowser,
  requiresLandingBuild,
  requiresPackageChecks,
} from "./ci-package-scope";
import { importProblems } from "./install-free-ci";
import { maskSourceNonCode } from "./test-input-readers";

const repository = (
  run: (root: string, write: (file: string, text: string) => void) => void,
) => {
  const root = mkdtempSync(path.join(tmpdir(), "ci-package-scope-"));
  const write = (file: string, text: string) => {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text);
  };
  try {
    write(
      "turbo.json",
      JSON.stringify({
        tasks: {
          "@stll/landing#build": {
            inputs: [
              "$TURBO_DEFAULT$",
              "$TURBO_ROOT$/docs/changelog/**",
              "$TURBO_ROOT$/scripts/media.ts",
            ],
          },
          "@stll/example#test": { inputs: ["$TURBO_ROOT$/docs/contract.md"] },
        },
      }),
    );
    write(
      "bun.lock",
      JSON.stringify({
        workspaces: {
          "apps/landing": {
            name: "@stll/landing",
            dependencies: { "@stll/ui": "workspace:*" },
          },
          "packages/ui": {
            name: "@stll/ui",
            devDependencies: { "@stll/base": "workspace:*" },
          },
          "packages/base": { name: "@stll/base" },
          "packages/unrelated": { name: "@stll/unrelated" },
        },
        packages: {
          "@stll/ui": ["@stll/ui@workspace:packages/ui"],
          "@stll/base": ["@stll/base@workspace:packages/base"],
          "@stll/unrelated": ["@stll/unrelated@workspace:packages/unrelated"],
        },
      }),
    );
    run(root, write);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

type DependencyLock = {
  packages: Record<string, string[]>;
  patchedDependencies?: Record<string, string>;
  workspaces: Record<
    string,
    {
      name: string;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    }
  >;
};

type DependencyRepository = {
  base: string;
  commit: (message: string) => string;
  commitLock: (message: string) => string;
  lock: DependencyLock;
  root: string;
  write: (file: string, value: unknown) => void;
};

// Every commit starts several processes, so each test keeps to one question.
const dependencyRepository = (
  run: (repository: DependencyRepository) => void,
) => {
  const root = mkdtempSync(path.join(tmpdir(), "ci-dependency-scope-"));
  const write = (file: string, value: unknown) => {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, JSON.stringify(value));
  };
  const commit = (message: string) => {
    execFileSync("git", ["add", "."], { maxBuffer: 2 ** 30, cwd: root });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=CI",
        "-c",
        "user.email=ci@example.test",
        "commit",
        "-m",
        message,
      ],
      { maxBuffer: 2 ** 30, cwd: root },
    );
    return execFileSync("git", ["rev-parse", "HEAD"], {
      maxBuffer: 2 ** 30,
      cwd: root,
      encoding: "utf-8",
    }).trim();
  };
  try {
    execFileSync("git", ["init", "-q"], { maxBuffer: 2 ** 30, cwd: root });
    write("package.json", {
      name: "root",
      devDependencies: { oxlint: "1.0.0" },
    });
    write("apps/a/package.json", {
      name: "@stll/a",
      dependencies: { "@stll/core": "workspace:*" },
    });
    write("packages/core/package.json", {
      name: "@stll/core",
      dependencies: { runtime: "1.0.0" },
      devDependencies: { oxlint: "1.0.0" },
    });
    write("packages/other/package.json", { name: "@stll/other" });
    const lock: DependencyLock = {
      workspaces: {
        "apps/a": {
          name: "@stll/a",
          dependencies: { "@stll/core": "workspace:*" },
        },
        "packages/core": {
          name: "@stll/core",
          dependencies: { runtime: "1.0.0" },
          devDependencies: { oxlint: "1.0.0" },
        },
        "packages/other": { name: "@stll/other" },
      },
      packages: {
        "@stll/core": ["@stll/core@workspace:packages/core"],
        runtime: ["runtime@1.0.0"],
        oxlint: ["oxlint@1.0.0"],
      },
    };
    const commitLock = (message: string) => {
      write("bun.lock", lock);
      return commit(message);
    };
    const base = commitLock("base");
    const previous = process.cwd();
    process.chdir(root);
    try {
      run({ base, commit, commitLock, lock, root, write });
    } finally {
      process.chdir(previous);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

test("a tooling bump selects dev tooling and keeps the other changed files", () => {
  dependencyRepository(({ base, commitLock, lock }) => {
    lock.packages["oxlint"] = ["oxlint@1.1.0"];
    const head = commitLock("tool");
    expect(dependencyScope({ base, head, changed: ["bun.lock"] })).toEqual({
      type: "dev-tooling",
      files: [],
    });
    // A tooling bump never hides the PR's other files from test selection.
    expect(
      dependencyScope({
        base,
        head,
        changed: ["bun.lock", "packages/other/src/index.ts"],
      }),
    ).toEqual({ type: "dev-tooling", files: ["packages/other/src/index.ts"] });
  });
});

test("a runtime bump selects its consumers, and with the Node version the shared base", () => {
  dependencyRepository(({ base, commitLock, lock }) => {
    lock.packages["runtime"] = ["runtime@2.0.0"];
    const head = commitLock("runtime");
    expect(dependencyScope({ base, head, changed: ["bun.lock"] })).toEqual({
      type: "runtime",
      files: [
        "apps/a/src/__dependency_scope__.ts",
        "packages/core/src/__dependency_scope__.ts",
      ],
    });
    expect(
      dependencyScope({ base, head, changed: [".node-version", "bun.lock"] })
        .type,
    ).toBe("shared-base");
  });
});

test("a manifest outside the workspaces keeps its own path for its selectors", () => {
  dependencyRepository(({ commit, write }) => {
    const manifest = "scripts/fixtures/tool/package.json";
    write(manifest, { name: "fixture-tool" });
    const base = commit("add a standalone fixture manifest");
    write(manifest, {
      name: "fixture-tool",
      dependencies: { runtime: "1.0.0" },
    });
    const head = commit("change the standalone fixture manifest");
    expect(
      dependencyScope({ base, head, changed: [manifest] }).files,
    ).toContain(manifest);
  });
});

test("any other top-level lockfile change reaches every workspace", () => {
  dependencyRepository(({ base, commitLock, lock }) => {
    lock.patchedDependencies = { "runtime@1.0.0": "patches/runtime.patch" };
    const head = commitLock("patch an already-locked package");
    expect(dependencyScope({ base, head, changed: ["bun.lock"] })).toEqual({
      type: "shared-base",
      files: ["bun.lock"],
    });
  });
});

// Already-locked packages: no package record changes, but the dependency edges
// do, so neither change is tooling-only.
test("an edge to an already-locked package selects the workspace and its consumer", () => {
  dependencyRepository(({ commitLock, lock }) => {
    lock.packages["runtime-next"] = ["runtime-next@1.0.0"];
    const base = commitLock("lock a second runtime package");
    lock.workspaces["packages/core"] = {
      ...lock.workspaces["packages/core"],
      name: "@stll/core",
      dependencies: { "runtime-next": "1.0.0" },
    };
    const head = commitLock("switch core to the already-locked package");
    expect(dependencyScope({ base, head, changed: ["bun.lock"] })).toEqual({
      type: "runtime",
      files: [
        "apps/a/src/__dependency_scope__.ts",
        "packages/core/src/__dependency_scope__.ts",
      ],
    });
  });
});

test("a root dev dependency on an already-locked runtime package reaches every workspace", () => {
  dependencyRepository(({ commit, commitLock, lock, write }) => {
    lock.packages["runtime-next"] = ["runtime-next@1.0.0"];
    lock.workspaces["packages/other"] = {
      name: "@stll/other",
      dependencies: { "runtime-next": "1.0.0" },
    };
    const base = commitLock("lock a second runtime package");
    write("package.json", {
      name: "root",
      devDependencies: { oxlint: "1.0.0", "runtime-next": "1.0.0" },
    });
    const head = commit("root dev dependency on a runtime package");
    expect(dependencyScope({ base, head, changed: ["package.json"] })).toEqual({
      type: "shared-base",
      files: ["package.json"],
    });
  });
});

test("a runtime change to the root workspace closure selects everything", () => {
  dependencyRepository(({ commitLock, lock }) => {
    lock.workspaces[""] = { name: "root", dependencies: { runtime: "2.0.0" } };
    const base = commitLock("root workspace");
    lock.packages["runtime"] = ["runtime@3.0.0"];
    const head = commitLock("root runtime");
    // It has no source path a selector could match.
    expect(dependencyScope({ base, head, changed: ["bun.lock"] }).type).toBe(
      "shared-base",
    );
  });
});

test("an unreadable lockfile has an unknown scope", () => {
  dependencyRepository(({ base, commit, root }) => {
    writeFileSync(path.join(root, "bun.lock"), "not json");
    const head = commit("broken");
    expect(dependencyScope({ base, head, changed: ["bun.lock"] }).type).toBe(
      "unknown",
    );
  });
});

test("ordinary markdown and changesets skip package checks while source content and declared docs retain them", () => {
  repository((root) => {
    for (const changed of [
      [],
      ["docs/guide.md", ".changeset/fresh.md"],
      ["notes/guide.mdx"],
      ["apps/example/README.md", "packages/example/README.md"],
      ["apps/api/src/prompt.md"],
    ]) {
      expect(requiresPackageChecks({ root, changed })).toBe(false);
    }
    for (const file of [
      "docs/contract.md",
      "docs/module-ownership.md",
      "docs/self-hosting.md",
      "docs/changelog/change.md",
      "docs/policies/access.md",
      ".changeset/README.md",
      "AGENTS.md",
      ".ai/local/guide.md",
      ".agents/skills/new/SKILL.md",
      "docs/unrecognized.weird",
      ".provenance.yml.ts",
    ]) {
      expect(requiresPackageChecks({ root, changed: [file] }), file).toBe(true);
      expect(
        requiresPackageChecks({ root, changed: ["docs/guide.md", file] }),
        file,
      ).toBe(true);
    }
  });
});

test("provenance artifacts and configuration always retain package checks", () => {
  repository((root) => {
    for (const file of [
      ".provenance.yml",
      "provenance/report.json",
      "provenance/projects/root/sbom.cdx.json",
      "provenance/projects/desktop-tauri/THIRD-PARTY-NOTICES.txt",
      "provenance/README.md",
      "provenance/unknown/input.ts",
    ]) {
      for (const changed of [
        [file],
        ["README.md", file],
        [file, "README.md"],
      ]) {
        expect(
          requiresPackageChecks({ root, changed }),
          changed.join(", "),
        ).toBe(true);
      }
    }
  });
});

test("source and unknown paths retain package checks alone or with documentation", () => {
  repository((root) => {
    for (const file of [
      "apps/api/src/index.ts",
      "packages/x/src/a.ts",
      "scripts/a.ts",
      "railway/template.json",
      ".oxlint-plugins/rule.ts",
      "docs/unrecognized.weird",
      ".provenance.yml.ts",
    ]) {
      for (const changed of [
        [file],
        ["README.md", file],
        [file, "apps/desktop/README.md"],
      ]) {
        expect(
          requiresPackageChecks({ root, changed }),
          changed.join(", "),
        ).toBe(true);
      }
    }
  });
});

test("a planted markdown reader joins isolated checks, including deleted input files", () => {
  repository((root, write) => {
    expect(requiresPackageChecks({ root, changed: ["docs/planted.md"] })).toBe(
      false,
    );
    write(
      "scripts/reader.test.ts",
      'import { readFileSync } from "node:fs"; const source = readFileSync("../docs/planted.md", "utf8");',
    );
    expect(requiresPackageChecks({ root, changed: ["docs/planted.md"] })).toBe(
      false,
    );
    expect(markdownChecks({ root, changed: ["docs/planted.md"] })).toEqual([
      ["bun", "test", "scripts/reader.test.ts"],
    ]);
    expect(requiresPackageChecks({ root, changed: ["docs/unread.md"] })).toBe(
      false,
    );
    write("scripts/readme.test.ts", 'const source = Bun.file("README.md");');
    expect(requiresPackageChecks({ root, changed: ["README.md"] })).toBe(false);
    expect(markdownChecks({ root, changed: ["README.md"] })).toEqual([
      ["bun", "test", "scripts/readme.test.ts"],
    ]);
  });
});

test("tracked reader candidates yield the same census as reading every source", () => {
  repository((root, write) => {
    const readers = {
      "scripts/read.test.ts":
        'import { readFileSync } from "node:fs"; readFileSync("README.md");',
      "scripts/bun-file.test.ts": 'const source = Bun.file("docs/guide.md");',
      "scripts/import-reader.ts":
        'import text from "../docs/imported.md" with { type: "text" };',
      "apps/example/src/content.config.mts":
        'import { glob } from "astro/loaders"; glob({ pattern: "**/*.md", base: "./src/content/blog" });',
      "packages/example/check-docs.ts": `import { readFileSync } from "node:fs";
      export const CI_MARKDOWN_READER_INPUTS = ["apps/**/*.md"];
      export const CI_MARKDOWN_READER_COMMAND = "bun packages/example/check-docs.ts";
      function check(name) { return readFileSync(name); }
      check(process.argv[2]);`,
    };
    // Every shape the census parses, held in comments so none declares a reader.
    const shapes = [
      "readFileSync(name)",
      "readFile(name)",
      "file.readText()",
      "readdirSync(directory)",
      "readdir(directory)",
      'spawnSync("git", ["ls-files"])',
      "Bun.file(name)",
      'new Bun.Glob("*")',
      'import { glob } from "astro/loaders"',
      "const CI_MARKDOWN_READER_INPUTS_EXTRA = []",
      'import text from "./notes.md"',
      "import text from './notes.mdx'",
    ];
    const candidates = [
      ...Object.keys(readers),
      ...shapes.map((_, index) => `.claude/hooks/shape-${index}.cjs`),
    ];
    for (const [file, text] of Object.entries(readers)) {
      write(file, text);
    }
    for (const [index, shape] of shapes.entries()) {
      const text = `// ${shape}\nexport const shape = ${index};`;
      expect(isReaderSource(text), shape).toBe(true);
      write(`.claude/hooks/shape-${index}.cjs`, text);
    }
    write("scripts/unrelated.ts", 'export const value = "notes.txt";');
    write("packages/example/unrelated.tsx", "export const Notes = () => null;");
    execFileSync("git", ["init", "-q"], { maxBuffer: 2 ** 30, cwd: root });
    execFileSync("git", ["add", "."], { maxBuffer: 2 ** 30, cwd: root });
    const tracked = trackedPaths(root).filter((file) =>
      /^(?:scripts|apps|packages|\.oxlint-plugins|\.claude)\/.+\.[cm]?[jt]sx?$/u.test(
        file,
      ),
    );
    expect(readerCandidateFiles(root).toSorted()).toEqual(
      candidates.toSorted(),
    );
    const census = markdownReaders(root);
    expect(census.map(({ file }) => file)).toEqual(
      expect.arrayContaining(Object.keys(readers)),
    );
    expect(census).toEqual(markdownReaders(root, tracked));
  });
});

test("the census skips unstaged deletions while retaining tracked readers", () => {
  repository((root, write) => {
    const kept = "scripts/kept.ts";
    const deleted = "scripts/deleted.ts";
    for (const file of [kept, deleted]) {
      write(file, 'import text from "./notes.md";');
    }
    execFileSync("git", ["init", "-q"], { maxBuffer: 2 ** 30, cwd: root });
    execFileSync("git", ["add", kept, deleted], {
      maxBuffer: 2 ** 30,
      cwd: root,
    });
    expect(readerCandidateFiles(root)).toEqual([deleted, kept]);
    rmSync(path.join(root, deleted));
    expect(readerCandidateFiles(root)).toEqual([kept]);
    expect(markdownReaders(root)).toEqual(markdownReaders(root, [kept]));
    // An explicit file list stays strict.
    expect(() => markdownReaders(root, [kept, deleted])).toThrow("ENOENT");
  });
});

test("the census terminates every worker after a worker declaration error", () => {
  repository((root, write) => {
    const files = ["scripts/a.ts", "scripts/b.ts", "scripts/c.ts"];
    for (const file of files) {
      write(file, file === "scripts/b.ts" ? 'import text from "bad.md";' : "");
    }
    const started = spyOn(Worker.prototype, "unref");
    const stopped = spyOn(Worker.prototype, "terminate");
    try {
      expect(() =>
        markdownReaders(root, files, { filesPerBatch: 1, parallelism: 3 }),
      ).toThrow(
        "scripts/b.ts: Markdown import needs a resolvable repository path",
      );
      expect(started).toHaveBeenCalledTimes(2);
      expect(stopped).toHaveBeenCalledTimes(2);
      const active = new Set(started.mock.contexts);
      expect(active.size).toBe(2);
      for (const worker of stopped.mock.contexts) {
        active.delete(worker);
      }
      expect(active.size).toBe(0);
    } finally {
      started.mockRestore();
      stopped.mockRestore();
    }
  });
});

test("the census reports the first failing file across interleaved batches", () => {
  repository((root, write) => {
    const files = ["scripts/a.ts", "scripts/z.ts", "scripts/b.ts"];
    for (const file of files) {
      write(file, file === "scripts/a.ts" ? "" : 'import text from "bad.md";');
    }
    for (const parallelism of [1, 2, 3]) {
      expect(() =>
        markdownReaders(root, files, { filesPerBatch: 1, parallelism }),
      ).toThrow(
        "scripts/z.ts: Markdown import needs a resolvable repository path",
      );
    }
  });
});

// Measured locally: 3.0-3.5 s (10 s before the candidate search); this must
// derive readers from the real repository graph.
test("the exact README change derives its genuine readers without package jobs", () => {
  const changed = ["README.md", "apps/desktop/README.md"];
  expect(requiresPackageChecks({ changed })).toBe(false);
  const checks = markdownChecks({ changed });
  expect(checks).toHaveLength(6);
  expect(checks).toContainEqual([
    "bun",
    "scripts/check-railway-template-shape.ts",
  ]);
  expect(checks).toContainEqual(["bun", "scripts/check-readme-images.ts"]);
  expect(checks).toContainEqual([
    "bun",
    "test",
    "scripts/capability-catalog-readers.test.ts",
  ]);
  expect(checks).toContainEqual([
    "bun",
    "packages/scripts/src/workspace-hygiene.ts",
  ]);
  expect(
    markdownReaders()
      .filter((reader) => reader.file.startsWith(".github/workflows/ci.yml:"))
      .map((reader) => reader.file),
  ).toEqual([
    ".github/workflows/ci.yml:ci-checks-policy:Documentation source policy rule",
    ".github/workflows/ci.yml:ci-checks-policy:Instruction policy",
  ]);

  const readmeOnly = ["README.md"];
  expect(requiresPackageChecks({ changed: readmeOnly })).toBe(false);
  const readmeChecks = markdownChecks({ changed: readmeOnly });
  const script = "scripts/check-readme-images.ts";
  const command = ["bun", script];
  expect(readmeChecks).toContainEqual(command);
  expect(readmeChecks).not.toContainEqual([
    "bun",
    "scripts/check-marketing-content.ts",
  ]);

  repository((root, write) => {
    // Only the reader and its input are present. A transitive dependency on
    // generated bundles would fail even on a worker with a warm checkout.
    write(
      script,
      readFileSync(path.resolve(import.meta.dir, "..", script), "utf-8"),
    );
    write("README.md", "![tour](tour.png)");
    const check = () => Bun.spawnSync(command, { cwd: root });
    const missing = check();
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr.toString()).toContain(
      "README.md: missing image tour.png",
    );
    write("tour.png", "");
    const present = check();
    expect(present.exitCode, present.stderr.toString()).toBe(0);
  });
}, 25_000);

test("an aliased filesystem reader with a typed path constant joins automatically", () => {
  repository((root, write) => {
    write(
      "scripts/aliased-reader.test.ts",
      'import { readFileSync as read } from "node:fs"; const INPUT: string = "README.md"; read(INPUT, "utf8");',
    );
    expect(markdownChecks({ root, changed: ["README.md"] })).toEqual([
      ["bun", "test", "scripts/aliased-reader.test.ts"],
    ]);
  });
});

test("static template paths join the same Markdown checks as quoted paths", () => {
  for (const expression of [
    "readFileSync(`README.md`, 'utf8');",
    "const INPUT = `README.md`; readFileSync(INPUT, 'utf8');",
    "const root = process.cwd(); readFileSync(path.join(root, `README.md`), 'utf8');",
    "const INPUT = `README.md`; Bun.file(INPUT);",
  ]) {
    repository((root, write) => {
      write(
        "scripts/template-reader.test.ts",
        `import { readFileSync } from "node:fs"; ${expression}`,
      );
      expect(markdownChecks({ root, changed: ["README.md"] })).toEqual([
        ["bun", "test", "scripts/template-reader.test.ts"],
      ]);
      expect(requiresPackageChecks({ root, changed: ["README.md"] })).toBe(
        false,
      );
    });
  }
});

test("quoted fixture declarations cannot shadow a real Markdown read", () => {
  repository((root, write) => {
    write(
      "scripts/shadowed-reader.test.ts",
      `import { readFileSync } from "node:fs";
const fixture = 'const INPUT = "external.md";';
// const INPUT = "comment.md";
const INPUT = "README.md";
readFileSync(INPUT, "utf8");`,
    );
    expect(markdownChecks({ root, changed: ["README.md"] })).toEqual([
      ["bun", "test", "scripts/shadowed-reader.test.ts"],
    ]);
    expect(
      markdownChecks({ root, changed: ["external.md", "comment.md"] }),
    ).toEqual([]);
  });
});

test("reader binding caches invalidate when source literals change under identical masked code", () => {
  repository((root, write) => {
    const file = "scripts/moving-reader.test.ts";
    const source = (input: string) => `import { readFileSync } from "node:fs";
      const INPUT = "${input}";
      readFileSync(INPUT);`;
    expect(maskSourceNonCode(source("README.md"))).toBe(
      maskSourceNonCode(source("GUIDES.md")),
    );
    write(file, source("README.md"));
    expect(
      markdownReaders(root).find((reader) => reader.file === file)?.inputs,
    ).toEqual(["README.md"]);
    write(file, source("GUIDES.md"));
    expect(
      markdownReaders(root).find((reader) => reader.file === file)?.inputs,
    ).toEqual(["GUIDES.md"]);
  });
});

test("conflicting repeated path declarations fail closed in either order", () => {
  for (const definitions of [
    ["const root = mkdtempSync('fixture-');", "const root = process.cwd();"],
    ["const root = process.cwd();", "const root = mkdtempSync('fixture-');"],
  ]) {
    repository((root, write) => {
      write(
        "scripts/conflicting.test.ts",
        `import { readFileSync, mkdtempSync } from "node:fs";
function fixture() { ${definitions.at(0) ?? ""} }
function repository() { ${definitions.at(1) ?? ""} readFileSync(path.join(root, "README.md")); }`,
      );
      const errors = spyOn(console, "error").mockImplementation(() => {});
      try {
        expect(requiresPackageChecks({ root, changed: ["README.md"] })).toBe(
          true,
        );
        expect(String(errors.mock.calls.at(0)?.at(1))).toContain(
          "scripts/conflicting.test.ts",
        );
      } finally {
        errors.mockRestore();
      }
    });
  }
});

test("agreeing repeated declarations resolve independently", () => {
  repository((root, write) => {
    write(
      "scripts/agreeing.test.ts",
      `import { readFileSync } from "node:fs";
const INPUT = "README.md";
function first() { const file = INPUT; }
function second() { const file = INPUT; readFileSync(file); }`,
    );
    expect(markdownChecks({ root, changed: ["README.md"] })).toEqual([
      ["bun", "test", "scripts/agreeing.test.ts"],
    ]);
  });
});

test("named filesystem wrappers declare their real Markdown call inputs", () => {
  for (const body of [
    'return readFileSync(name, "utf8");',
    'const target = name; return readFileSync(target, "utf8");',
    'if (name) { return readFileSync(name, "utf8"); } return "";',
  ]) {
    repository((root, write) => {
      write(
        "scripts/named-reader.test.ts",
        `import { readFileSync } from "node:fs";
function readDoc(name: string) { ${body} }
readDoc("README.md");`,
      );
      expect(markdownChecks({ root, changed: ["README.md"] })).toEqual([
        ["bun", "test", "scripts/named-reader.test.ts"],
      ]);
      expect(markdownChecks({ root, changed: ["external.md"] })).toEqual([]);
    });
  }
});

test("filesystem wrappers retain every consumed argument position through reordered calls", () => {
  for (const declaration of [
    'function readDoc(options: object, name: string) { return readFileSync(name); } readDoc({}, "README.md");',
    'const readDoc = (options: object, name: string) => readFileSync(name); readDoc({}, "README.md");',
    'function readDoc(options: object, name: string, other: string) { readFileSync(name); readFileSync(other); } readDoc({}, "README.md", "docs/guide.md");',
    'function outer(name: string, options: object) { return inner(options, name); } function inner(options: object, name: string) { return readFileSync(name); } outer("README.md", {});',
  ]) {
    repository((root, write) => {
      const reader = "scripts/multiple-arguments.test.ts";
      write(reader, `import { readFileSync } from "node:fs"; ${declaration}`);
      expect(requiresPackageChecks({ root, changed: ["README.md"] })).toBe(
        false,
      );
      expect(markdownChecks({ root, changed: ["README.md"] })).toEqual([
        ["bun", "test", reader],
      ]);
    });
  }
  repository((root, write) => {
    write(
      "scripts/unread-argument.test.ts",
      'import { readFileSync } from "node:fs"; function readDoc(unread: string, name: string) { return readFileSync(name); } readDoc("README.md", "input.json");',
    );
    expect(markdownChecks({ root, changed: ["README.md"] })).toEqual([]);
  });
});

test("arrow filesystem wrappers retain constant and literal call paths", () => {
  for (const declaration of [
    "const readDoc = name => readFileSync(name);",
    "const readDoc = (name: string) => { const target = name; return readFileSync(target); };",
  ]) {
    repository((root, write) => {
      write(
        "scripts/arrow.test.ts",
        `import { readFileSync } from "node:fs";
        ${declaration} const INPUT = "README.md"; readDoc(INPUT);`,
      );
      expect(markdownChecks({ root, changed: ["README.md"] })).toEqual([
        ["bun", "test", "scripts/arrow.test.ts"],
      ]);
    });
  }
});

test("filesystem helpers do not turn unrelated arguments into Markdown paths", () => {
  repository((root, write) => {
    write(
      "scripts/helper.test.ts",
      `import { readFileSync, mkdtempSync } from "node:fs";
      function run(options: { input: string }) {
        const root = mkdtempSync("fixture-");
        return readFileSync(path.join(root, "result.txt"));
      }
      const INPUT = "README.md";
      run(INPUT);`,
    );
    expect(requiresPackageChecks({ root, changed: ["README.md"] })).toBe(false);
    expect(markdownChecks({ root, changed: ["README.md"] })).toEqual([]);
  });
});

test("awaited temporary roots keep generated Markdown fixtures outside repository inputs", () => {
  repository((root, write) => {
    write(
      "scripts/async-fixture.test.ts",
      `import { mkdtemp } from "node:fs/promises";
      import path from "node:path";
      async function fixture(workspace: string) {
        const directory = await mkdtemp(path.join(workspace, "case-"));
        const summaryPath = path.join(directory, "summary.md");
        return Bun.file(summaryPath).text();
      }`,
    );
    expect(requiresPackageChecks({ root, changed: ["README.md"] })).toBe(false);
    expect(markdownChecks({ root, changed: ["README.md"] })).toEqual([]);
    expect(
      markdownReaders(root).some(
        (reader) => reader.file === "scripts/async-fixture.test.ts",
      ),
    ).toBe(false);
  });
});

test("temporary fixture objects retain their external root members", () => {
  repository((root, write) => {
    write(
      "scripts/fixture.test.ts",
      `import { readFileSync, mkdtempSync } from "node:fs";
      function fixture() { const root = mkdtempSync("fixture-"); return { root }; }
      const data = fixture();
      const target = path.join(data.root, "README.md");
      readFileSync(target);`,
    );
    expect(requiresPackageChecks({ root, changed: ["README.md"] })).toBe(false);
    expect(markdownChecks({ root, changed: ["README.md"] })).toEqual([]);
  });
});

test("unrelated object declarations do not obscure a temporary path constant", () => {
  repository((root, write) => {
    write(
      "scripts/object.test.ts",
      `import { readFileSync, mkdtempSync } from "node:fs";
      function unrelated() { const output = { value: "data" }; }
      function fixture() {
        const root = mkdtempSync("fixture-");
        const output = path.join(root, "README.md"); readFileSync(output);
      }`,
    );
    expect(requiresPackageChecks({ root, changed: ["README.md"] })).toBe(false);
    expect(markdownChecks({ root, changed: ["README.md"] })).toEqual([]);
  });
});

test("existing all-Markdown policy commands cover their parameterized readers exactly", () => {
  repository((root, write) => {
    const reader = "scripts/policy-reader.ts";
    const command = `bun ${reader} --check`;
    write(
      ".github/workflows/ci.yml",
      JSON.stringify({
        jobs: {
          "ci-checks-policy": {
            steps: [
              {
                name: "Policy",
                if: "steps.install.outcome == 'success'",
                run: command,
              },
            ],
          },
        },
      }),
    );
    write(
      reader,
      `import { readFileSync } from "node:fs";
      const INPUT = "README.md";
      function check(root: string) { readFileSync(path.join(root, INPUT)); }
      check(process.cwd());`,
    );
    expect(requiresPackageChecks({ root, changed: ["README.md"] })).toBe(false);
    expect(markdownChecks({ root, changed: ["README.md"] })).toEqual([
      ["bash", "-e", "-c", command],
    ]);
    write(
      ".github/workflows/ci.yml",
      JSON.stringify({
        jobs: {
          "ci-checks-policy": {
            steps: [
              {
                name: "Policy",
                if: "steps.install.outcome == 'success'",
                run: `bun ${reader}.different --check`,
              },
            ],
          },
        },
      }),
    );
    expect(() => markdownChecks({ root, changed: ["README.md"] })).toThrow(
      `${reader}: Markdown read has an unresolved path expression`,
    );
  });
});

test("directory readers retain Markdown inputs at the root and outside docs", () => {
  for (const [expression, input] of [
    ['readdirSync("docs")', "docs/guide.md"],
    [
      'const root = process.cwd(); readdirSync(path.join(root, "docs"))',
      "docs/guide.md",
    ],
    ['readdirSync("prompts")', "prompts/instruction.md"],
    ['new Bun.Glob("prompts/**/*.md")', "prompts/nested/instruction.md"],
  ] as const) {
    repository((root, write) => {
      write(
        "scripts/directory-reader.test.ts",
        `import { readdirSync } from "node:fs"; ${expression};`,
      );
      expect(markdownChecks({ root, changed: [input] })).toEqual([
        ["bun", "test", "scripts/directory-reader.test.ts"],
      ]);
    });
  }
  repository((root, write) => {
    write(
      "apps/example/src/reader.ts",
      'import { readdirSync, readFileSync } from "node:fs"; for (const file of readdirSync("apps/example/prompts")) { readFileSync(path.join("apps/example/prompts", file)); }',
    );
    expect(
      requiresPackageChecks({
        root,
        changed: ["apps/example/prompts/instruction.md"],
      }),
    ).toBe(true);
  });
});

test("temporary factory inference rejects conflicting root declarations", () => {
  repository((root, write) => {
    write(
      "scripts/factory.test.ts",
      `import { readFileSync, mkdtempSync } from "node:fs";
function fixture() { const root = mkdtempSync("fixture-"); if (condition) { const root = process.cwd(); return root; } return root; }
const root = fixture(); readFileSync(path.join(root, "README.md"));`,
    );
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(requiresPackageChecks({ root, changed: ["README.md"] })).toBe(
        true,
      );
      expect(String(errors.mock.calls.at(0)?.at(1))).toContain(
        "scripts/factory.test.ts",
      );
    } finally {
      errors.mockRestore();
    }
  });
});

test("unresolved directory suffixes retain their known subtree and name the reader", () => {
  repository((root, write) => {
    write(
      "scripts/dynamic-directory.test.ts",
      'import { readdirSync } from "node:fs"; readdirSync(path.join("docs", directory));',
    );
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(requiresPackageChecks({ root, changed: ["docs/guide.md"] })).toBe(
        true,
      );
      expect(String(errors.mock.calls.at(0)?.at(1))).toContain(
        "scripts/dynamic-directory.test.ts",
      );
      expect(requiresPackageChecks({ root, changed: ["README.md"] })).toBe(
        false,
      );
    } finally {
      errors.mockRestore();
    }
  });
});

test("unresolved glob cwd remains named and fail-closed for Markdown and generic patterns", () => {
  for (const pattern of ["**/*.md", "**/*.{md,mdx}", "**/*", "**"]) {
    repository((root, write) => {
      const reader = "scripts/parameter-reader.test.ts";
      write(
        reader,
        `function scan(cwd: string) { return [...new Bun.Glob(${JSON.stringify(pattern)}).scanSync({ cwd: cwd })]; } scan(process.cwd());`,
      );
      const errors = spyOn(console, "error").mockImplementation(() => {});
      try {
        expect(requiresPackageChecks({ root, changed: ["README.md"] })).toBe(
          true,
        );
        expect(String(errors.mock.calls.at(0)?.at(1))).toContain(reader);
        expect(() => markdownChecks({ root, changed: ["README.md"] })).toThrow(
          "unresolved cwd",
        );
      } finally {
        errors.mockRestore();
      }
    });
  }
});

test("computed scan options and shorthand cwd cannot certify repository scope", () => {
  for (const options of [
    "{cwd}",
    "options",
    "{cwd: process.cwd(), ...options}",
  ]) {
    repository((root, write) => {
      write(
        "scripts/options-reader.test.ts",
        `function scan(cwd: string, options: object) { return new Bun.Glob("**/*.{md,mdx}").scanSync(${options}); }`,
      );
      const errors = spyOn(console, "error").mockImplementation(() => {});
      try {
        expect(requiresPackageChecks({ root, changed: ["README.md"] })).toBe(
          true,
        );
        expect(String(errors.mock.calls.at(0)?.at(1))).toContain(
          "scripts/options-reader.test.ts",
        );
      } finally {
        errors.mockRestore();
      }
    });
  }
});

test("named unresolved scans derive their fail-closed subtree from their export inventory", () => {
  repository((root, write) => {
    const reader = "scripts/export-reader.test.ts";
    write(
      reader,
      `const PACKAGE = "packages/example";
const EXPORTED_PATHS = [PACKAGE, "scripts/helper.ts"];
export const CI_MARKDOWN_READER_INPUTS = EXPORTED_PATHS;
function scan(cwd: string) { return [...new Bun.Glob("**/*.{md,mdx}").scanSync({ cwd: cwd })]; }`,
    );
    expect(
      markdownReaders(root).find(({ file }) => file === reader)?.inputs,
    ).toEqual(["packages/example/**", "scripts/helper.ts"]);
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(
        requiresPackageChecks({
          root,
          changed: ["packages/example/README.md"],
        }),
      ).toBe(true);
      expect(String(errors.mock.calls.at(0)?.at(1))).toContain(reader);
      expect(requiresPackageChecks({ root, changed: ["README.md"] })).toBe(
        false,
      );
    } finally {
      errors.mockRestore();
    }
  });
});

test("declared parameterized scan inputs resolve joined roots and retain the real source pattern", () => {
  repository((root, write) => {
    write(
      "scripts/source-scan.ts",
      `const ROOT = process.cwd();
const APPS = path.join(ROOT, "apps");
const PATTERN = "**/*.{md,mdx,ts}";
export const CI_MARKDOWN_READER_INPUTS = [path.join(APPS, "*", "src", PATTERN)];
function scan(cwd: string) { return [...new Bun.Glob(PATTERN).scanSync({ cwd: cwd })]; }`,
    );
    expect(
      markdownReaders(root).find(
        ({ file }) => file === "scripts/source-scan.ts",
      )?.inputs,
    ).toEqual(["apps/*/src/**/*.{md,mdx,ts}"]);
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(
        requiresPackageChecks({
          root,
          changed: ["apps/example/src/content.md"],
        }),
      ).toBe(true);
      expect(
        requiresPackageChecks({ root, changed: ["apps/example/README.md"] }),
      ).toBe(false);
    } finally {
      errors.mockRestore();
    }
  });
});

test("empty and computed scan declarations cannot certify an unknown cwd", () => {
  for (const expression of [
    "[]",
    "computedInputs()",
    "[unknownRoot]",
    '["docs" + suffix]',
  ]) {
    repository((root, write) => {
      write(
        "scripts/invalid-scan.ts",
        `export const CI_MARKDOWN_READER_INPUTS = ${expression}; function scan(cwd: string) { return new Bun.Glob("**/*.{md,mdx}").scanSync({cwd: cwd}); }`,
      );
      const errors = spyOn(console, "error").mockImplementation(() => {});
      try {
        expect(requiresPackageChecks({ root, changed: ["README.md"] })).toBe(
          true,
        );
        expect(String(errors.mock.calls.at(0)?.at(1))).toContain(
          "scripts/invalid-scan.ts",
        );
      } finally {
        errors.mockRestore();
      }
    });
  }
});

test("glob scans resolve cwd aliases through file URLs", () => {
  repository((root, write) => {
    write(
      "apps/example/scripts/reader.ts",
      `import { fileURLToPath } from "node:url";
const ROOT_URL = new URL("../", import.meta.url);
const ROOT_PATH = fileURLToPath(ROOT_URL);
new Bun.Glob("**/*.md").scanSync({ cwd: ROOT_PATH });`,
    );
    expect(
      requiresPackageChecks({ root, changed: ["apps/example/README.md"] }),
    ).toBe(true);
    expect(markdownChecks({ root, changed: ["README.md"] })).toEqual([]);
  });
});

test("exported source censuses preserve gitlink ownership boundaries", () => {
  repository((root, write) => {
    write(
      ".gitmodules",
      '[submodule "packages/example/content"]\n path = packages/example/content\n url = https://example.invalid/content.git\n',
    );
    write(
      "packages/example/content/convert.ts",
      'import { readFileSync } from "node:fs"; readFileSync(join(EXTERNAL_ROOT, directory, "template.md"));',
    );
    write(
      "scripts/real.test.ts",
      'import { readFileSync } from "node:fs"; readFileSync("README.md");',
    );
    expect(markdownChecks({ root, changed: ["README.md"] })).toEqual([
      ["bun", "test", "scripts/real.test.ts"],
    ]);
  });
});

test("a reader without an isolated command fails closed and names its owner", () => {
  repository((root, write) => {
    write(
      "scripts/undeclared-reader.ts",
      'const text = Bun.file("README.md");',
    );
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(requiresPackageChecks({ root, changed: ["README.md"] })).toBe(
        true,
      );
      expect(String(errors.mock.calls.at(0)?.at(1))).toContain(
        "scripts/undeclared-reader.ts",
      );
    } finally {
      errors.mockRestore();
    }
  });
});

test("fixture literals and external Markdown names do not declare readers", () => {
  repository((root, write) => {
    write(
      "scripts/fixture.test.ts",
      'import { readFileSync } from "node:fs"; const fixture = "README.md"; const source = readFileSync("package.json", "utf8");',
    );
    expect(markdownChecks({ root, changed: ["README.md"] })).toEqual([]);
    expect(requiresPackageChecks({ root, changed: ["README.md"] })).toBe(false);
  });
});

test("Markdown reads under a temporary fixture root are not repository readers", () => {
  repository((root, write) => {
    write(
      "scripts/temporary.test.ts",
      'import { readFileSync, mkdtempSync } from "node:fs"; import { tmpdir } from "node:os"; const root = mkdtempSync(path.join(tmpdir(), "fixture-")); readFileSync(path.join(root, "README.md"));',
    );
    expect(markdownChecks({ root, changed: ["README.md"] })).toEqual([]);
  });
});

test("an unresolved Markdown path names its owner and retains package checks", () => {
  repository((root, write) => {
    write(
      "scripts/computed-reader.test.ts",
      'import { readFileSync } from "node:fs"; readFileSync(path.join(root, name(), ".md"));',
    );
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(requiresPackageChecks({ root, changed: ["README.md"] })).toBe(
        true,
      );
      expect(String(errors.mock.calls.at(0)?.at(1))).toContain(
        "scripts/computed-reader.test.ts",
      );
    } finally {
      errors.mockRestore();
    }
  });
});

test("unresolved read parameters retain Markdown constants through aliases and nested calls", () => {
  for (const expression of [
    "path.join(root, INPUT)",
    "path.join(root, ALIAS)",
    "path.join(root, directory(), ALIAS)",
    "resolveInput(root, ALIAS)",
  ]) {
    repository((root, write) => {
      const reader = "scripts/parameter-reader.test.ts";
      write(
        reader,
        `import { readFileSync } from "node:fs";
         const INPUT = "README.md";
         const ALIAS = INPUT;
         function check(root: string) { readFileSync(${expression}); }
         check(process.cwd());`,
      );
      const errors = spyOn(console, "error").mockImplementation(() => {});
      try {
        expect(requiresPackageChecks({ root, changed: ["README.md"] })).toBe(
          true,
        );
        expect(String(errors.mock.calls.at(0)?.at(1))).toContain(reader);
        expect(() => markdownChecks({ root, changed: ["README.md"] })).toThrow(
          `${reader}: Markdown read has an unresolved path expression`,
        );
      } finally {
        errors.mockRestore();
      }
    });
  }
});

test("imported Markdown constants and aliases remain named unresolved inputs", () => {
  repository((root, write) => {
    write("scripts/names.ts", 'export const INPUT = "README.md";');
    write(
      "scripts/paths.ts",
      'import { INPUT } from "./names"; export const ALIAS = INPUT;',
    );
    const reader = "scripts/imported-reader.test.ts";
    write(
      reader,
      `import { readFileSync } from "node:fs";
      import { ALIAS as DOC } from "./paths";
      function check(root: string) { readFileSync(path.join(root, DOC)); }
      check(process.cwd());`,
    );
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(requiresPackageChecks({ root, changed: ["README.md"] })).toBe(
        true,
      );
      expect(String(errors.mock.calls.at(0)?.at(1))).toContain(reader);
    } finally {
      errors.mockRestore();
    }
    expect(() => markdownChecks({ root, changed: ["README.md"] })).toThrow(
      `${reader}: Markdown read has an unresolved path expression`,
    );
  });
});

test("owner-named Markdown declarations preserve input scope without duplicate public exports", () => {
  for (const name of [
    "CI_MARKDOWN_READER_INPUTS_CHANGELOG",
    "CI_MARKDOWN_READER_INPUTS_REPORT",
  ]) {
    repository((root, write) => {
      write(
        "scripts/reader.ts",
        `import { readFileSync } from "node:fs";
        export const ${name} = ["docs/changelog/*.md"];
        export const CI_MARKDOWN_READER_COMMAND = "bun scripts/reader.ts";
        const INPUT = "docs/changelog/source.md";
        function read(root: string) { readFileSync(path.join(root, INPUT)); }`,
      );
      expect(
        markdownReaders(root).find(({ file }) => file === "scripts/reader.ts")
          ?.inputs,
      ).toEqual(["docs/changelog/*.md"]);
      expect(
        markdownChecks({ root, changed: ["docs/changelog/v1.md"] }),
      ).toEqual([["bun", "scripts/reader.ts"]]);
      expect(markdownChecks({ root, changed: ["README.md"] })).toEqual([]);
    });
  }
});

test("every owner-named input declaration enters the census even through a delegated reader", () => {
  // Listed in command order, the order the plan returns them in.
  const declared = ["scripts/other-reader.ts", "scripts/owned-reader.ts"];
  repository((root, write) => {
    for (const [index, file] of declared.entries()) {
      write(
        file,
        `import { consume } from "./consumer";
           export const CI_MARKDOWN_READER_INPUTS_OWNER_${index} = ["docs/owned.md"];
           export const CI_MARKDOWN_READER_COMMAND = "bun ${file}";
           consume();`,
      );
    }
    const outputs = [declared, declared.toReversed()].map((sourceFileOrder) => {
      const census = new Set(markdownReaders(root).map(({ file }) => file));
      for (const file of declared) {
        expect(census.has(file), file).toBe(true);
      }
      return markdownReaders(root, sourceFileOrder)
        .filter(({ inputs }) => inputs.includes("docs/owned.md"))
        .map(({ file }) => file);
    });
    expect(outputs).toEqual([declared, declared]);
    expect(markdownChecks({ root, changed: ["docs/owned.md"] })).toEqual(
      declared.map((file) => ["bun", file]),
    );
  });
});

test("declared Markdown constants retain only their unresolved reader inputs", () => {
  repository((root, write) => {
    const reader = "scripts/imported-root.test.ts";
    write(
      reader,
      `import { readFileSync } from "node:fs";
       import { ROOT } from "./roots";
       const INPUT = "docs/coverage.md";
       export const CI_MARKDOWN_READER_INPUTS = [INPUT];
       const TARGET = path.resolve(ROOT, INPUT);
       readFileSync(TARGET);`,
    );
    expect(requiresPackageChecks({ root, changed: ["README.md"] })).toBe(false);
    expect(markdownChecks({ root, changed: ["README.md"] })).toEqual([]);
    expect(markdownReaders(root)).toContainEqual({
      file: reader,
      inputs: ["docs/coverage.md"],
      kind: "unresolved",
    });
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(
        requiresPackageChecks({ root, changed: ["docs/coverage.md"] }),
      ).toBe(true);
      expect(String(errors.mock.calls.at(0)?.at(1))).toContain(reader);
    } finally {
      errors.mockRestore();
    }
  });
});

test("a planted transitive dependency triggers landing while unrelated packages do not", () => {
  repository((root) => {
    for (const file of [
      "apps/landing/src/page.astro",
      "packages/ui/src/view.tsx",
      "packages/base/src/base.ts",
      "docs/changelog/change.md",
      "scripts/media.ts",
    ]) {
      expect(requiresLandingBuild({ root, changed: [file] }), file).toBe(true);
    }
    for (const changed of [
      [],
      ["apps/web/src/page.tsx"],
      ["packages/unrelated/src/code.ts"],
      ["docs/guide.md"],
    ]) {
      expect(requiresLandingBuild({ root, changed })).toBe(false);
    }
  });
});

test("every global scope runs package checks and landing regardless of graph metadata", () => {
  repository((root) => {
    for (const file of [
      "bun.lock",
      "apps/example/package.json",
      "packages/example/tsconfig.build.json",
      "turbo.json",
      "patches/example.patch",
      ".github/actions/test.md",
      "bunfig.toml",
      ".npmrc",
    ]) {
      expect(requiresPackageChecks({ root, changed: [file] }), file).toBe(true);
      expect(requiresLandingBuild({ root, changed: [file] }), file).toBe(true);
    }
    expect(
      requiresLandingBuild({
        root,
        changed: ["packages/unrelated/unknown.weird"],
      }),
    ).toBe(true);
  });
});

test("malformed or missing metadata fails closed for both selectors", () => {
  repository((root, write) => {
    write("turbo.json", "invalid json");
    expect(requiresPackageChecks({ root, changed: ["docs/guide.md"] })).toBe(
      true,
    );
    expect(
      requiresLandingBuild({ root, changed: ["apps/web/src/page.tsx"] }),
    ).toBe(true);
    write("turbo.json", '{"tasks":{}}');
    expect(
      requiresLandingBuild({ root, changed: ["apps/web/src/page.tsx"] }),
    ).toBe(true);
    write("bun.lock", '{"workspaces":{},"packages":{}}');
    expect(
      requiresLandingBuild({ root, changed: ["apps/web/src/page.tsx"] }),
    ).toBe(true);
  });
  expect(
    requiresPackageChecks({
      root: "/missing-checkout",
      changed: ["docs/guide.md"],
    }),
  ).toBe(true);
  expect(
    requiresLandingBuild({
      root: "/missing-checkout",
      changed: ["apps/web/src/page.tsx"],
    }),
  ).toBe(true);
});

test("split path joins and indirect directory readers retain their markdown subtrees", () => {
  repository((root, write) => {
    expect(
      requiresPackageChecks({ root, changed: ["docs/contracts/planted.md"] }),
    ).toBe(false);
    write(
      "scripts/join.test.ts",
      'import { readFileSync } from "node:fs"; const root = process.cwd(); const source = readFileSync(path.join(root, "docs/contracts", "planted.md"));',
    );
    expect(
      markdownChecks({ root, changed: ["docs/contracts/planted.md"] }),
    ).toEqual([["bun", "test", "scripts/join.test.ts"]]);
    write(
      "scripts/dir.test.ts",
      'import { readdirSync } from "node:fs"; const directory = "docs/records"; readdirSync(directory);',
    );
    expect(markdownChecks({ root, changed: ["docs/records/new.md"] })).toEqual([
      ["bun", "test", "scripts/dir.test.ts"],
    ]);
    expect(requiresPackageChecks({ root, changed: ["docs/unread.md"] })).toBe(
      false,
    );
  });
});

test("direct markdown imports retain package checks", () => {
  repository((root, write) => {
    expect(requiresPackageChecks({ root, changed: ["docs/imported.md"] })).toBe(
      false,
    );
    write(
      "scripts/import-reader.ts",
      'import text from "../docs/imported.md" with { type: "text" };',
    );
    expect(requiresPackageChecks({ root, changed: ["docs/imported.md"] })).toBe(
      true,
    );
  });
});

test("a Markdown fixture imported as module content retains package jobs", () => {
  repository((root, write) => {
    write(
      "apps/example/src/reader.ts",
      'import text from "./fixtures/input.md" with { type: "text" };',
    );
    expect(
      requiresPackageChecks({
        root,
        changed: ["apps/example/src/fixtures/input.md"],
      }),
    ).toBe(true);
    expect(
      requiresPackageChecks({ root, changed: ["apps/example/README.md"] }),
    ).toBe(false);
  });
});

test("content loader globs use their declared workspace base", () => {
  repository((root, write) => {
    write(
      "apps/example/src/content.config.ts",
      'import { glob } from "astro/loaders"; glob({ pattern: "**/*.md", base: "./src/content/blog" });',
    );
    expect(
      requiresPackageChecks({
        root,
        changed: ["notes/unconsumed.md", ".changeset/unconsumed.md"],
      }),
    ).toBe(false);
    expect(
      requiresPackageChecks({
        root,
        changed: ["apps/example/src/content/blog/new.md"],
      }),
    ).toBe(true);
  });
});

test("repository readers preserve consumed documentation without swallowing unrelated markdown", () => {
  const unconsumed = path.posix.join(
    "notes",
    `${["scope", "smoke"].join("-")}.md`,
  );
  expect(requiresPackageChecks({ changed: [unconsumed] })).toBe(false);
  expect(markdownChecks({ changed: [unconsumed] })).toContainEqual([
    "bun",
    "test",
    "scripts/capability-catalog-readers.test.ts",
  ]);
  expect(markdownChecks({ changed: ["docs/guide.md"] })).toContainEqual([
    "bun",
    "test",
    "scripts/capability-catalog-readers.test.ts",
  ]);
}, 30_000);

test("loader wildcard bases stay tied to their calls", () => {
  repository((root, write) => {
    write(
      "scripts/content.ts",
      'import { glob } from "astro/loaders"; glob({ pattern: "**/*.md", base: "notes/consumed" }); const other = { base: "elsewhere" };',
    );
    expect(
      requiresPackageChecks({ root, changed: ["notes/consumed/new.md"] }),
    ).toBe(true);
    expect(
      requiresPackageChecks({ root, changed: ["notes/unconsumed/new.md"] }),
    ).toBe(false);
    write(
      "scripts/content.ts",
      'import { glob } from "astro/loaders"; glob({ pattern: "**/*.md", base: "notes/consumed" }); glob({ pattern: "**/*.md" });',
    );
    expect(
      requiresPackageChecks({ root, changed: ["notes/unconsumed/new.md"] }),
    ).toBe(true);
  });
});

test("an unknown Astro glob identifies the reader whose declaration needs repair", () => {
  repository((root, write) => {
    const reader = "scripts/unknown-content-reader.ts";
    write(
      reader,
      'import { glob } from "astro/loaders"; glob({ pattern: getPattern(), base: "notes/consumed" });',
    );
    const diagnostic = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(
        requiresPackageChecks({ root, changed: ["notes/unread.md"] }),
      ).toBe(true);
      expect(diagnostic).toHaveBeenCalledWith(
        "Package scope unavailable; running package checks",
        expect.objectContaining({
          name: "MarkdownReaderDeclarationError",
          message: `${reader}: Astro glob must declare a literal Markdown pattern and base`,
        }),
      );
    } finally {
      diagnostic.mockRestore();
    }
  });
});

test("scope selectors run before dependency installation", () => {
  expect(
    importProblems({
      root: path.resolve(import.meta.dir, ".."),
      entries: ["scripts/ci-package-scope.ts"],
    }),
  ).toEqual([]);
});

test("loader option expressions retain the broad pattern", () => {
  repository((root, write) => {
    for (const options of [
      '{ base: "notes/consumed", pattern: "**/*.md" }',
      '{ pattern: "**/*.md", base: "notes/consumed", ...overrides }',
      '{ pattern: "**/*.md", base: getBase("notes/consumed") }',
      '{ pattern: "**/*.md", base: "notes/consumed" }, extra',
    ]) {
      write(
        "scripts/content.ts",
        `import { glob } from "astro/loaders"; glob(${options});`,
      );
      expect(
        requiresPackageChecks({ root, changed: ["notes/consumed/new.md"] }),
      ).toBe(true);
      expect(
        requiresPackageChecks({ root, changed: ["notes/unconsumed/new.md"] }),
      ).toBe(!options.startsWith("{ base:"));
    }
  });
});

test("dynamic and aliased content loaders retain Markdown checks", () => {
  repository((root, write) => {
    for (const source of [
      `import { glob } from "astro/loaders"; glob({ pattern: \`\${prefix}/*.md\`, base: "notes/consumed" });`,
      'import { glob as load } from "astro/loaders"; load({ pattern: "**/*.md", base: "notes/consumed" });',
    ]) {
      write("scripts/content.ts", source);
      expect(requiresPackageChecks({ root, changed: ["notes/new.md"] })).toBe(
        true,
      );
    }
    write(
      "turbo.json",
      JSON.stringify({ tasks: { "@stll/example#test": { inputs: [42] } } }),
    );
    expect(requiresPackageChecks({ root, changed: ["notes/new.md"] })).toBe(
      true,
    );
  });
});

test("fixture source containing content loader text does not declare a loader import", () => {
  repository((root, write) => {
    write(
      "scripts/fixture.test.ts",
      `import { readFileSync } from "node:fs"; const source = 'import { glob } from "astro/loaders"; glob({ pattern: "**/*.md" });';`,
    );
    expect(requiresPackageChecks({ root, changed: ["notes/new.md"] })).toBe(
      false,
    );
  });
});

test("loader patterns with directory prefixes resolve under their declared base", () => {
  repository((root, write) => {
    for (const pattern of [
      "articles/**/*.md",
      "articles/**/*.{md,mdx}",
      "articles/**",
    ]) {
      write(
        "scripts/content.ts",
        `import {glob} from "astro/loaders"; glob({pattern:"${pattern}",base:"notes/consumed"});`,
      );
      expect(
        requiresPackageChecks({
          root,
          changed: ["notes/consumed/articles/new.md"],
        }),
      ).toBe(true);
      expect(
        requiresPackageChecks({ root, changed: ["articles/new.md"] }),
      ).toBe(false);
    }
  });
});

test("unrelated Markdown options cannot certify a computed loader pattern", () => {
  repository((root, write) => {
    write(
      "scripts/content.ts",
      `import {glob} from "astro/loaders"; glob({pattern:\`\${prefix}/*.md\`,base:"notes/consumed",ignore:"README.md"});`,
    );
    expect(
      requiresPackageChecks({ root, changed: ["notes/consumed/new.md"] }),
    ).toBe(true);
  });
});

test("named computed readers remain fail-closed without a Markdown literal in the read", () => {
  repository((root, write) => {
    const reader = "scripts/named-computed-reader.ts";
    write(
      reader,
      `import { readFileSync } from "node:fs";
    export const CI_MARKDOWN_READER_INPUTS = ["docs/changelog/*.md"];
    function readDoc(name) { return readFileSync(name, "utf8"); }
    readDoc(process.argv[2]);`,
    );
    expect(markdownReaders(root).find(({ file }) => file === reader)).toEqual({
      file: reader,
      inputs: ["docs/changelog/*.md"],
      kind: "unresolved",
    });
    expect(
      requiresPackageChecks({ root, changed: ["docs/changelog/v1.2.3.md"] }),
    ).toBe(true);
    expect(requiresPackageChecks({ root, changed: ["README.md"] })).toBe(false);
  });
});

test("a named computed Markdown check joins the docs job without package checks", () => {
  repository((root, write) => {
    const reader = "packages/example/check-docs.ts";
    write(
      reader,
      `import { readFileSync } from "node:fs";
      export const CI_MARKDOWN_READER_INPUTS = ["apps/**/*.md"];
      export const CI_MARKDOWN_READER_COMMAND = "bun packages/example/check-docs.ts";
      function check(name) { return readFileSync(name); }
      check(process.argv[2]);`,
    );
    const changed = ["apps/desktop/README.md"];
    expect(markdownChecks({ root, changed })).toEqual([["bun", reader]]);
    expect(requiresPackageChecks({ root, changed })).toBe(false);
  });
});

test("an explicit empty Markdown declaration certifies dynamic non-Markdown reads without hiding known inputs", () => {
  for (const declaration of [
    "",
    "export const CI_MARKDOWN_READER_INPUTS_OWNER = [];",
  ]) {
    repository((root, write) => {
      const reader = "scripts/source-reader.ts";
      write(
        reader,
        `import { readFileSync } from "node:fs";
        ${declaration}
        const metadata = { inputs: ["README.md"] };
        function source(options) { return readFileSync(options.path); }
        source({ path: process.argv[2], metadata });`,
      );
      if (declaration === "") {
        expect(() => markdownReaders(root)).toThrow(
          `${reader}: Markdown read has an unresolved path expression`,
        );
        return;
      }
      expect(markdownReaders(root)).toContainEqual({
        file: reader,
        inputs: [],
        kind: "unresolved",
      });
      expect(requiresPackageChecks({ root, changed: ["README.md"] })).toBe(
        false,
      );
      write(
        reader,
        `import { readFileSync } from "node:fs";
        ${declaration}
        readFileSync("README.md");`,
      );
      expect(
        markdownReaders(root).find(({ file }) => file === reader)?.inputs,
      ).toEqual(["README.md"]);
      expect(requiresPackageChecks({ root, changed: ["README.md"] })).toBe(
        true,
      );
    });
  }
});

test("named Markdown commands require nonempty inputs under the census naming convention", () => {
  for (const declaration of [
    "",
    "export const CI_MARKDOWN_READER_INPUTS = [];",
  ]) {
    repository((root, write) => {
      const reader = "scripts/undeclared-reader.ts";
      write(
        reader,
        `import { readFileSync } from "node:fs";
        ${declaration}
        export const CI_MARKDOWN_READER_COMMAND = "bun ${reader}";
        readFileSync("README.md");`,
      );
      expect(() => markdownReaders(root)).toThrow(
        `${reader}: Markdown reader command must run its declared owner directly`,
      );
    });
  }
  repository((root, write) => {
    const reader = "scripts/owned-reader.ts";
    write(
      reader,
      `import { readFileSync } from "node:fs";
      export const CI_MARKDOWN_READER_INPUTS_OWNER = ["README.md"];
      export const CI_MARKDOWN_READER_COMMAND = "bun ${reader}";
      readFileSync("README.md");`,
    );
    expect(markdownChecks({ root, changed: ["README.md"] })).toEqual([
      ["bun", reader],
    ]);
  });
});

test("named Markdown checks cannot hide a different owner or computed command", () => {
  for (const command of [
    '"bun scripts/other.ts"',
    '"bun packages/example/check-docs.ts" + suffix',
    '"bun packages/example/check-docs.ts && bun scripts/other.ts"',
  ]) {
    repository((root, write) => {
      const reader = "packages/example/check-docs.ts";
      write(
        reader,
        `import { readFileSync } from "node:fs";
        export const CI_MARKDOWN_READER_INPUTS = ["README.md"];
        export const CI_MARKDOWN_READER_COMMAND = ${command};
        readFileSync(process.argv[2]);`,
      );
      expect(() => markdownReaders(root)).toThrow(
        `${reader}: Markdown reader command`,
      );
    });
  }
});

test("every tracked named Markdown input declaration enters the reader census", () => {
  const root = path.resolve(import.meta.dir, "..");
  // A declaration name survives masking verbatim, so only tracked files that
  // contain it can declare one; the rest need not be read and masked.
  const tracked = Bun.spawnSync(
    [
      "git",
      "grep",
      "-l",
      "-z",
      "-F",
      "CI_MARKDOWN_READER_INPUTS",
      "--",
      "scripts",
      "apps",
      "packages",
    ],
    { maxBuffer: 2 ** 30, cwd: root, stdout: "pipe", stderr: "pipe" },
  );
  expect(tracked.exitCode).toBe(0);
  const files = tracked.stdout
    .toString()
    .split("\0")
    .filter((file) =>
      /^(?:scripts|apps|packages)\/.+\.[cm]?[jt]sx?$/u.test(file),
    );
  const declared = files.filter(
    (file) =>
      markdownReaderInputNames(
        maskSourceNonCode(readFileSync(path.join(root, file), "utf-8")),
      ).length > 0,
  );
  expect(declared.length).toBeGreaterThan(0);
  const readers = new Set(markdownReaders().map(({ file }) => file));
  for (const file of declared) {
    expect(readers.has(file), file).toBe(true);
  }
}, 30_000);
const desktopLock = () => ({
  workspaces: {
    "apps/desktop": {
      name: "@stll/desktop",
      dependencies: { "@stll/ui": "workspace:*" },
    },
    "packages/ui": {
      name: "@stll/ui",
      devDependencies: { "@stll/base": "workspace:*" },
    },
    "packages/base": { name: "@stll/base" },
    "packages/unrelated": { name: "@stll/unrelated" },
  },
  packages: {
    "@stll/ui": ["@stll/ui@workspace:packages/ui"],
    "@stll/base": ["@stll/base@workspace:packages/base"],
    "@stll/unrelated": ["@stll/unrelated@workspace:packages/unrelated"],
  },
});
const desktopRepository = (
  run: (root: string, write: (file: string, text: string) => void) => void,
) =>
  repository((root, write) => {
    write("bun.lock", JSON.stringify(desktopLock()));
    write(
      "turbo.json",
      JSON.stringify({
        tasks: {
          "@stll/desktop#test:browser": {
            inputs: ["$TURBO_DEFAULT$", "$TURBO_ROOT$/fixtures/browser/**"],
          },
        },
      }),
    );
    run(root, write);
  });

test("desktop browser scope excludes ordinary Markdown and retains real module readers", () => {
  desktopRepository((root, write) => {
    write(
      "scripts/fixture-reader.test.ts",
      `import { readFileSync } from "node:fs";
      readFileSync("apps/desktop/fixture.md");`,
    );
    write(
      "turbo.json",
      JSON.stringify({
        tasks: {
          "@stll/desktop#test:browser": { inputs: ["$TURBO_DEFAULT$"] },
          "@stll/example#test": {
            inputs: ["$TURBO_ROOT$/apps/desktop/fixture.md"],
          },
        },
      }),
    );
    expect(
      requiresDesktopBrowser({ root, changed: ["apps/desktop/README.md"] }),
    ).toBe(false);
    expect(
      requiresDesktopBrowser({
        root,
        changed: ["apps/api/src/a.ts", "apps/desktop/README.md"],
      }),
    ).toBe(false);
    expect(
      requiresDesktopBrowser({ root, changed: ["apps/desktop/fixture.md"] }),
    ).toBe(true);
    expect(
      requiresDesktopBrowser({
        root,
        changed: ["apps/desktop/src/a.ts", "apps/desktop/README.md"],
      }),
    ).toBe(true);
  });
});

test("desktop browser scope follows transitive workspace dependencies, declared browser inputs and global inputs", () => {
  desktopRepository((root) => {
    for (const file of [
      "apps/desktop/src/new.unknown",
      "apps/desktop/tests/browser/new.playwright.spec.ts",
      "packages/ui/src/new.ts",
      "packages/base/src/transitive.ts",
      "fixtures/browser/deleted.html",
      ".github/workflows/ci.yml",
      "bun.lock",
      "package.json",
      "patches/new.patch",
    ]) {
      expect(requiresDesktopBrowser({ root, changed: [file] }), file).toBe(
        true,
      );
    }
    for (const changed of [
      [],
      ["docs/guide.md"],
      ["apps/web/src/unrelated.ts"],
      ["packages/unrelated/src/new.ts"],
    ]) {
      expect(
        requiresDesktopBrowser({ root, changed }),
        JSON.stringify(changed),
      ).toBe(false);
    }
  });
});

test("a planted unclassified desktop file selects desktop browsers without changing the selector", () => {
  desktopRepository((root, write) => {
    expect(requiresDesktopBrowser({ root, changed: ["docs/guide.md"] })).toBe(
      false,
    );
    const planted = "apps/desktop/new-subsystem/planted.unclassified";
    write(planted, "new desktop input");
    expect(requiresDesktopBrowser({ root, changed: [planted] })).toBe(true);
  });
});

test("desktop browser scope fails closed on missing or malformed graph and input declarations", () => {
  for (const [file, contents] of [
    ["bun.lock", "{"],
    ["bun.lock", JSON.stringify({ workspaces: {}, packages: {} })],
    ["turbo.json", JSON.stringify({ tasks: {} })],
    [
      "turbo.json",
      JSON.stringify({
        tasks: { "@stll/desktop#test:browser": { inputs: [4] } },
      }),
    ],
  ]) {
    desktopRepository((root, write) => {
      expect(requiresDesktopBrowser({ root, changed: ["docs/guide.md"] })).toBe(
        false,
      );
      if (file === undefined || contents === undefined) {
        throw new TypeError("Missing desktop scope mutation");
      }
      write(file, contents);
      expect(requiresDesktopBrowser({ root, changed: ["docs/guide.md"] })).toBe(
        true,
      );
    });
  }
  desktopRepository((root, write) => {
    const lock = desktopLock();
    const { "@stll/base": removed, ...packages } = lock.packages;
    expect(removed).toBeDefined();
    write("bun.lock", JSON.stringify({ ...lock, packages }));
    expect(requiresDesktopBrowser({ root, changed: ["docs/guide.md"] })).toBe(
      true,
    );
  });
});

test("package release notes leave package and desktop checks to source inputs", () => {
  const changed = ["packages/ui/CHANGELOG.md"];
  expect(requiresPackageChecks({ changed })).toBe(false);
  expect(requiresDesktopBrowser({ changed })).toBe(false);
  expect(requiresLandingBuild({ changed })).toBe(false);
  expect(markdownChecks({ changed })).toContainEqual([
    "bun",
    "scripts/prepare-maintenance-release.ts",
    "--check-inputs",
  ]);
});

test("site release notes feed the landing build without desktop browsers", () => {
  const changed = ["docs/changelog/vX.md"];
  expect(requiresPackageChecks({ changed })).toBe(true);
  expect(requiresLandingBuild({ changed })).toBe(true);
  expect(requiresDesktopBrowser({ changed })).toBe(false);
});

test("directory declarations narrow listings but retain literal reads and globs", () => {
  repository((root, write) => {
    const reader = "scripts/discover.ts";
    write(
      reader,
      `import { readdirSync, readFileSync } from "node:fs";
      export const CI_MARKDOWN_READER_INPUTS_READDIR_DISCOVER = [];
      readdirSync("packages");
      readFileSync("packages/example/README.md");
      new Bun.Glob("packages/*/notes/*.md");`,
    );
    expect(markdownReaders(root)).toContainEqual({
      file: reader,
      kind: "unresolved",
      inputs: ["packages/example/README.md", "packages/*/notes/*.md"],
    });
  });
});

test("directory declarations cannot cover dynamic Markdown reads", () => {
  repository((root, write) => {
    write(
      "scripts/discover.ts",
      `import { readdirSync, readFileSync } from "node:fs";
      import path from "node:path";
      export const CI_MARKDOWN_READER_INPUTS_READDIR_X = [];
      for (const pkg of readdirSync("packages")) {
        readFileSync(path.join("packages", pkg, "CHANGELOG.md"));
      }`,
    );
    expect(() => markdownReaders(root)).toThrow("unresolved path expression");
  });
});

test("directory declarations cannot cover an unresolved Markdown glob cwd", () => {
  repository((root, write) => {
    write(
      "scripts/discover.ts",
      `export const CI_MARKDOWN_READER_INPUTS_READDIR_X = ["docs/*.md"];
      function scan(cwd: string) {
        return new Bun.Glob("**/*.md").scanSync({ cwd });
      }`,
    );
    expect(() => markdownReaders(root)).toThrow("unresolved cwd");
  });
});

test("multiple directory declarations in one reader are ambiguous", () => {
  repository((root, write) => {
    write(
      "scripts/discover.ts",
      `import { readdirSync } from "node:fs";
      export const CI_MARKDOWN_READER_INPUTS_READDIR_X = [];
      export const CI_MARKDOWN_READER_INPUTS_READDIR_Y = [];
      readdirSync("packages");`,
    );
    expect(() => markdownReaders(root)).toThrow(
      "only one CI_MARKDOWN_READER_INPUTS_READDIR_",
    );
  });
});

test("general declarations still cover reads alongside directory declarations", () => {
  repository((root, write) => {
    const reader = "scripts/discover.ts";
    write(
      reader,
      `import { readdirSync, readFileSync } from "node:fs";
      import path from "node:path";
      export const CI_MARKDOWN_READER_INPUTS_READDIR_X = [];
      export const CI_MARKDOWN_READER_INPUTS_X = ["packages/*/CHANGELOG.md"];
      for (const pkg of readdirSync("packages")) {
        readFileSync(path.join("packages", pkg, "CHANGELOG.md"));
      }`,
    );
    expect(markdownReaders(root)).toContainEqual({
      file: reader,
      kind: "unresolved",
      inputs: ["packages/*/CHANGELOG.md"],
    });
  });
});

import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  checkDesktopRustInputs,
  checkDesktopRustWorkflow,
  extractIncludeMacroCalls,
  packageScriptCall,
  resolveEmbedPath,
} from "./check-desktop-rust-inputs.ts";
import {
  DESKTOP_RUST_MANIFEST_FIELDS,
  DESKTOP_RUST_PACKAGES,
  DESKTOP_RUST_WORKSPACES,
  desktopRustRequired,
} from "./ci-plan-scope.ts";

// A fixture repository installs no packages.
const FIXTURE_PLANNER = {
  manifestFields: DESKTOP_RUST_MANIFEST_FIELDS,
  packages: [],
  workspaces: {},
  selects: desktopRustRequired,
};

const SMOKE_SERVER =
  "apps/api/scripts/desktop-registry-transport-smoke-server.ts";

/** A repository whose desktop transport smoke server runs the given source. */
const smokeRoot = (
  server: readonly string[],
  extraFiles: Record<string, string>,
) =>
  createRoot({
    extraFiles: {
      "scripts/ci/smoke-desktop-transport.sh": `bun ${SMOKE_SERVER}\n`,
      [SMOKE_SERVER]: [...server, ""].join("\n"),
      ...extraFiles,
    },
    nativeTestInputs: ["src-tauri/**"],
    rustFiles: { "src/lib.rs": "pub fn f() {}\n" },
    rustSteps: ["- run: bash scripts/ci/smoke-desktop-transport.sh"],
  });

/** An installed package directory that exports `value`. */
const installed = (directory: string, name: string) => ({
  [`${directory}/package.json`]: JSON.stringify({ name, main: "index.js" }),
  [`${directory}/index.js`]: "export const value = 1;\n",
});

/** A bun.lock with the given package entries and the fixture workspaces. */
const fixtureLock = (packages: Record<string, readonly unknown[]>) =>
  JSON.stringify({
    lockfileVersion: 1,
    workspaces: {
      "": { name: "fixture-root" },
      "apps/api": { name: "@stll/api" },
      "packages/probe": { name: "@fixture/probe" },
    },
    packages: {
      "@stll/api": ["@stll/api@workspace:apps/api"],
      "@fixture/probe": ["@fixture/probe@workspace:packages/probe"],
      ...packages,
    },
  });

/** Links a fixture package directory into node_modules under a name. */
const link = (root: string, name: string, target: string) => {
  const linkPath = path.join(root, "node_modules", name);
  mkdirSync(path.dirname(linkPath), { recursive: true });
  symlinkSync(path.join(root, target), linkPath);
};

const withoutProbeReach = (errors: readonly string[]) =>
  errors.filter((error) => !error.includes('reaches "packages/probe/'));

const selectsExcept = (excluded: string) => (files: readonly string[]) =>
  desktopRustRequired(files.filter((file) => file !== excluded));

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) {
    rmSync(root, { force: true, recursive: true });
  }
});

const write = (root: string, file: string, contents: string) => {
  const target = path.join(root, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, contents);
};

type Fixture = {
  readonly nativeTestInputs: readonly string[];
  readonly rustFiles: Record<string, string>;
  readonly extraFiles?: Record<string, string>;
  /** Leave the crate's toolchain file out of the task inputs. */
  readonly omitToolchainInput?: boolean;
  /** The gated job's steps, as ci.yml step lines. */
  readonly rustSteps?: readonly string[];
};

const SETUP_BUN_STEP = [
  "- uses: oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6",
  "  with:",
  '    bun-version-file: "package.json"',
];

const gatedWorkflow = (steps: readonly string[]) =>
  [
    "jobs:",
    "  desktop-rust-tests:",
    "    if: needs.ci-plan.outputs.desktop_rust_checks_required == 'true'",
    "    steps:",
    ...[...SETUP_BUN_STEP, ...steps].map((step) => `      ${step}`),
    "",
  ].join("\n");

/** A miniature repository: one crate directory and a turbo.json task. */
const createRoot = ({
  extraFiles,
  nativeTestInputs,
  omitToolchainInput = false,
  rustFiles,
  rustSteps = [
    "- run: cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml",
  ],
}: Fixture): string => {
  const root = mkdtempSync(path.join(tmpdir(), "stella-desktop-rust-inputs-"));
  roots.push(root);

  write(
    root,
    "turbo.json",
    JSON.stringify({
      tasks: {
        "@stll/desktop#test:native": {
          inputs: omitToolchainInput
            ? nativeTestInputs
            : ["rust-toolchain.toml", ...nativeTestInputs],
        },
      },
    }),
  );
  for (const [file, contents] of Object.entries(rustFiles)) {
    write(root, `apps/desktop/src-tauri/${file}`, contents);
  }
  write(root, ".github/workflows/ci.yml", gatedWorkflow(rustSteps));
  for (const [file, contents] of Object.entries(extraFiles ?? {})) {
    write(root, file, contents);
  }
  return root;
};

describe("extractIncludeMacroCalls", () => {
  test("extracts a literal on the line after the opening paren", () => {
    const calls = extractIncludeMacroCalls(
      'const X: &str = include_str!(\n  "../../fixtures/thing.json"\n);\n',
    );

    expect(calls).toEqual([
      {
        kind: "literal",
        line: 1,
        literal: "../../fixtures/thing.json",
        macro: "include_str!",
      },
    ]);
  });

  test("extracts a literal on the same line, for both macros", () => {
    const calls = extractIncludeMacroCalls(
      'const A: &str = include_str!("a.json");\n' +
        'const B: &[u8] = include_bytes!("b.bin");\n',
    );

    expect(calls).toEqual([
      { kind: "literal", line: 1, literal: "a.json", macro: "include_str!" },
      { kind: "literal", line: 2, literal: "b.bin", macro: "include_bytes!" },
    ]);
  });

  test("reports a non-literal argument instead of skipping it", () => {
    const calls = extractIncludeMacroCalls(
      'const X: &str = include_str!(concat!("a", "b"));\n',
    );

    expect(calls).toEqual([
      { kind: "non-literal", line: 1, macro: "include_str!" },
    ]);
  });

  test("does not mistake a quote char literal for a string opening", () => {
    // `'"'` used to desync the scanner: everything after it was read as one
    // unterminated string, hiding the real include_str! call that follows.
    const calls = extractIncludeMacroCalls(
      'let quote = \'"\';\nconst X: &str = include_str!("a.json");\n',
    );

    expect(calls).toEqual([
      { kind: "literal", line: 2, literal: "a.json", macro: "include_str!" },
    ]);
  });

  test("ignores a macro name mentioned only in a comment", () => {
    const calls = extractIncludeMacroCalls(
      "// embedded with `include_str!` (path relative to this file)\n" +
        'const X: &str = include_str!("a.json");\n',
    );

    expect(calls).toEqual([
      { kind: "literal", line: 2, literal: "a.json", macro: "include_str!" },
    ]);
  });
});

describe("resolveEmbedPath", () => {
  test("resolves relative to the including file's directory", () => {
    expect(
      resolveEmbedPath(
        "apps/desktop/src-tauri/src/i18n.rs",
        "../../src/i18n/langs/en.json",
      ),
    ).toBe("apps/desktop/src/i18n/langs/en.json");
  });
});

describe("checkDesktopRustInputs", () => {
  test("passes when every embed is covered, matched, and selected", () => {
    const root = createRoot({
      extraFiles: { "apps/desktop/fixtures/thing.json": "{}\n" },
      nativeTestInputs: ["src-tauri/**", "fixtures/**"],
      rustFiles: {
        "src/lib.rs":
          'const X: &str = include_str!("../../fixtures/thing.json");\n',
      },
    });

    expect(checkDesktopRustInputs(root, FIXTURE_PLANNER)).toEqual([]);
  });

  test("reports a toolchain file no input covers", () => {
    const root = createRoot({
      nativeTestInputs: ["src-tauri/**"],
      omitToolchainInput: true,
      rustFiles: { "src/lib.rs": "pub fn f() {}\n" },
    });

    const errors = checkDesktopRustInputs(root, FIXTURE_PLANNER);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("apps/desktop/rust-toolchain.toml");
  });

  test("reports an embed no input covers", () => {
    const root = createRoot({
      extraFiles: { "apps/desktop/fixtures/thing.json": "{}\n" },
      nativeTestInputs: ["src-tauri/**"],
      rustFiles: {
        "src/lib.rs":
          'const X: &str = include_str!("../../fixtures/thing.json");\n',
      },
    });
    const errors = checkDesktopRustInputs(root, FIXTURE_PLANNER);

    expect(errors).toHaveLength(1);
    expect(errors.at(0)).toContain(
      'embeds "apps/desktop/fixtures/thing.json" from outside the crate, which no @stll/desktop#test:native input covers',
    );
  });

  test("reports an embed the CI planner does not select", () => {
    const root = createRoot({
      extraFiles: { "apps/desktop/docs/unselected.md": "text\n" },
      nativeTestInputs: ["src-tauri/**", "docs/unselected.md"],
      rustFiles: {
        "src/lib.rs":
          'const X: &str = include_str!("../../docs/unselected.md");\n',
      },
    });
    const errors = checkDesktopRustInputs(root, FIXTURE_PLANNER);

    expect(errors).toHaveLength(1);
    expect(errors.at(0)).toContain(
      'scripts/ci-plan-scope.ts does not select the desktop Rust jobs for "apps/desktop/docs/unselected.md"',
    );
  });

  test("reports an input no embed falls under any more", () => {
    const root = createRoot({
      nativeTestInputs: ["src-tauri/**", "fixtures/**"],
      rustFiles: { "src/lib.rs": "pub fn noop() {}\n" },
    });
    const errors = checkDesktopRustInputs(root, FIXTURE_PLANNER);

    expect(errors).toHaveLength(1);
    expect(errors.at(0)).toContain(
      'declares "fixtures/**", which no include_str!/include_bytes! embed falls under any more',
    );
  });

  test("never flags src-tauri/** itself as stale", () => {
    const root = createRoot({
      nativeTestInputs: ["src-tauri/**"],
      rustFiles: { "src/lib.rs": "pub fn noop() {}\n" },
    });

    expect(checkDesktopRustInputs(root, FIXTURE_PLANNER)).toEqual([]);
  });

  test("reports a non-literal macro argument", () => {
    const root = createRoot({
      nativeTestInputs: ["src-tauri/**"],
      rustFiles: {
        "src/lib.rs": 'const X: &str = include_str!(concat!("a", "b"));\n',
      },
    });
    const errors = checkDesktopRustInputs(root, FIXTURE_PLANNER);

    expect(errors).toHaveLength(1);
    expect(errors.at(0)).toContain(
      "argument that is not a plain string literal",
    );
  });

  test.each([
    ["bun run", "bun run env:check"],
    ["the bun shorthand", "bun --silent lint"],
    ["an install that runs lifecycle scripts", "bun install --frozen-lockfile"],
    ["npm", "npm run lint"],
    ["npx", "npx oxlint"],
    ["yarn", "yarn lint"],
    ["pnpm", "pnpm run lint"],
    ["node --run", "node --run lint"],
    ["make", "make check"],
    ["a runner behind a wrapper", "bash scripts/retry.sh npm run lint"],
    ["a later command", "cargo test && bun run lint"],
  ])(
    "reports a gated step that runs a package script through %s",
    (_label, run) => {
      const root = createRoot({
        nativeTestInputs: ["src-tauri/**"],
        rustFiles: { "src/lib.rs": "pub fn f() {}\n" },
        rustSteps: [`- run: ${run}`],
      });
      const errors = checkDesktopRustWorkflow(root, FIXTURE_PLANNER);

      expect(errors).toHaveLength(1);
      expect(errors.at(0)).toContain("runs a package script");
      expect(errors.at(0)).toContain(
        "call the file by path and add it to DESKTOP_RUST_INPUTS",
      );
    },
  );

  test.each([
    ["a file by path", "bun --no-env-file scripts/env-dependency-readers.ts"],
    ["a Bun builtin", "bun test apps/desktop"],
    ["an install without scripts", "bun install --ignore-scripts"],
    ["evaluated code", "bun -e 'console.log(1)'"],
  ])("accepts a gated step that runs %s", (_label, run) => {
    expect(packageScriptCall(run)).toBeUndefined();
  });

  test("reports a gated step path or local action the planner does not select", () => {
    const root = createRoot({
      extraFiles: {
        "scripts/ci/unlisted.sh": "cargo test\n",
        ".github/actions/unlisted/action.yml": "runs:\n  using: composite\n",
      },
      nativeTestInputs: ["src-tauri/**"],
      rustFiles: { "src/lib.rs": "pub fn f() {}\n" },
      rustSteps: [
        "- uses: ./.github/actions/unlisted",
        "- run: bash scripts/ci/unlisted.sh",
        "- run: bash scripts/rust-source-mask.ts",
      ],
    });
    const errors = checkDesktopRustWorkflow(root, FIXTURE_PLANNER).toSorted();

    expect(errors).toHaveLength(2);
    expect(errors.at(0)).toContain(
      'reaches ".github/actions/unlisted/action.yml"',
    );
    expect(errors.at(1)).toContain('reaches "scripts/ci/unlisted.sh"');
    expect(errors.at(1)).toContain(
      "call the file by path and add it to DESKTOP_RUST_INPUTS",
    );
  });

  test("follows scripts, local actions and imports to every file they reach", () => {
    const root = createRoot({
      extraFiles: {
        ".github/actions/cargo-deny/action.yml": [
          "runs:",
          "  using: composite",
          "  steps:",
          "    - run: bash scripts/ci/from-action.sh",
          "      shell: bash",
          "",
        ].join("\n"),
        // Two listed scripts that call each other: the walk must end.
        "scripts/ci/smoke-desktop-transport.sh":
          "bash scripts/ci/vulkan-sdk.sh\nbun scripts/rust-source-mask.ts\n",
        "scripts/ci/vulkan-sdk.sh":
          "bash ./scripts/ci/smoke-desktop-transport.sh\nbash scripts/ci/from-shell.sh\n",
        "scripts/ci/from-action.sh": "true\n",
        "scripts/ci/from-shell.sh": "true\n",
        "scripts/rust-source-mask.ts":
          'import { helper } from "./from-import.ts";\nexport const mask = helper;\n',
        "scripts/from-import.ts": "export const helper = 1;\n",
      },
      nativeTestInputs: ["src-tauri/**"],
      rustFiles: { "src/lib.rs": "pub fn f() {}\n" },
      rustSteps: [
        "- uses: ./.github/actions/cargo-deny",
        "- run: bash scripts/ci/smoke-desktop-transport.sh",
      ],
    });
    const reached = checkDesktopRustWorkflow(root, FIXTURE_PLANNER)
      .map((error) => /reaches "([^"]+)"/u.exec(error)?.[1] ?? error)
      .toSorted();

    expect(reached).toEqual([
      "scripts/ci/from-action.sh",
      "scripts/ci/from-shell.sh",
      "scripts/from-import.ts",
    ]);
  });

  test.each([
    ["the github.workspace expression", `"\${{ github.workspace }}/`],
    ["$GITHUB_WORKSPACE", '"$GITHUB_WORKSPACE/'],
    ["the braced GITHUB_WORKSPACE", `\${GITHUB_WORKSPACE}/`],
  ])("resolves a path under %s against the checkout root", (_label, prefix) => {
    const root = createRoot({
      extraFiles: { "scripts/ci/unlisted.sh": "true\n" },
      nativeTestInputs: ["src-tauri/**"],
      rustFiles: { "src/lib.rs": "pub fn f() {}\n" },
      rustSteps: [`- run: bash ${prefix}scripts/ci/unlisted.sh`],
    });
    const errors = checkDesktopRustWorkflow(root, FIXTURE_PLANNER);

    expect(errors).toHaveLength(1);
    expect(errors.at(0)).toContain('reaches "scripts/ci/unlisted.sh"');
  });

  test("resolves a path under the action path against the action's directory", () => {
    const root = createRoot({
      extraFiles: {
        ".github/actions/probe/action.yml": [
          "runs:",
          "  using: composite",
          "  steps:",
          `    - run: bash "\${{ github.action_path }}/from-expression.sh"`,
          "      shell: bash",
          '    - run: bash "$GITHUB_ACTION_PATH/from-variable.sh"',
          "      shell: bash",
          "",
        ].join("\n"),
      },
      nativeTestInputs: ["src-tauri/**"],
      rustFiles: { "src/lib.rs": "pub fn f() {}\n" },
      rustSteps: ["- uses: ./.github/actions/probe"],
    });
    const reached = checkDesktopRustWorkflow(root, FIXTURE_PLANNER)
      .map((error) => /reaches "([^"]+)"/u.exec(error)?.[1] ?? error)
      .toSorted();

    expect(reached).toEqual([
      ".github/actions/probe/action.yml",
      ".github/actions/probe/from-expression.sh",
      ".github/actions/probe/from-variable.sh",
    ]);
  });

  test("matches paths under every top-level directory of the repository", () => {
    const root = createRoot({
      extraFiles: { "tools/run.sh": "true\n" },
      nativeTestInputs: ["src-tauri/**"],
      rustFiles: { "src/lib.rs": "pub fn f() {}\n" },
      rustSteps: ["- run: bash tools/run.sh"],
    });
    const errors = checkDesktopRustWorkflow(root, FIXTURE_PLANNER);

    expect(errors).toHaveLength(1);
    expect(errors.at(0)).toContain('reaches "tools/run.sh"');
  });

  test.each([
    ["a variable", '"$ROOT/apps/x.sh"'],
    ["a braced variable", `"\${ROOT}/apps/x.sh"`],
    ["an expression", `"\${{ env.ROOT }}/apps/x.sh"`],
    [
      "the action path outside an action",
      `"\${{ github.action_path }}/apps/x.sh"`,
    ],
  ])("reports a repository path behind %s", (_label, target) => {
    const root = createRoot({
      nativeTestInputs: ["src-tauri/**"],
      rustFiles: { "src/lib.rs": "pub fn f() {}\n" },
      rustSteps: [`- run: bash ${target}`],
    });
    const errors = checkDesktopRustWorkflow(root, FIXTURE_PLANNER);

    expect(errors).toHaveLength(1);
    expect(errors.at(0)).toContain("unknown path prefix");
    expect(errors.at(0)).toContain("write the path repo-relative");
  });

  test.each([
    ["a variable", `"$HERE/../x.sh"`],
    ["a braced variable", `"\${HERE}/../x.sh"`],
    ["an expression", `"\${{ env.HERE }}/../x.sh"`],
    ["a command substitution", `"$(dirname "$0")/../x.sh"`],
  ])("reports a path climbing out of %s", (_label, target) => {
    const root = createRoot({
      nativeTestInputs: ["src-tauri/**"],
      rustFiles: { "src/lib.rs": "pub fn f() {}\n" },
      rustSteps: [`- run: bash ${target}`],
    });
    const errors = checkDesktopRustWorkflow(root, FIXTURE_PLANNER);

    expect(errors).toHaveLength(1);
    expect(errors.at(0)).toContain("unknown path prefix");
    expect(errors.at(0)).toContain("write the path repo-relative");
  });

  test("resolves an action-path prefix that climbs out of the action", () => {
    const root = createRoot({
      extraFiles: {
        ".github/actions/cargo-deny/action.yml": [
          "runs:",
          "  using: composite",
          "  steps:",
          '    - run: bash "$GITHUB_ACTION_PATH/../../../scripts/ci/unlisted.sh"',
          "      shell: bash",
          "",
        ].join("\n"),
      },
      nativeTestInputs: ["src-tauri/**"],
      rustFiles: { "src/lib.rs": "pub fn f() {}\n" },
      rustSteps: ["- uses: ./.github/actions/cargo-deny"],
    });
    const errors = checkDesktopRustWorkflow(root, FIXTURE_PLANNER);

    expect(errors).toHaveLength(1);
    expect(errors.at(0)).toContain('reaches "scripts/ci/unlisted.sh"');
  });

  test("accepts a variable prefix before a path outside the repository", () => {
    const root = createRoot({
      nativeTestInputs: ["src-tauri/**"],
      rustFiles: { "src/lib.rs": "pub fn f() {}\n" },
      rustSteps: [
        `- run: mkdir -p "$RUNNER_TEMP/apps-cache" "\${HOME}/.cargo/bin"`,
      ],
    });

    expect(checkDesktopRustWorkflow(root, FIXTURE_PLANNER)).toEqual([]);
  });

  test.each([
    [
      "a step",
      ["- run: bash ./unlisted.sh", "  working-directory: scripts/ci"],
      {},
    ],
    [
      "an action step",
      ["- uses: ./.github/actions/cargo-deny"],
      {
        ".github/actions/cargo-deny/action.yml": [
          "runs:",
          "  using: composite",
          "  steps:",
          "    - run: bash ./install.sh",
          "      shell: bash",
          "      working-directory: scripts/ci",
          "",
        ].join("\n"),
      },
    ],
  ])(
    "reports %s that runs outside the checkout root",
    (_label, rustSteps, extraFiles: Record<string, string>) => {
      const root = createRoot({
        extraFiles,
        nativeTestInputs: ["src-tauri/**"],
        rustFiles: { "src/lib.rs": "pub fn f() {}\n" },
        rustSteps,
      });
      const errors = checkDesktopRustWorkflow(root, FIXTURE_PLANNER);

      expect(errors).toHaveLength(1);
      expect(errors.at(0)).toContain("run from the checkout root");
    },
  );

  test.each([
    ["the workflow", "defaults:\n  run:\n    working-directory: apps\n", ""],
    [
      "the job",
      "",
      "    defaults:\n      run:\n        working-directory: apps\n",
    ],
  ])(
    "reports a working directory %s defaults the gated jobs to",
    (_label, workflowDefaults, jobDefaults) => {
      const root = createRoot({
        nativeTestInputs: ["src-tauri/**"],
        rustFiles: { "src/lib.rs": "pub fn f() {}\n" },
      });
      write(
        root,
        ".github/workflows/ci.yml",
        `${workflowDefaults}${gatedWorkflow(["- run: cargo test"]).replace(
          "    steps:\n",
          () => `${jobDefaults}    steps:\n`,
        )}`,
      );
      const errors = checkDesktopRustWorkflow(root, FIXTURE_PLANNER);

      expect(errors).toHaveLength(1);
      expect(errors.at(0)).toContain("run from the checkout root");
    },
  );

  test("accepts a step that names the checkout root as its working directory", () => {
    const root = createRoot({
      nativeTestInputs: ["src-tauri/**"],
      rustFiles: { "src/lib.rs": "pub fn f() {}\n" },
      rustSteps: ["- run: cargo test", "  working-directory: ."],
    });

    expect(checkDesktopRustWorkflow(root, FIXTURE_PLANNER)).toEqual([]);
  });

  test.each([
    ["a step", ['- run: test "$(jq -r .name package.json)" = stella'], {}],
    [
      "a reached script",
      ["- run: bash scripts/ci/vulkan-sdk.sh"],
      { "scripts/ci/vulkan-sdk.sh": "jq -r .version package.json\n" },
    ],
  ])("reports package.json read by %s", (_label, rustSteps, extraFiles) => {
    const root = createRoot({
      extraFiles,
      nativeTestInputs: ["src-tauri/**"],
      rustFiles: { "src/lib.rs": "pub fn f() {}\n" },
      rustSteps,
    });
    const errors = checkDesktopRustWorkflow(root, FIXTURE_PLANNER);

    expect(errors).toHaveLength(1);
    expect(errors.at(0)).toContain("reads package.json");
  });

  test("follows imports into workspace packages and through the importer's path aliases", () => {
    const root = createRoot({
      extraFiles: {
        "package.json": JSON.stringify({ name: "fixture-root" }),
        "tsconfig.json": JSON.stringify({
          compilerOptions: { paths: { "@/api/*": ["./apps/api/src/*"] } },
        }),
        "scripts/rust-source-mask.ts": [
          'import { probe } from "@fixture/probe";',
          'import { thing } from "@/api/thing";',
          "export const mask = [probe, thing];",
          "",
        ].join("\n"),
        "packages/probe/package.json": JSON.stringify({
          name: "@fixture/probe",
          exports: { ".": "./src/index.ts" },
        }),
        "packages/probe/src/index.ts": "export const probe = 1;\n",
        "apps/api/src/thing.ts": "export const thing = 1;\n",
      },
      nativeTestInputs: ["src-tauri/**"],
      rustFiles: { "src/lib.rs": "pub fn f() {}\n" },
      rustSteps: ["- run: bun scripts/rust-source-mask.ts"],
    });
    mkdirSync(path.join(root, "node_modules/@fixture"), { recursive: true });
    symlinkSync(
      "../../packages/probe",
      path.join(root, "node_modules/@fixture/probe"),
    );
    const reached = checkDesktopRustWorkflow(root, {
      ...FIXTURE_PLANNER,
      workspaces: { ".": [], "packages/probe": ["."] },
    })
      .map((error) => /reaches "([^"]+)"/u.exec(error)?.[1] ?? error)
      .toSorted();

    expect(reached).toEqual([
      "apps/api/src/thing.ts",
      "packages/probe/src/index.ts",
    ]);
  });

  test("reports an import that does not resolve", () => {
    const root = createRoot({
      extraFiles: {
        "scripts/rust-source-mask.ts":
          'import { missing } from "@fixture/missing";\nexport const mask = missing;\n',
      },
      nativeTestInputs: ["src-tauri/**"],
      rustFiles: { "src/lib.rs": "pub fn f() {}\n" },
      rustSteps: ["- run: bun scripts/rust-source-mask.ts"],
    });
    const errors = checkDesktopRustWorkflow(root, FIXTURE_PLANNER);

    expect(errors).toHaveLength(1);
    expect(errors.at(0)).toContain('imports "@fixture/missing"');
  });

  test("holds the installed packages a gated job loads to those the planner compares", () => {
    const root = createRoot({
      extraFiles: {
        "apps/api/package.json": JSON.stringify({ name: "@stll/api" }),
        "scripts/ci/smoke-desktop-transport.sh": `bun ${SMOKE_SERVER}\n`,
        [SMOKE_SERVER]: [
          'import { listed } from "listed";',
          'import { scoped } from "@scope/listed";',
          "export const mask = [listed, scoped];",
          "",
        ].join("\n"),
        "node_modules/listed/package.json": JSON.stringify({
          name: "listed",
          main: "index.js",
        }),
        "node_modules/listed/index.js": "export const listed = 1;\n",
        "node_modules/@scope/listed/package.json": JSON.stringify({
          name: "@scope/listed",
          main: "index.js",
        }),
        "node_modules/@scope/listed/index.js": "export const scoped = 1;\n",
        "node_modules/unlisted/package.json": JSON.stringify({
          name: "unlisted",
          main: "index.js",
        }),
        "node_modules/unlisted/index.js": "export const unlisted = 1;\n",
        "bun.lock": fixtureLock({
          listed: ["listed@1.0.0", "", {}, "sha512-listed"],
          "@scope/listed": ["@scope/listed@1.0.0", "", {}, "sha512-scoped"],
          unlisted: ["unlisted@1.0.0", "", {}, "sha512-unlisted"],
        }),
      },
      nativeTestInputs: ["src-tauri/**"],
      rustFiles: { "src/lib.rs": "pub fn f() {}\n" },
      rustSteps: ["- run: bash scripts/ci/smoke-desktop-transport.sh"],
    });
    const planner = {
      ...FIXTURE_PLANNER,
      packages: ["@scope/listed", "listed"],
      workspaces: { "apps/api": [] },
    };

    expect(checkDesktopRustWorkflow(root, planner)).toEqual([]);

    write(
      root,
      SMOKE_SERVER,
      [
        'import { listed } from "listed";',
        'import { scoped } from "@scope/listed";',
        'import { unlisted } from "unlisted";',
        "export const mask = [listed, scoped, unlisted];",
        "",
      ].join("\n"),
    );
    const errors = checkDesktopRustWorkflow(root, planner);

    expect(errors).toHaveLength(1);
    expect(errors.at(0)).toContain('does not compare (["unlisted"])');
    expect(errors.at(0)).toContain(
      [
        "export const DESKTOP_RUST_PACKAGES = [",
        '  "@scope/listed",',
        '  "listed",',
        '  "unlisted",',
        "] as const;",
      ].join("\n"),
    );
    expect(
      checkDesktopRustWorkflow(root, {
        ...planner,
        packages: [...planner.packages, "unlisted", "stale"],
      }).at(0),
    ).toContain('no longer load (["stale"])');
  });

  test("holds the workspace packages a gated job loads to those the planner compares", () => {
    const root = createRoot({
      extraFiles: {
        "package.json": JSON.stringify({ name: "fixture-root" }),
        "apps/api/package.json": JSON.stringify({ name: "@stll/api" }),
        "scripts/ci/smoke-desktop-transport.sh": `bun ${SMOKE_SERVER}\n`,
        [SMOKE_SERVER]: [
          'import { probe } from "@fixture/probe";',
          'import { local } from "../src/http/status";',
          "export const server = [probe, local];",
          "",
        ].join("\n"),
        "apps/api/src/http/status.ts": "export const local = 1;\n",
        "packages/probe/package.json": JSON.stringify({
          name: "@fixture/probe",
          exports: { ".": "./src/index.ts", "./extra": "./src/extra.ts" },
        }),
        "packages/probe/src/index.ts": "export const probe = 1;\n",
        "packages/probe/src/extra.ts": "export const extra = 1;\n",
      },
      nativeTestInputs: ["src-tauri/**"],
      rustFiles: { "src/lib.rs": "pub fn f() {}\n" },
      rustSteps: ["- run: bash scripts/ci/smoke-desktop-transport.sh"],
    });
    mkdirSync(path.join(root, "node_modules/@fixture"), { recursive: true });
    symlinkSync(
      "../../packages/probe",
      path.join(root, "node_modules/@fixture/probe"),
    );
    const reachedProbe = (errors: readonly string[]) =>
      errors.filter((error) => !error.includes('reaches "packages/probe/'));

    const planner = {
      ...FIXTURE_PLANNER,
      workspaces: { "apps/api": [], "packages/probe": ["."] },
    };
    expect(reachedProbe(checkDesktopRustWorkflow(root, planner))).toEqual([]);
    const errors = reachedProbe(
      checkDesktopRustWorkflow(root, {
        ...FIXTURE_PLANNER,
        workspaces: { "apps/api": [] },
      }),
    );
    expect(errors).toHaveLength(1);
    expect(errors.at(0)).toContain('but the planner compares {"apps/api":[]}');
    expect(errors.at(0)).toContain(
      [
        "export const DESKTOP_RUST_WORKSPACES = {",
        '  "apps/api": [],',
        '  "packages/probe": ["."],',
        "} as const;",
      ].join("\n"),
    );

    write(
      root,
      SMOKE_SERVER,
      [
        'import { probe } from "@fixture/probe";',
        'import { extra } from "@fixture/probe/extra";',
        "export const server = [probe, extra];",
        "",
      ].join("\n"),
    );
    expect(
      reachedProbe(checkDesktopRustWorkflow(root, planner)).at(0),
    ).toContain('  "packages/probe": [".","./extra"],');
  });

  test("records an npm alias by its dependency key, and reports one it cannot place", () => {
    const root = smokeRoot(
      ['import { value } from "ts-alias";', "export const server = value;"],
      {
        "apps/api/package.json": JSON.stringify({
          name: "@stll/api",
          dependencies: { "ts-alias": "npm:typescript@6.0.0" },
        }),
        ...installed("store/node_modules/typescript", "typescript"),
        "bun.lock": fixtureLock({
          "ts-alias": ["typescript@6.0.0", "", {}, "sha512-ts"],
        }),
      },
    );
    link(root, "ts-alias", "store/node_modules/typescript");
    const planner = {
      ...FIXTURE_PLANNER,
      packages: ["ts-alias"],
      workspaces: { "apps/api": [] },
    };

    expect(checkDesktopRustWorkflow(root, planner)).toEqual([]);

    write(root, "apps/api/package.json", JSON.stringify({ name: "@stll/api" }));
    const errors = checkDesktopRustWorkflow(root, planner);
    expect(errors.at(0)).toContain(
      'imports "ts-alias", installed as "typescript"',
    );
  });

  test("reports a workspace that a loaded package links to through the lockfile", () => {
    const root = smokeRoot(
      ['import { value } from "listed";', "export const server = value;"],
      {
        "apps/api/package.json": JSON.stringify({ name: "@stll/api" }),
        ...installed("node_modules/listed", "listed"),
        "bun.lock": fixtureLock({
          listed: [
            "listed@1.0.0",
            "",
            { dependencies: { "@fixture/probe": "workspace:*" } },
            "sha512-listed",
          ],
        }),
      },
    );
    const errors = checkDesktopRustWorkflow(root, {
      ...FIXTURE_PLANNER,
      packages: ["listed"],
      workspaces: { "apps/api": [] },
    });

    expect(errors).toHaveLength(1);
    expect(errors.at(0)).toContain(
      "lockfile links installed packages they load to workspace packages/probe",
    );
  });

  test("owns a bare workspace import by package name past a nested unnamed package.json", () => {
    const root = smokeRoot(
      [
        'import { value } from "@fixture/probe";',
        "export const server = value;",
      ],
      {
        "apps/api/package.json": JSON.stringify({ name: "@stll/api" }),
        "packages/probe/package.json": JSON.stringify({
          name: "@fixture/probe",
          exports: { ".": "./dist/index.js" },
        }),
        "packages/probe/dist/package.json": JSON.stringify({ type: "module" }),
        "packages/probe/dist/index.js": "export const value = 1;\n",
      },
    );
    link(root, "@fixture/probe", "packages/probe");

    expect(
      withoutProbeReach(
        checkDesktopRustWorkflow(root, {
          ...FIXTURE_PLANNER,
          workspaces: { "apps/api": [], "packages/probe": ["."] },
        }),
      ),
    ).toEqual([]);
  });

  test("records the workspace whose imports field resolves a # import", () => {
    const root = smokeRoot(
      ['import { value } from "#entry";', "export const server = value;"],
      {
        "apps/api/package.json": JSON.stringify({
          name: "@stll/api",
          imports: { "#entry": "./src/http/status.ts" },
        }),
        "apps/api/src/http/status.ts": "export const value = 1;\n",
      },
    );

    expect(checkDesktopRustWorkflow(root, FIXTURE_PLANNER).at(0)).toContain(
      "but the planner compares {}",
    );
    expect(
      checkDesktopRustWorkflow(root, {
        ...FIXTURE_PLANNER,
        workspaces: { "apps/api": [] },
      }),
    ).toEqual([]);
  });

  test("reports a subpath import into a workspace without exports", () => {
    const root = createRoot({
      extraFiles: {
        "apps/api/package.json": JSON.stringify({ name: "@stll/api" }),
        "scripts/ci/smoke-desktop-transport.sh": `bun ${SMOKE_SERVER}\n`,
        [SMOKE_SERVER]: [
          'import { probe } from "@fixture/probe";',
          'import { extra } from "@fixture/probe/src/extra.ts";',
          "export const server = [probe, extra];",
          "",
        ].join("\n"),
        "packages/probe/package.json": JSON.stringify({
          name: "@fixture/probe",
          main: "./src/index.ts",
        }),
        "packages/probe/src/index.ts": "export const probe = 1;\n",
        "packages/probe/src/extra.ts": "export const extra = 1;\n",
      },
      nativeTestInputs: ["src-tauri/**"],
      rustFiles: { "src/lib.rs": "pub fn f() {}\n" },
      rustSteps: ["- run: bash scripts/ci/smoke-desktop-transport.sh"],
    });
    mkdirSync(path.join(root, "node_modules/@fixture"), { recursive: true });
    symlinkSync(
      "../../packages/probe",
      path.join(root, "node_modules/@fixture/probe"),
    );
    const errors = checkDesktopRustWorkflow(root, {
      ...FIXTURE_PLANNER,
      workspaces: {
        "apps/api": [],
        "packages/probe": [".", "./src/extra.ts"],
      },
    }).filter((error) => !error.includes('reaches "packages/probe/'));

    expect(errors).toHaveLength(1);
    expect(errors.at(0)).toContain(
      'add an exports entry for "./src/extra.ts" to packages/probe/package.json',
    );
  });

  test("requires the planner to select Bun's root settings when a gated job runs Bun", () => {
    const root = createRoot({
      extraFiles: {
        "scripts/ci/smoke-desktop-transport.sh": "bun --version\n",
      },
      nativeTestInputs: ["src-tauri/**"],
      rustFiles: { "src/lib.rs": "pub fn f() {}\n" },
      rustSteps: ["- run: bash scripts/ci/smoke-desktop-transport.sh"],
    });

    expect(checkDesktopRustWorkflow(root, FIXTURE_PLANNER)).toEqual([]);
    const errors = checkDesktopRustWorkflow(root, {
      ...FIXTURE_PLANNER,
      selects: selectsExcept("bunfig.toml"),
    });
    expect(errors).toHaveLength(1);
    expect(errors.at(0)).toContain(
      'run Bun, which reads "bunfig.toml" from the checkout root',
    );

    write(root, "scripts/ci/smoke-desktop-transport.sh", "cargo test\n");
    expect(
      checkDesktopRustWorkflow(root, {
        ...FIXTURE_PLANNER,
        selects: selectsExcept("bunfig.toml"),
      }),
    ).toEqual([]);
  });

  test("reports a package script in a file a gated job reaches", () => {
    const root = createRoot({
      extraFiles: { "scripts/ci/vulkan-sdk.sh": "bun run lint\n" },
      nativeTestInputs: ["src-tauri/**"],
      rustFiles: { "src/lib.rs": "pub fn f() {}\n" },
      rustSteps: ["- run: bash scripts/ci/vulkan-sdk.sh"],
    });
    const errors = checkDesktopRustWorkflow(root, FIXTURE_PLANNER);

    expect(errors).toHaveLength(1);
    expect(errors.at(0)).toContain(
      "scripts/ci/vulkan-sdk.sh runs a package script",
    );
  });

  test("holds the package.json fields the planner compares to those the gated jobs read", () => {
    const root = createRoot({
      nativeTestInputs: ["src-tauri/**"],
      rustFiles: { "src/lib.rs": "pub fn f() {}\n" },
    });

    expect(checkDesktopRustWorkflow(root, FIXTURE_PLANNER)).toEqual([]);
    const narrower = checkDesktopRustWorkflow(root, {
      ...FIXTURE_PLANNER,
      manifestFields: ["packageManager"],
    });
    expect(narrower).toHaveLength(1);
    expect(narrower.at(0)).toContain("list exactly the fields they read");

    write(
      root,
      ".github/workflows/ci.yml",
      [
        "jobs:",
        "  desktop-rust-tests:",
        "    if: needs.ci-plan.outputs.desktop_rust_checks_required == 'true'",
        "    steps:",
        "      - run: cargo test",
        "",
      ].join("\n"),
    );
    const wider = checkDesktopRustWorkflow(root, FIXTURE_PLANNER);
    expect(wider).toHaveLength(1);
    expect(wider.at(0)).toContain("read package.json fields []");
  });

  test("reports a step that reads package.json in a way the planner does not model", () => {
    const root = createRoot({
      nativeTestInputs: ["src-tauri/**"],
      rustFiles: { "src/lib.rs": "pub fn f() {}\n" },
      rustSteps: [
        "- uses: actions/setup-node@v4",
        "  with:",
        "    node-version-file: package.json",
      ],
    });
    const errors = checkDesktopRustWorkflow(root, FIXTURE_PLANNER);

    expect(errors).toHaveLength(1);
    expect(errors.at(0)).toContain(
      "reads package.json in a step the planner does not model",
    );
  });

  test("reports a workflow without a gated job", () => {
    const root = createRoot({
      nativeTestInputs: ["src-tauri/**"],
      rustFiles: { "src/lib.rs": "pub fn f() {}\n" },
    });
    write(root, ".github/workflows/ci.yml", "jobs:\n  other:\n    steps: []\n");

    expect(checkDesktopRustWorkflow(root, FIXTURE_PLANNER).at(0)).toContain(
      "has no job gated on desktop_rust_checks_required",
    );
  });

  test("the real repository passes", () => {
    const repoRoot = path.resolve(import.meta.dirname, "..");

    expect(checkDesktopRustInputs(repoRoot)).toEqual([]);
  });

  test("the real gated jobs run Bun, so the planner selects them for its root settings", () => {
    const repoRoot = path.resolve(import.meta.dirname, "..");

    for (const setting of ["bunfig.toml", ".npmrc"]) {
      const errors = checkDesktopRustWorkflow(repoRoot, {
        manifestFields: DESKTOP_RUST_MANIFEST_FIELDS,
        packages: DESKTOP_RUST_PACKAGES,
        workspaces: DESKTOP_RUST_WORKSPACES,
        selects: selectsExcept(setting),
      });
      expect(errors).toHaveLength(1);
      expect(errors.at(0)).toContain(`reads "${setting}"`);
    }
  });

  test("the real gated jobs load exactly the packages the planner compares", () => {
    const repoRoot = path.resolve(import.meta.dirname, "..");
    const errors = checkDesktopRustWorkflow(repoRoot, FIXTURE_PLANNER);

    expect(errors).toHaveLength(2);
    expect(errors.at(0)).toContain(
      `installed packages the planner does not compare (${JSON.stringify(DESKTOP_RUST_PACKAGES)})`,
    );
    expect(errors.at(1)).toContain(
      `workspace packages and export subpaths ${JSON.stringify(DESKTOP_RUST_WORKSPACES)}, but the planner compares {}`,
    );
    expect(Object.keys(DESKTOP_RUST_WORKSPACES)).toContain(
      "packages/api-contract",
    );
  });
});

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  checkDesktopRustInputs,
  checkDesktopRustWorkflow,
  extractIncludeMacroCalls,
  packageScriptCall,
  resolveEmbedPath,
} from "./check-desktop-rust-inputs.ts";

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

const gatedWorkflow = (steps: readonly string[]) =>
  [
    "jobs:",
    "  desktop-rust-tests:",
    "    if: needs.ci-plan.outputs.desktop_rust_checks_required == 'true'",
    "    steps:",
    ...steps.map((step) => `      ${step}`),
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

    expect(checkDesktopRustInputs(root)).toEqual([]);
  });

  test("reports a toolchain file no input covers", () => {
    const root = createRoot({
      nativeTestInputs: ["src-tauri/**"],
      omitToolchainInput: true,
      rustFiles: { "src/lib.rs": "pub fn f() {}\n" },
    });

    const errors = checkDesktopRustInputs(root);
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
    const errors = checkDesktopRustInputs(root);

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
    const errors = checkDesktopRustInputs(root);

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
    const errors = checkDesktopRustInputs(root);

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

    expect(checkDesktopRustInputs(root)).toEqual([]);
  });

  test("reports a non-literal macro argument", () => {
    const root = createRoot({
      nativeTestInputs: ["src-tauri/**"],
      rustFiles: {
        "src/lib.rs": 'const X: &str = include_str!(concat!("a", "b"));\n',
      },
    });
    const errors = checkDesktopRustInputs(root);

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
      const errors = checkDesktopRustWorkflow(root);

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
    const errors = checkDesktopRustWorkflow(root);

    expect(errors).toHaveLength(2);
    expect(errors.at(0)).toContain('for ".github/actions/unlisted/action.yml"');
    expect(errors.at(1)).toContain('names "scripts/ci/unlisted.sh"');
    expect(errors.at(1)).toContain(
      "call the file by path and add it to DESKTOP_RUST_INPUTS",
    );
  });

  test("reports a workflow without a gated job", () => {
    const root = createRoot({
      nativeTestInputs: ["src-tauri/**"],
      rustFiles: { "src/lib.rs": "pub fn f() {}\n" },
    });
    write(root, ".github/workflows/ci.yml", "jobs:\n  other:\n    steps: []\n");

    expect(checkDesktopRustWorkflow(root).at(0)).toContain(
      "has no job gated on desktop_rust_checks_required",
    );
  });

  test("the real repository passes", () => {
    const repoRoot = path.resolve(import.meta.dirname, "..");

    expect(checkDesktopRustInputs(repoRoot)).toEqual([]);
  });
});

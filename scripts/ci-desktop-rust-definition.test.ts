import { expect, test } from "bun:test";

import { desktopRustDefinitionChanged } from "./ci-desktop-rust-definition";

const indent = (text: string, spaces: number) =>
  text
    .split("\n")
    .map((line) => `${" ".repeat(spaces)}${line}`)
    .join("\n");

const workflow = ({
  rustRun = "bun run env:check-crate-sources",
  otherRun = "bun run lint",
} = {}) =>
  [
    "jobs:",
    "  desktop-rust-tests:",
    "    if: needs.ci-plan.outputs.desktop_rust_checks_required == 'true'",
    "    steps:",
    "      - run: |",
    indent(rustRun, 10),
    "  ci-checks:",
    "    if: needs.ci-plan.outputs.package_checks_required == 'true'",
    "    steps:",
    "      - run: |",
    indent(otherRun, 10),
    "",
  ].join("\n");

const manifest = (scripts: Record<string, string>) =>
  JSON.stringify({ name: "fixture", scripts });

const SCRIPTS = {
  "env:check-crate-sources": "bun run env:readers",
  "env:readers": "bun --no-env-file scripts/env-dependency-readers.ts",
  lint: "oxlint",
  fmt: "prettier --check .",
  x: "echo root x",
  outer: "CI=1 bun run lint",
};

type Revision = { workflow: string; manifest: string };

const changed = (base: Revision, head: Revision) =>
  desktopRustDefinitionChanged({
    base: "base",
    head: "head",
    read: (revision, file) => {
      const side = revision === "base" ? base : head;
      return file === "package.json" ? side.manifest : side.workflow;
    },
  });

/** Whether editing `script` changes what a Rust job running `rustRun` runs. */
const reaches = (rustRun: string, script: keyof typeof SCRIPTS) => {
  const steps = workflow({ rustRun });
  return changed(
    { workflow: steps, manifest: manifest(SCRIPTS) },
    {
      workflow: steps,
      manifest: manifest({
        ...SCRIPTS,
        [script]: `false && ${SCRIPTS[script]}`,
      }),
    },
  );
};

test("selects the desktop Rust jobs when a script they reach changes", () => {
  expect(
    reaches("bun run env:check-crate-sources", "env:check-crate-sources"),
  ).toBe(true);
  expect(reaches("bun run env:check-crate-sources", "env:readers")).toBe(true);
});

test("reaches a script a root script runs after an assignment", () => {
  expect(reaches("bun run outer", "lint")).toBe(true);
});

test.each([
  ["a later line of a multiline step", "echo setup\nbun run lint"],
  ["a chained command", "echo setup && bun run lint"],
  ["a command after a semicolon", "cd apps; bun run lint || exit 1"],
  ["a quoted script name", 'bun run "lint"'],
  ["the bun shorthand after options", "bun --silent lint"],
  ["a continued line", "bun run \\\n  lint"],
  ["a command after an assignment", "CI=1 bun run lint"],
  ["a command after assignments", "CI=1 FORCE_COLOR=0 bun run lint"],
  ["env with assignments", "env CI=1 bun run lint"],
  ["env with options", "env -i -u HOME -C . -- CI=1 bun run lint"],
  ["exec", "exec bun run lint"],
  ["exec with a name", "exec -a runner bun run lint"],
  ["command", "command bun run lint"],
  ["time", "time -p bun run lint"],
  ["nice", "nice -n 10 bun run lint"],
  ["stacked wrappers", "CI=1 exec env FORCE_COLOR=0 nice bun run lint"],
])("reaches a script named in %s", (_label, rustRun) => {
  expect(reaches(rustRun, "lint")).toBe(true);
});

test.each([
  ["bun x", "bun x fmt", "fmt"],
  ["a Bun command", "bun fmt --check", "fmt"],
  ["a workspace run", "bun run --filter @stll/desktop lint", "lint"],
  ["a workspace run by directory", "bun --cwd apps/desktop run lint", "lint"],
  ["a file", "bun run scripts/lint.ts", "lint"],
  ["a comment", "# bun run lint\necho done", "lint"],
  ["a quoted argument", "echo 'bun run lint'", "lint"],
  ["a command lookup", "command -v bun run lint", "lint"],
] as const)("does not read %s as a root script", (_label, rustRun, script) => {
  expect(reaches(rustRun, script)).toBe(false);
});

test("selects the desktop Rust jobs when their workflow definition changes", () => {
  const base = { workflow: workflow(), manifest: manifest(SCRIPTS) };
  expect(
    changed(base, {
      ...base,
      workflow: workflow({ rustRun: "echo setup\nbun run env:readers" }),
    }),
  ).toBe(true);
});

test("ignores scripts and jobs the desktop Rust jobs do not run", () => {
  const base = { workflow: workflow(), manifest: manifest(SCRIPTS) };
  expect(
    changed(base, {
      workflow: workflow({ otherRun: "bun run lint --fix" }),
      manifest: manifest({ ...SCRIPTS, lint: "oxlint --deny-warnings" }),
    }),
  ).toBe(false);
});

test("fails without a base or a desktop Rust job to compare", () => {
  const base = { workflow: workflow(), manifest: manifest(SCRIPTS) };
  expect(() =>
    desktopRustDefinitionChanged({ base: "", head: "head", read: () => "" }),
  ).toThrow("no comparison base");
  expect(() =>
    changed(base, {
      ...base,
      workflow: "jobs:\n  ci-checks:\n    steps: []\n",
    }),
  ).toThrow("has no job gated on");
});

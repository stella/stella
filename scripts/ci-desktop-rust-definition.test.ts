import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { desktopRustDefinitionChanged } from "./ci-desktop-rust-definition";

const indent = (text: string, spaces: number) =>
  text
    .split("\n")
    .map((line) => `${" ".repeat(spaces)}${line}`)
    .join("\n");

const workflow = ({
  rustRun = "bun run env:check-crate-sources",
  otherRun = "bun run lint",
  rustUses = "actions/checkout@v6",
} = {}) =>
  [
    "jobs:",
    "  desktop-rust-tests:",
    "    if: needs.ci-plan.outputs.desktop_rust_checks_required == 'true'",
    "    steps:",
    `      - uses: ${rustUses}`,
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
  lint: "echo lint",
  fmt: "echo fmt",
  x: "echo root x",
  outer: "CI=1 bun run lint",
  postinstall: "echo installed",
};

// Repository files the fixture steps run, by path.
const FILES: Readonly<Record<string, string>> = {
  "scripts/ci/lint.sh": "#!/usr/bin/env bash\nset -e\nbun run lint\n",
  "scripts/ci/npm-lint.sh": "npm run lint\n",
  "scripts/ci/retry.sh": 'for attempt in 1 2; do\n  "$@" && exit 0\ndone\n',
  "scripts/ci/beside.sh": [
    `here="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"`,
    'bash "$here/lint.sh"',
  ].join("\n"),
  "scripts/ci/ping.sh": "bash scripts/ci/pong.sh\n",
  "scripts/ci/pong.sh": "bash scripts/ci/ping.sh\nbun run lint\n",
  "scripts/ci/tool.ts": "#!/usr/bin/env bun\nconsole.log(1);\n",
  ".github/actions/lint/action.yml": [
    "runs:",
    "  using: composite",
    "  steps:",
    "    - shell: bash",
    '      run: bash "$GITHUB_ACTION_PATH/run.sh"',
  ].join("\n"),
  ".github/actions/lint/run.sh": "bun run lint\n",
  ".github/actions/node/action.yml":
    "runs:\n  using: node24\n  main: index.mjs\n",
  ...Object.fromEntries(
    Array.from({ length: 10 }, (_, index) => [
      `scripts/ci/depth-${String(index)}.sh`,
      `bash scripts/ci/depth-${String(index + 1)}.sh\n`,
    ]),
  ),
  "scripts/ci/depth-10.sh": "echo bottom\n",
};

type Revision = {
  workflow: string;
  manifest: string;
  files?: (file: string) => string | undefined;
};

const changed = (base: Revision, head: Revision) =>
  desktopRustDefinitionChanged({
    base: "base",
    head: "head",
    read: (revision, file) => {
      const side = revision === "base" ? base : head;
      const known = new Map([
        ["package.json", side.manifest],
        [".github/workflows/ci.yml", side.workflow],
      ]);
      const text =
        known.get(file) ??
        (side.files ?? ((name: string) => FILES[name]))(file);
      return text === undefined
        ? { type: "unreadable", reason: `${file} does not exist` }
        : { type: "read", text };
    },
  });

/** Whether editing `script` changes what a Rust job running `rustRun` runs. */
const reaches = (
  rustRun: string,
  script: keyof typeof SCRIPTS,
  rustUses?: string,
) => {
  const steps = workflow({ rustRun, rustUses });
  return changed(
    { workflow: steps, manifest: manifest(SCRIPTS) },
    {
      workflow: steps,
      manifest: manifest({
        ...SCRIPTS,
        [script]: `echo edited && ${SCRIPTS[script]}`,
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
  ["env -S", "env -S 'bun run lint'"],
  ["env --split-string", "env --split-string='CI=1 bun run lint'"],
  ["a command substitution", "echo $(bun run lint)"],
  ["a trap handler", "trap 'bun run lint' EXIT"],
  ["a repository shell script", "bash scripts/ci/lint.sh"],
  ["a repository script run by path", "./scripts/ci/lint.sh"],
  [
    "the command a script runs from $@",
    "bash scripts/ci/retry.sh bun run lint",
  ],
  ["a script beside the running one", "bash scripts/ci/beside.sh"],
  ["scripts that call each other", "bash scripts/ci/ping.sh"],
])("reaches a script named in %s", (_label, rustRun) => {
  expect(reaches(rustRun, "lint")).toBe(true);
});

test("reaches a script a local composite action runs", () => {
  expect(reaches("echo setup", "lint", "./.github/actions/lint")).toBe(true);
  expect(reaches("echo setup", "lint", "$/.github/actions/lint")).toBe(true);
  expect(reaches("echo setup", "lint", "actions/checkout@v6")).toBe(false);
});

test("reaches the root lifecycle scripts of an install", () => {
  expect(reaches("bun install --frozen-lockfile", "postinstall")).toBe(true);
  expect(reaches("bun install --ignore-scripts", "postinstall")).toBe(false);
});

test.each([
  ["bun x", "bun x fmt", "fmt"],
  ["a Bun command", "bun fmt --check", "fmt"],
  ["a workspace run", "bun run --filter @stll/desktop lint", "lint"],
  ["a workspace run by directory", "bun --cwd apps/desktop run lint", "lint"],
  ["a file", "bun run scripts/lint.ts", "lint"],
  ["a comment", "# bun run lint\necho done", "lint"],
  ["a command lookup", "command -v bun run lint", "lint"],
  ["an argument to echo", "echo 'bun run lint'", "lint"],
  ["a file a script runs with bun", "./scripts/ci/tool.ts lint", "lint"],
] as const)("does not read %s as a root script", (_label, rustRun, script) => {
  expect(reaches(rustRun, script)).toBe(false);
});

/** Whether adding a root script nothing names selects the jobs. */
const selectsOnAnyScriptChange = (runs: {
  rustRun?: string;
  otherRun?: string;
  rustUses?: string;
}) => {
  const steps = workflow(runs);
  return changed(
    { workflow: steps, manifest: manifest(SCRIPTS) },
    {
      workflow: steps,
      manifest: manifest({ ...SCRIPTS, "unnamed:new": "echo new" }),
    },
  );
};

test.each([
  ["sh -c", "sh -c 'bun run lint'"],
  ["xargs", "echo lint | xargs bun run"],
  ["an unknown wrapper option", "nice --unknown bun run lint"],
  ["an unknown Bun option", "bun --unknown-option lint"],
  ["a script named by a variable", 'bun run "$SCRIPT"'],
  ["env -S with several commands", "env -S 'bun run lint; bun run fmt'"],
  ["npm run", "npm run lint"],
  ["yarn run", "yarn run lint"],
  ["pnpm run", "pnpm run lint"],
  ["node --run", "node --run lint"],
  ["make", "make lint"],
  ["an unknown executable", "lint-everything --fix"],
  [
    "an executable named by a variable",
    'tool=echo\ntool=npm\n"$tool" run lint',
  ],
  ["a repository script that runs npm", "bash scripts/ci/npm-lint.sh"],
  ["a repository script that does not exist", "bash scripts/ci/missing.sh"],
  ["scripts nested past the depth bound", "bash scripts/ci/depth-0.sh"],
  ["a here-document", "bash <<EOF\nbun run lint\nEOF"],
  ["a command after an argument [[", "echo [[ && npm run lint"],
  ["a command after a test", "if [[ -n $CI && -z $X ]]; then npm run lint; fi"],
])("selects on any package.json script change for %s", (_label, rustRun) => {
  expect(selectsOnAnyScriptChange({ rustRun })).toBe(true);
});

test.each([
  ["a local JavaScript action", "./.github/actions/node"],
  ["a local action that does not exist", "./.github/actions/missing"],
])("selects on any package.json script change for %s", (_label, rustUses) => {
  expect(selectsOnAnyScriptChange({ rustRun: "echo setup", rustUses })).toBe(
    true,
  );
});

test("selects the desktop Rust jobs when a repository script they run changes", () => {
  const base = {
    workflow: workflow({ rustRun: "bash scripts/ci/lint.sh" }),
    manifest: manifest(SCRIPTS),
  };
  expect(
    changed(base, {
      ...base,
      files: (file) =>
        file === "scripts/ci/lint.sh" ? "bun run fmt\n" : FILES[file],
    }),
  ).toBe(true);
});

test("a resolved step or an unrelated job's unresolved one selects only its scripts", () => {
  expect(selectsOnAnyScriptChange({ rustRun: "env -S 'bun run lint'" })).toBe(
    false,
  );
  expect(selectsOnAnyScriptChange({ otherRun: "sh -c 'bun run lint'" })).toBe(
    false,
  );
});

test("the repository's desktop Rust jobs resolve every command they run", () => {
  const root = path.resolve(import.meta.dir, "..");
  const repository = {
    workflow: readFileSync(
      path.join(root, ".github/workflows/ci.yml"),
      "utf-8",
    ),
    manifest: readFileSync(path.join(root, "package.json"), "utf-8"),
    files: (file: string) =>
      existsSync(path.join(root, file))
        ? readFileSync(path.join(root, file), "utf-8")
        : undefined,
  };
  const scriptsOpen = '"scripts": {';
  expect(repository.manifest.split(scriptsOpen)).toHaveLength(2);
  expect(
    changed(repository, {
      ...repository,
      manifest: repository.manifest.replace(
        scriptsOpen,
        () => `${scriptsOpen}\n    "unnamed:new": "echo new",`,
      ),
    }),
  ).toBe(false);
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
    desktopRustDefinitionChanged({
      base: "",
      head: "head",
      read: () => ({ type: "read", text: "" }),
    }),
  ).toThrow("no comparison base");
  expect(() =>
    changed(base, {
      ...base,
      workflow: "jobs:\n  ci-checks:\n    steps: []\n",
    }),
  ).toThrow("has no job gated on");
});

import { expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import { trackedPaths } from "../packages/scripts/src/git-tracked-paths";

const root = path.resolve(import.meta.dir, "..");
const PINNED_VERSION = "1.100.1";
const EXACT_VERSION = /^\d+\.\d+\.\d+$/u;

// Each crate owns its pin; rustup finds it from the package directory, so
// package scripts that pass --manifest-path still resolve it.
const CRATES = [
  {
    name: "desktop",
    toolchainFile: "apps/desktop/rust-toolchain.toml",
    marker: "apps/desktop/src-tauri",
  },
  {
    name: "scan-engine",
    toolchainFile: "packages/scan-engine/rust-toolchain.toml",
    marker: "packages/scan-engine",
  },
  {
    name: "heic-decoder",
    toolchainFile: "packages/heic-decoder/rust-toolchain.toml",
    marker: "packages/heic-decoder",
  },
  {
    name: "pst-reader",
    toolchainFile: "packages/pst-reader/rust-toolchain.toml",
    marker: "packages/pst-reader",
  },
  {
    name: "recording-wasm",
    toolchainFile: "packages/recording-wasm/rust-toolchain.toml",
    marker: "packages/recording-wasm",
  },
] as const;

const channel = (file: string): string => {
  if (path.basename(file) === "rust-toolchain") {
    return readFileSync(path.join(root, file), "utf-8").trim();
  }
  const match = /^channel = "([^"]+)"$/mu.exec(
    readFileSync(path.join(root, file), "utf-8"),
  );
  if (match?.[1] === undefined) {
    throw new Error(`${file} declares no toolchain channel`);
  }
  return match[1];
};

const trackedToolchains = (): string[] => {
  const files = trackedPaths(root);
  expect(files).toContain("package.json");
  return files.filter((file) =>
    ["rust-toolchain.toml", "rust-toolchain"].includes(path.basename(file)),
  );
};

const environmentSchema = v.optional(v.record(v.string(), v.unknown()), {});
const workflowSchema = v.looseObject({
  env: environmentSchema,
  jobs: v.record(
    v.string(),
    v.looseObject({
      env: environmentSchema,
      steps: v.optional(
        v.array(
          v.looseObject({
            env: environmentSchema,
            run: v.optional(v.string()),
            uses: v.optional(v.string()),
            with: environmentSchema,
          }),
        ),
        [],
      ),
    }),
  ),
});
const readWorkflow = (file: string) =>
  v.parse(
    workflowSchema,
    Bun.YAML.parse(readFileSync(path.join(root, file), "utf-8")),
  );

type ToolchainUse = { file: string; job: string; version: string };

// Every Rust toolchain a workflow job selects: setup-action inputs and
// RUSTUP_TOOLCHAIN at workflow, job or step level.
/** The shared action, from the checkout or from the workflow's own revision. */
const SETUP_RUST = /^[.$]\/\.github\/actions\/setup-rust$/u;

const toolchainUses = (): ToolchainUse[] =>
  [
    ...new Bun.Glob(".github/workflows/*.{yml,yaml}").scanSync({ cwd: root }),
  ].flatMap((file) => {
    const workflow = readWorkflow(file);
    return Object.entries(workflow.jobs).flatMap(([job, body]) => {
      const versions = [
        workflow.env["RUSTUP_TOOLCHAIN"],
        body.env["RUSTUP_TOOLCHAIN"],
        ...body.steps.flatMap((step) => [
          step.env["RUSTUP_TOOLCHAIN"],
          SETUP_RUST.test(step.uses ?? "") ||
          step.uses?.startsWith("dtolnay/rust-toolchain@")
            ? // Without an input the action installs its floating default.
              (step.with["toolchain"] ?? "stable")
            : undefined,
        ]),
      ];
      return versions.flatMap((version) =>
        version === undefined
          ? []
          : [{ file, job, version: v.parse(v.string(), version) }],
      );
    });
  });

// A repository script a step runs, also when it is a package's own script.
const STEP_SCRIPT =
  /(?:^|[\s"'])((?:scripts|packages\/[\w-]+\/scripts)\/[\w./-]+\.sh)\b/gu;

// A job's own definition plus the repository scripts its steps run, so a job
// that builds crates through a shared script still names them.
const jobSource = (file: string, job: string): string => {
  const body = readWorkflow(file).jobs[job];
  const scripts = (body?.steps ?? []).flatMap(({ run }) =>
    run === undefined
      ? []
      : [...run.matchAll(STEP_SCRIPT)].flatMap(([, script]) =>
          script !== undefined && existsSync(path.join(root, script))
            ? [readFileSync(path.join(root, script), "utf-8")]
            : [],
        ),
  );
  return [JSON.stringify(body), ...scripts].join("\n");
};

test("Rust toolchains are exact versions, never a floating channel", () => {
  const files = trackedToolchains();
  for (const crate of CRATES) {
    expect(files).toContain(crate.toolchainFile);
  }
  for (const file of files) {
    expect(channel(file), file).toMatch(EXACT_VERSION);
  }
  const uses = toolchainUses();
  expect(uses.length).toBeGreaterThan(0);
  for (const { file, job, version } of uses) {
    expect(version, `${file} ${job}`).toMatch(EXACT_VERSION);
  }
});

test("each workflow job uses the pin of the crate it builds", () => {
  const counts = new Map<string, number>();
  for (const { file, job, version } of toolchainUses()) {
    const source = jobSource(file, job);
    const named = CRATES.filter(({ marker }) => source.includes(marker));
    // Repository-wide jobs (autofix) override every crate; they use the
    // repository default, the desktop pin.
    const built = named.length > 0 ? named : [CRATES[0]];
    const label = `${file} ${job}`;
    for (const crate of built) {
      expect(version, label).toBe(channel(crate.toolchainFile));
      counts.set(crate.name, (counts.get(crate.name) ?? 0) + 1);
    }
  }
  // Both crates are built by at least one job, so the binding is exercised.
  for (const { name } of CRATES) {
    expect(counts.get(name) ?? 0, name).toBeGreaterThan(0);
  }
});

test("every tracked Rust toolchain file uses the repository pin", () => {
  const files = trackedToolchains();
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) {
    expect(channel(file), file).toBe(PINNED_VERSION);
  }
});

const setupRust = (failure: string, cached = false) => {
  const dir = mkdtempSync(path.join(tmpdir(), "rust-setup-"));
  try {
    writeFileSync(
      path.join(dir, "rustup"),
      `#!/usr/bin/env bash
case "$1" in
  run) test "$CACHED" = true ;;
  component) printf '%s\\n' rust-std-wasm32-unknown-unknown clippy-x86_64-unknown-linux-gnu ;;
  toolchain)
    echo "$*" >> "$LOG"
    if [[ "$FAILURE" == once ]]; then
      if [[ $(wc -l < "$LOG") -gt 1 ]]; then exit 0; fi
      FAILURE="error: could not download file: error downloading file: error sending request"
    fi
    echo "$FAILURE" >&2
    exit 1 ;;
  default) exit 0 ;;
  *) exit 2 ;;
esac
`,
      { mode: 0o755 },
    );
    writeFileSync(
      path.join(dir, "rustc"),
      "#!/bin/sh\necho 'commit-date: 2026-01-02'\necho 'commit-hash: abcdef'\n",
      { mode: 0o755 },
    );
    const log = path.join(dir, "attempts");
    const result = Bun.spawnSync(
      ["bash", ".github/actions/setup-rust/setup.sh"],
      {
        cwd: root,
        env: {
          ...process.env,
          PATH: `${dir}:${process.env["PATH"] ?? ""}`,
          LOG: log,
          TMPDIR: dir,
          CACHED: String(cached),
          FAILURE: failure,
          GITHUB_ACTION_PATH: path.join(root, ".github/actions/setup-rust"),
          RETRY_DELAYS_SECONDS: "0",
          TOOLCHAIN: PINNED_VERSION,
          TARGETS: "wasm32-unknown-unknown",
          COMPONENTS: "clippy",
          GITHUB_ENV: path.join(dir, "env"),
          GITHUB_OUTPUT: path.join(dir, "output"),
        },
      },
    );
    const attempts = existsSync(log)
      ? readFileSync(log, "utf-8").trim().split("\n")
      : [];
    return { status: result.exitCode, attempts };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test("Rust setup retries a transient download with the same inputs", () => {
  const install = `toolchain install ${PINNED_VERSION} --profile minimal --no-self-update --force-non-host --target wasm32-unknown-unknown --component clippy`;
  expect(setupRust("once")).toEqual({
    status: 0,
    attempts: [install, install],
  });
});

test.each([
  "could not download file: error sending request",
  "checksum failed for rust-std",
  // A transfer that ends early, and the wording rustup gives any refusal.
  "could not download file: error decoding response body: request or response body error: error reading a body from connection: end of file before message length reached",
  "could not download nonexistent rust version `1.100.1`: could not download file: http request returned an unsuccessful status code: 429",
  "could not download file: http request returned an unsuccessful status code: 503",
])("Rust setup stops after three attempts for %s", (error) => {
  const result = setupRust(error);
  expect(result.status).toBe(75);
  expect(result.attempts).toHaveLength(3);
});

for (const error of [
  "could not download nonexistent rust version `9.9.9`: could not download file: http request returned an unsuccessful status code: 404",
  "component 'rust-std' for target 'no-such-target' is unavailable for download for channel '1.100.1'",
  "rustup is not installed at '/home/runner/.cargo'",
]) {
  test(`Rust setup fails immediately for ${error}`, () => {
    const result = setupRust(error);
    expect(result.status).toBe(1);
    expect(result.attempts).toHaveLength(1);
  });
}

test("Rust setup reuses an installed pin with its target and component", () => {
  expect(setupRust("", true)).toEqual({ status: 0, attempts: [] });
});

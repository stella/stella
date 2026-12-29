import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { compareCodeUnit } from "@stll/collation";

import {
  artifactDownloadBudgetMs,
  evaluate,
  localAction,
  networkViolations,
  parseAllowlist,
  scanShell,
  STEP_HEADROOM_MS,
} from "./check-ci-network-steps";
import {
  CHECKOUT_RETRY_MINUTES,
  RETRYING_CHECKOUT_ACTION,
} from "./ci-job-classification/checkout-actions";
import {
  buildBudgetMs,
  IMAGE_MODE_BUDGET_MS,
  LOCAL_IMAGE_MODES,
  trustedStageCount,
} from "./ci-service-images";
import { longestShardBudgetMinutes } from "./e2e-shard-deadline";
import { E2E_SHARD_COUNT } from "./e2e-spec-shards-core";
import { CI_INSTALL_ACTION } from "./workflow-actions";

const WORKFLOW = ".github/workflows/fixture.yml";

type Files = Record<string, string>;

const repository = (files: Files) => ({
  read: (file: string) => files[file] ?? null,
  glob: (pattern: string) =>
    Object.keys(files).filter((file) => new Bun.Glob(pattern).match(file)),
});

const workflow = (steps: string) => `name: Fixture
on: pull_request
jobs:
  build:
    runs-on: ubuntu-latest
    timeout-minutes: 20
    steps:
${steps}`;

const check = (files: Files, allowlist: readonly string[] = []) => {
  const workflows = Object.keys(files).filter((file) =>
    file.startsWith(".github/workflows/"),
  );
  const actions = Object.keys(files).filter((file) =>
    file.endsWith("/action.yml"),
  );
  const scripts = Object.keys(files).filter((file) => file.endsWith(".sh"));
  return evaluate(
    networkViolations(repository(files), workflows, actions, scripts),
    allowlist,
  );
};

test("a shared action is read from its place in the repository", () => {
  expect(localAction(CI_INSTALL_ACTION)).toBe(".github/actions/ci-install");
});

describe("run step fetches", () => {
  test("a workflow cannot use a direct partial-clone checkout", () => {
    const report = check({
      [WORKFLOW]: workflow(`      - name: Checkout
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          fetch-depth: 0
          filter: blob:none
`),
    });

    expect(report.errors).toEqual([
      `${WORKFLOW}: build: Checkout: partial-clone actions/checkout must use stella/.github/actions/partial-clone-checkout`,
    ]);
  });

  describe("a plain checkout with full history", () => {
    const CALLED = ".github/workflows/called.yml";
    const checkout = (inputs: string) => `      - name: Checkout
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
${inputs}`;
    const on = (trigger: string, source: string) =>
      `on:\n${trigger}\n${source.slice(source.indexOf("jobs:"))}`;
    const depth = (value: string) =>
      checkout(`        with:\n          fetch-depth: ${value}\n`);
    const message = (file: string) =>
      expect.stringContaining(
        `${file}: build: Checkout: a queued change can wait for this job`,
      );

    test.each(["0", '"0"', `\${{ inputs.depth }}`])(
      "is refused in a workflow the queue runs (depth %s)",
      (value) => {
        const source = on("  merge_group:", workflow(depth(value)));
        expect(check({ [WORKFLOW]: source }).errors).toEqual([
          message(WORKFLOW),
        ]);
      },
    );

    test("is refused in a workflow such a workflow calls", () => {
      const report = check({
        [WORKFLOW]: `on: [pull_request, merge_group]\njobs:\n  call:\n    uses: ./${CALLED}\n`,
        [CALLED]: on("  workflow_call:", workflow(depth("0"))),
      });
      expect(report.errors).toEqual([message(CALLED)]);
    });

    test("is no finding where no queued change waits, nor is a shallow one", () => {
      expect(
        check({
          [CALLED]: on("  schedule: []", workflow(depth("0"))),
          [WORKFLOW]: on(
            "  merge_group:",
            workflow(`${checkout("")}${depth("1")}`),
          ),
        }).errors,
      ).toEqual([]);
    });
  });

  test("a curl wrapped in retry.sh with a step timeout passes", () => {
    const report = check({
      [WORKFLOW]: workflow(`      - name: Download tool
        timeout-minutes: 2
        run: bash scripts/retry.sh curl -fsSL https://example.com/tool -o tool
`),
    });

    expect(report.errors).toEqual([]);
  });

  test("a bare curl fails the retry rule", () => {
    const report = check({
      [WORKFLOW]: workflow(`      - name: Download tool
        timeout-minutes: 2
        run: curl -fsSL https://example.com/tool -o tool
`),
    });

    expect(report.errors).toEqual([
      `${WORKFLOW}: build: Download tool: route curl (${WORKFLOW}) through scripts/retry.sh`,
    ]);
  });

  test("a wrapped fetch without a step timeout fails the timeout rule", () => {
    const report = check({
      [WORKFLOW]: workflow(`      - name: Install dependencies
        run: bash scripts/retry.sh bun ci --ignore-scripts
`),
    });

    expect(report.errors).toEqual([
      `${WORKFLOW}: build: Install dependencies: bun install (${WORKFLOW}) needs a step timeout-minutes`,
    ]);
  });

  test("a retried GitHub release download passes", () => {
    const report = check({
      [WORKFLOW]: workflow(`      - name: Download assets
        timeout-minutes: 3
        run: bash "$GH_RETRY_SCRIPT" release download v1 --dir assets
`),
    });

    expect(report.errors).toEqual([]);
  });

  test("an outer request deadline preserves the retry classification", () => {
    for (const bound of ["60", '"$request_timeout_seconds"']) {
      const report = check({
        [WORKFLOW]: workflow(`      - name: Download assets
        timeout-minutes: 3
        run: timeout ${bound} bash "$GH_RETRY_SCRIPT" release download v1 --dir assets
`),
      });
      expect(report.errors).toEqual([]);
      const bare = check({
        [WORKFLOW]: workflow(`      - name: Download assets
        timeout-minutes: 3
        run: timeout ${bound} gh release download v1 --dir assets
`),
      });
      expect(bare.errors).toEqual([
        `${WORKFLOW}: build: Download assets: route gh release download (${WORKFLOW}) through scripts/retry.sh`,
      ]);
    }
  });
});

describe("comparison blob prefetch", () => {
  const PREFETCH = "scripts/prefetch-comparison-objects.sh";
  const RESOLVER = "scripts/merge-target-base.sh";
  const missingBase = `${WORKFLOW}: build: Fetch comparison blobs: the job compares with the planned base, so set CI_COMPARISON_BASE to it in this step's env; the prefetch covers that commit only when named`;
  const files = (steps: string): Files => ({
    [WORKFLOW]: workflow(steps),
    [PREFETCH]: readFileSync(PREFETCH, "utf-8"),
  });
  const historyCheckout = `      - name: Checkout
        uses: stella/.github/actions/partial-clone-checkout@1213d3f5eba28aa3c223dfc67b94fbd28b90d83b
        with:
          fetch-depth: 0
`;
  const prefetchStep = `      - name: Fetch comparison blobs
        timeout-minutes: 5
        run: bash scripts/retry.sh bash ${PREFETCH}
`;

  test("a blobless checkout with history must prefetch before its first command", () => {
    const report = check(
      files(`${historyCheckout}      - name: Setup Bun
        uses: oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6
      - name: Compare with the base
        run: bun scripts/compare.ts
`),
    );

    expect(report.errors).toEqual([
      `${WORKFLOW}: build: Checkout: the first step after a blobless checkout with history, or after scripts/merge-target-base.sh, runs ${PREFETCH} through scripts/retry.sh, so reads of comparison commits never fetch blobs one at a time`,
    ]);
  });

  test("a checkout with an empty filter has every blob it needs", () => {
    const withFilter = (filter: string) =>
      check(
        files(`${historyCheckout}          filter: ${filter}
      - name: Compare with the base
        run: bun scripts/compare.ts
`),
      ).errors.length;

    expect(withFilter('""')).toBe(0);
    expect(withFilter("blob:none")).toBe(1);
    expect(withFilter(`\${{ inputs.filter }}`)).toBe(1);
  });

  test("a prefetch right after the checkout passes", () => {
    const report = check(
      files(`${historyCheckout}${prefetchStep}      - name: Compare with the base
        run: bun scripts/compare.ts
`),
    );

    expect(report.errors).toEqual([]);
  });

  test("the prefetch fetches, so it must retry and carry a timeout", () => {
    const report = check(
      files(`${historyCheckout}      - name: Fetch comparison blobs
        run: bash ${PREFETCH}
`),
    );

    expect(report.errors).toEqual([
      `${WORKFLOW}: build: Fetch comparison blobs: route git fetch (${PREFETCH}) through scripts/retry.sh`,
      `${WORKFLOW}: build: Fetch comparison blobs: git fetch (${PREFETCH}) needs a step timeout-minutes`,
    ]);
  });

  test("a shallow or sparse checkout has no history to prefetch", () => {
    const report = check(
      files(`      - name: Checkout
        uses: stella/.github/actions/partial-clone-checkout@1213d3f5eba28aa3c223dfc67b94fbd28b90d83b
      - name: Checkout tooling
        uses: stella/.github/actions/partial-clone-checkout@1213d3f5eba28aa3c223dfc67b94fbd28b90d83b
        with:
          path: .tooling
          fetch-depth: 0
          sparse-checkout: scripts/retry.sh
      - name: Build
        run: bun run build
`),
    );

    expect(report.errors).toEqual([]);
  });

  test("a fetch into the blobless clone must prefetch what it brought in", () => {
    const fetchMain = `      - name: Fetch main
        timeout-minutes: 5
        run: |
          bash scripts/retry.sh git fetch --no-tags origin main
`;
    const report = check(
      files(`${historyCheckout}${prefetchStep}${fetchMain}`),
    );
    const prefetched = check(
      files(`${historyCheckout}${prefetchStep}${fetchMain}          bash scripts/retry.sh bash ${PREFETCH} FETCH_HEAD
`),
    );

    expect(report.errors).toEqual([
      `${WORKFLOW}: build: Fetch main: git fetch (${WORKFLOW}) brings commits into a blobless clone without their blobs; run ${PREFETCH} after it in the same step, naming those commits`,
    ]);
    expect(prefetched.errors).toEqual([]);
  });

  test("a prefetch before the fetch does not cover what the fetch brings", () => {
    const fetch = "bash scripts/retry.sh git fetch --no-tags origin main";
    const prefetch = `bash scripts/retry.sh bash ${PREFETCH}`;
    for (const commands of [
      [prefetch, fetch],
      [`${prefetch} && ${fetch}`],
      [prefetch, fetch, `# then ${PREFETCH}`],
      [prefetch, fetch, `echo "${PREFETCH}"`],
      ["bash scripts/update.sh", fetch],
    ]) {
      const report = check({
        ...files(`${historyCheckout}${prefetchStep}      - name: Fetch main
        timeout-minutes: 5
        run: |
${commands.map((command) => `          ${command}\n`).join("")}`),
        "scripts/update.sh": `${fetch}\n${prefetch}\n`,
      });

      expect(report.errors, commands.join("\n")).toContainEqual(
        expect.stringContaining("brings commits into a blobless clone"),
      );
    }
  });

  test("a composite action's prefetch covers only the fetches before it", () => {
    const steps = {
      fetch: `    - shell: bash
      run: bash scripts/retry.sh git fetch --no-tags origin main
`,
      prefetch: `    - shell: bash
      run: bash scripts/retry.sh bash ${PREFETCH}
`,
    };
    const errors = (order: readonly (keyof typeof steps)[]) =>
      check({
        ...files(`${historyCheckout}${prefetchStep}      - name: Fetch main
        timeout-minutes: 5
        uses: ./.github/actions/fetch-main
`),
        ".github/actions/fetch-main/action.yml": `name: Fetch main
runs:
  using: composite
  steps:
${order.map((step) => steps[step]).join("")}`,
      }).errors;

    expect(errors(["fetch", "prefetch"])).toEqual([]);
    expect(errors(["prefetch", "fetch"])).toEqual([
      expect.stringContaining("brings commits into a blobless clone"),
    ]);
  });

  test("each clone needs a prefetch of its own", () => {
    const second = `      - name: Checkout tooling
        uses: stella/.github/actions/partial-clone-checkout@1213d3f5eba28aa3c223dfc67b94fbd28b90d83b
        with:
          fetch-depth: 0
          path: .tooling
`;
    const inSecond = `      - name: Fetch tooling blobs
        timeout-minutes: 5
        working-directory: .tooling
        run: bash "$GITHUB_WORKSPACE/scripts/retry.sh" bash "$GITHUB_WORKSPACE/${PREFETCH}"
`;
    const compare = `      - name: Compare with the base
        run: bun scripts/compare.ts
`;
    const errors = (steps: string) =>
      check(files(`${historyCheckout}${second}${steps}${compare}`)).errors;

    expect(errors(`${prefetchStep}${inSecond}`)).toEqual([]);
    expect(errors(prefetchStep)).toEqual([missingPrefetch("Checkout tooling")]);
    expect(errors(inSecond)).toEqual([missingPrefetch("Checkout")]);
  });

  const missingPrefetch = (step: string) =>
    `${WORKFLOW}: build: ${step}: the first step after a blobless checkout with history, or after ${RESOLVER}, runs ${PREFETCH} through scripts/retry.sh, so reads of comparison commits never fetch blobs one at a time`;

  test("naming the prefetch without running it is not a prefetch", () => {
    for (const run of [
      `# bash scripts/retry.sh bash ${PREFETCH}\n          bun scripts/compare.ts`,
      `echo "bash ${PREFETCH}"`,
      `bash scripts/retry.sh printf '%s\\n' ' bash ${PREFETCH}'`,
      `bash scripts/retry.sh printf '%s\\n' "run: bash ${PREFETCH}"`,
      `cp ${PREFETCH} "$RUNNER_TEMP/prefetch-comparison-objects.sh"`,
    ]) {
      const report = check(
        files(`${historyCheckout}      - name: Compare with the base
        timeout-minutes: 5
        run: |
          ${run}
`),
      );

      expect(report.errors, run).toContain(missingPrefetch("Checkout"));
    }
  });

  test("a prefetch through $BASH or inside a command string runs", () => {
    for (const run of [
      `"$BASH" scripts/retry.sh "$BASH" ${PREFETCH}`,
      `bash scripts/retry.sh bash -c 'bash ${PREFETCH}'`,
      `bash scripts/retry.sh bash -ec "cd . && bash ${PREFETCH}"`,
      `bash scripts/retry.sh bash -c "ref=$(git rev-parse 'HEAD') && bash ${PREFETCH}"`,
    ]) {
      const { errors } = check(
        files(`${historyCheckout}      - name: Fetch comparison blobs
        timeout-minutes: 5
        run: |
          ${run}
`),
      );

      expect(errors, run).toEqual([]);
    }
  });

  test("a staged copy follows the same retry and timeout rules", () => {
    const staged = (step: string) =>
      check(
        files(`${historyCheckout}      - name: Fetch comparison blobs
${step}`),
      ).errors;

    for (const copy of [
      '"$RUNNER_TEMP/prefetch-comparison-objects.sh"',
      `"\${RUNNER_TEMP}/tooling/prefetch-comparison-objects.sh"`,
      `"\${{ runner.temp }}/prefetch-comparison-objects.sh"`,
      `"$GITHUB_WORKSPACE/.workflow-tooling/${PREFETCH}"`,
    ]) {
      expect(staged(`        run: bash ${copy}\n`), copy).toEqual([
        `${WORKFLOW}: build: Fetch comparison blobs: route git fetch (${PREFETCH}) through scripts/retry.sh`,
        `${WORKFLOW}: build: Fetch comparison blobs: git fetch (${PREFETCH}) needs a step timeout-minutes`,
      ]);
      expect(
        staged(
          `        timeout-minutes: 5\n        run: bash "$RUNNER_TEMP/retry.sh" bash ${copy}\n`,
        ),
        copy,
      ).toEqual([]);
    }
  });

  test("staging a copy of a script that fetches does not fetch", () => {
    const report = check(
      files(`      - name: Preserve tooling
        run: |
          cp "$GITHUB_WORKSPACE/.workflow-tooling/${PREFETCH}" "$RUNNER_TEMP/prefetch-comparison-objects.sh"
          git show origin/main:README.md > "$RUNNER_TEMP/prefetch-comparison-objects.sh"
`),
    );

    expect(report.errors).toEqual([]);
  });

  test("the prefetch follows a staged base resolver and names its base", () => {
    const resolver = (timeout: string) => `      - name: Resolve comparison base
        id: target-base
${timeout}        run: bash "$RUNNER_TEMP/merge-target-base.sh"
`;
    const prefetch = (env: string) => `      - name: Fetch comparison blobs
        timeout-minutes: 5
${env}        run: bash scripts/retry.sh bash ${PREFETCH}
`;
    const compare = `      - name: Compare with the base
        env:
          BASE: \${{ steps.target-base.outputs.base_sha }}
        run: bun scripts/compare.ts
`;
    const base = `        env:
          CI_COMPARISON_BASE: \${{ steps.target-base.outputs.base_sha }}
`;
    const timeout = "        timeout-minutes: 5\n";
    const errors = (steps: string) =>
      check({
        ...files(`${historyCheckout}${steps}`),
        [RESOLVER]: readFileSync(RESOLVER, "utf-8"),
      }).errors;

    expect(errors(`${resolver(timeout)}${prefetch(base)}${compare}`)).toEqual(
      [],
    );
    expect(errors(`${resolver("")}${prefetch(base)}${compare}`)).toEqual([
      `${WORKFLOW}: build: Resolve comparison base: git fetch (${RESOLVER}) needs a step timeout-minutes`,
    ]);
    expect(errors(`${prefetch("")}${resolver(timeout)}${compare}`)).toEqual([
      missingPrefetch("Resolve comparison base"),
    ]);
    expect(errors(`${resolver(timeout)}${prefetch("")}${compare}`)).toEqual([
      missingBase,
    ]);
  });

  test("a job that compares with the planned base names it to the prefetch", () => {
    const planned = `\${{ needs.ci-plan.outputs.target_base_sha }}`;
    const errors = (variable: string, env = "") =>
      check(
        files(`${historyCheckout}${prefetchStep}${env}      - name: Compare with the base
        env:
          ${variable}: ${planned}
        run: bun scripts/compare.ts
`),
      ).errors;

    expect(errors("CI_COMPARISON_BASE")).toEqual([missingBase]);
    expect(errors("BASE_SHA")).toEqual([missingBase]);
    expect(
      errors(
        "BASE_SHA",
        `        env:\n          CI_COMPARISON_BASE: ${planned}\n`,
      ),
    ).toEqual([]);
  });

  test("a blobless fetch makes a full clone partial", () => {
    const report = check(
      files(`      - name: Checkout
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
      - name: Fetch main
        timeout-minutes: 5
        run: bash scripts/retry.sh git fetch --filter=blob:none origin main
`),
    );

    expect(report.errors).toEqual([
      `${WORKFLOW}: build: Fetch main: git fetch (${WORKFLOW}) brings commits into a blobless clone without their blobs; run ${PREFETCH} after it in the same step, naming those commits`,
    ]);
  });
});

describe("cargo dependency resolution", () => {
  const cargo = (command: string) =>
    scanShell(command, "cargo").map((fetch) => [fetch.kind, fetch.wrapped]);
  const resolution = "cargo dependency resolution";

  test("a cargo build, test or lint downloads missing crates", () => {
    expect(
      cargo(
        [
          "cargo check --workspace --locked",
          "cargo +1.100.0 test --locked",
          "cargo clippy --all-targets --locked -- -D warnings",
          "cargo doc --no-deps --locked",
          "cargo deny check advisories",
          "tauri build --target aarch64-apple-darwin",
        ].join("\n"),
      ),
    ).toEqual(Array.from({ length: 6 }, () => [resolution, false]));
  });

  test("an offline cargo command downloads nothing", () => {
    expect(
      cargo(
        [
          "cargo test --frozen --workspace",
          "cargo clippy --offline -- -D warnings",
          "cargo deny --offline check bans",
          "CARGO_NET_OFFLINE=true cargo build --release",
          "cargo metadata --no-deps --format-version 1",
          "cargo fmt -- --check",
          "cargo --version",
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  test("an offline flag passed to the program under test is not cargo's", () => {
    expect(cargo("cargo test --locked -- --offline --exact")).toEqual([
      [resolution, false],
    ]);
  });

  test("a cargo command through retry.sh is retried", () => {
    expect(cargo("bash scripts/retry.sh cargo test --locked")).toEqual([
      [resolution, true],
    ]);
  });

  test("a bare cargo build in a step fails the retry rule", () => {
    const report = check({
      [WORKFLOW]: workflow(`      - name: Lint
        run: cargo clippy --manifest-path Cargo.toml --locked -- -D warnings
`),
    });

    expect(report.errors).toEqual([
      `${WORKFLOW}: build: Lint: route ${resolution} (${WORKFLOW}) through scripts/retry.sh`,
      `${WORKFLOW}: build: Lint: ${resolution} (${WORKFLOW}) needs a step timeout-minutes`,
    ]);
  });

  test("a retried fetch then a frozen build passes", () => {
    const report = check({
      [WORKFLOW]: workflow(`      - name: Fetch Rust dependencies
        timeout-minutes: 10
        run: bash scripts/retry.sh cargo fetch --manifest-path Cargo.toml --locked
      - name: Lint
        run: cargo clippy --manifest-path Cargo.toml --frozen -- -D warnings
`),
    });

    expect(report.errors).toEqual([]);
  });

  const scoped = (jobEnv: string, stepEnv: string) => `name: Fixture
on: pull_request
jobs:
  build:
    runs-on: ubuntu-latest
    timeout-minutes: 10
${jobEnv}    steps:
      - name: Build
${stepEnv}        run: cargo build --locked
`;

  test("CARGO_NET_OFFLINE in the step or job env keeps cargo offline", () => {
    for (const source of [
      scoped("", `        env:\n          CARGO_NET_OFFLINE: "true"\n`),
      scoped(`    env:\n      CARGO_NET_OFFLINE: true\n`, ""),
    ]) {
      expect(check({ [WORKFLOW]: source }).errors).toEqual([]);
    }
  });

  test("a step env that turns CARGO_NET_OFFLINE off overrides the job", () => {
    const report = check({
      [WORKFLOW]: scoped(
        `    env:\n      CARGO_NET_OFFLINE: "true"\n`,
        `        env:\n          CARGO_NET_OFFLINE: "false"\n`,
      ),
    });

    expect(report.errors).toEqual([
      `${WORKFLOW}: build: Build: route ${resolution} (${WORKFLOW}) through scripts/retry.sh`,
      `${WORKFLOW}: build: Build: ${resolution} (${WORKFLOW}) needs a step timeout-minutes`,
    ]);
  });

  test("a package.json script run by name needs the step timeout", () => {
    const step = (timeout: string) =>
      workflow(`      - name: Install the docs MCP server
${timeout}        run: bash scripts/retry.sh bun run setup:mcp
`);
    const manifest = JSON.stringify({
      scripts: {
        "setup:mcp": "bun install --cwd .claude/mcp --frozen-lockfile",
      },
    });

    expect(
      check({ [WORKFLOW]: step(""), "package.json": manifest }).errors,
    ).toEqual([
      `${WORKFLOW}: build: Install the docs MCP server: bun install (package.json#setup:mcp) needs a step timeout-minutes`,
    ]);
    expect(
      check({
        [WORKFLOW]: step("        timeout-minutes: 5\n"),
        "package.json": manifest,
      }).errors,
    ).toEqual([]);
  });

  test("a package.json script run by name outside retry.sh fails", () => {
    const report = check({
      [WORKFLOW]: workflow(`      - name: Install the docs MCP server
        timeout-minutes: 5
        run: bun run setup:mcp
`),
      "package.json": JSON.stringify({
        scripts: { "setup:mcp": "bun install --cwd .claude/mcp" },
      }),
    });

    expect(report.errors).toEqual([
      `${WORKFLOW}: build: Install the docs MCP server: route bun install (package.json#setup:mcp) through scripts/retry.sh`,
    ]);
  });

  test("a package script a step invokes is scanned", () => {
    const report = check({
      [WORKFLOW]: workflow(`      - name: Prepare toolchain
        timeout-minutes: 10
        run: bash packages/engine/scripts/toolchain.sh
`),
      "packages/engine/scripts/toolchain.sh":
        "cargo fetch --locked --target wasm32-unknown-unknown\n",
    });

    expect(report.errors).toEqual([
      `${WORKFLOW}: build: Prepare toolchain: route cargo fetch/install (packages/engine/scripts/toolchain.sh) through scripts/retry.sh`,
    ]);
  });
});

describe("shell detection", () => {
  test("git network subcommands are fetches with or without global options", () => {
    for (const subcommand of ["clone", "fetch", "ls-remote", "pull"]) {
      expect(
        scanShell(`git ${subcommand} origin`, "git").map((fetch) => fetch.kind),
      ).toEqual([`git ${subcommand}`]);
      expect(
        scanShell(
          `git -c protocol.version=2 -C repo --no-pager --git-dir=.git --work-tree=. ${subcommand} origin`,
          "git",
        ).map((fetch) => fetch.kind),
      ).toEqual([`git ${subcommand}`]);
    }
  });

  test("git fetch through retry.sh counts as retried", () => {
    expect(
      scanShell("bash scripts/retry.sh git fetch origin main", "git").map(
        (fetch) => [fetch.kind, fetch.wrapped],
      ),
    ).toEqual([["git fetch", true]]);
  });

  test("quoted global option values with spaces still reveal the subcommand", () => {
    const command =
      'git -C "$directory" -c "http.extraheader=AUTHORIZATION: basic $auth" fetch --tags origin main';
    expect(
      scanShell(command, "git").map((fetch) => [fetch.kind, fetch.wrapped]),
    ).toEqual([["git fetch", false]]);
    expect(
      scanShell(`bash "$NETWORK_RETRY_SCRIPT" ${command}`, "git").map(
        (fetch) => [fetch.kind, fetch.wrapped],
      ),
    ).toEqual([["git fetch", true]]);
  });

  test("option values quoted inside a word still reveal the subcommand", () => {
    for (const command of [
      'git -c http.extraheader="Authorization: basic $auth" fetch origin main',
      'git --git-dir="repo with spaces/.git" fetch origin main',
    ]) {
      expect(
        scanShell(command, "git").map((fetch) => fetch.kind),
        command,
      ).toEqual(["git fetch"]);
    }
  });

  test("git commands without network access are not fetches", () => {
    expect(scanShell("git status\ngit rev-parse HEAD", "git")).toEqual([]);
  });

  test("loopback readiness probes are not fetches", () => {
    expect(
      scanShell(
        "until curl -fsS http://127.0.0.1:3000/health; do sleep 1; done",
        "probe",
      ),
    ).toEqual([]);
  });

  test("a hostname that only starts with a loopback name is remote", () => {
    expect(
      scanShell("curl -fsS http://localhost:3000/health", "probe"),
    ).toEqual([]);
    expect(
      scanShell(
        "curl -fsSL https://localhost.example.com/tool -o tool",
        "remote",
      ),
    ).toHaveLength(1);
  });

  test("curl with its own retry-all-errors budget counts as retried", () => {
    expect(
      scanShell(
        "curl --fail --retry 3 --retry-all-errors https://example.com",
        "native",
      ).map((fetch) => fetch.wrapped),
    ).toEqual([true]);
  });

  test("messages and comments that name a fetch are not commands", () => {
    expect(
      scanShell(
        'echo "run bun install first"\n# docker pull happens later\n',
        "prose",
      ),
    ).toEqual([]);
  });

  test("an apostrophe inside double quotes does not hide a substitution", () => {
    expect(
      scanShell(`echo "It's $(curl -fsSL https://example.com)"`, "quoted").map(
        (fetch) => [fetch.kind, fetch.wrapped],
      ),
    ).toEqual([["curl", false]]);
  });

  test("a versioned remote package runner is a fetch, a local binary is not", () => {
    expect(
      scanShell(
        "bunx turbo run build\nnpx cowsay@1.6.0 hi",
        "runner",
        new Set(["turbo"]),
      ).map((fetch) => fetch.kind),
    ).toEqual(["remote package runner"]);
  });
});

describe("package runners", () => {
  const manifests = {
    "package.json": JSON.stringify({ workspaces: ["packages/*"] }),
    "packages/tool/package.json": JSON.stringify({
      devDependencies: { turbo: "2.0.0" },
    }),
  };

  test("an unversioned package that is not a declared dependency is a fetch", () => {
    const report = check({
      ...manifests,
      [WORKFLOW]: workflow(`      - name: Greet
        run: npx cowsay hello
`),
    });

    expect(report.errors).toEqual([
      `${WORKFLOW}: build: Greet: route remote package runner (${WORKFLOW}) through scripts/retry.sh`,
      `${WORKFLOW}: build: Greet: remote package runner (${WORKFLOW}) needs a step timeout-minutes`,
    ]);
  });

  test("an unversioned declared dependency runs locally", () => {
    const report = check({
      ...manifests,
      [WORKFLOW]: workflow(`      - name: Build
        run: bunx turbo run build
`),
    });

    expect(report.errors).toEqual([]);
  });
});

describe("scripts and composite actions", () => {
  test("a script invoked through retry.sh is retried as a whole", () => {
    const report = check({
      [WORKFLOW]: workflow(`      - name: Install tool
        timeout-minutes: 2
        run: bash scripts/retry.sh bash scripts/install-tool.sh
`),
      "scripts/install-tool.sh":
        "curl -fsSL https://example.com/tool -o tool\n",
    });

    expect(report.errors).toEqual([]);
  });

  test("a fetch inside an invoked script needs the step timeout", () => {
    const report = check({
      [WORKFLOW]: workflow(`      - name: Install tool
        run: bash scripts/retry.sh bash scripts/install-tool.sh
`),
      "scripts/install-tool.sh":
        "curl -fsSL https://example.com/tool -o tool\n",
    });

    expect(report.errors).toEqual([
      `${WORKFLOW}: build: Install tool: curl (scripts/install-tool.sh) needs a step timeout-minutes`,
    ]);
  });

  test("an unretried fetch inside an invoked script fails", () => {
    const report = check({
      [WORKFLOW]: workflow(`      - name: Install tool
        timeout-minutes: 2
        run: bash scripts/install-tool.sh
`),
      "scripts/install-tool.sh":
        "curl -fsSL https://example.com/tool -o tool\n",
    });

    expect(report.errors).toEqual([
      `${WORKFLOW}: build: Install tool: route curl (scripts/install-tool.sh) through scripts/retry.sh`,
    ]);
  });

  test("a bare invocation after a retried one still reports the script's fetch", () => {
    const report = check({
      [WORKFLOW]: workflow(`      - name: Install tool
        timeout-minutes: 2
        run: |
          bash scripts/retry.sh bash scripts/install-tool.sh
          bash scripts/install-tool.sh
`),
      "scripts/install-tool.sh":
        "curl -fsSL https://example.com/tool -o tool\n",
    });

    expect(report.errors).toEqual([
      `${WORKFLOW}: build: Install tool: route curl (scripts/install-tool.sh) through scripts/retry.sh`,
    ]);
  });

  const tool = {
    "scripts/install-tool.sh": "curl -fsSL https://example.com/tool -o tool\n",
  };
  const retryError = `${WORKFLOW}: build: Install tool: route curl (scripts/install-tool.sh) through scripts/retry.sh`;
  const timeoutError = `${WORKFLOW}: build: Install tool: curl (scripts/install-tool.sh) needs a step timeout-minutes`;

  test("a script behind a negated if is an invocation", () => {
    const report = check({
      ...tool,
      [WORKFLOW]: workflow(`      - name: Install tool
        run: if ! bash scripts/install-tool.sh; then exit 1; fi
`),
    });

    expect(report.errors).toEqual([retryError, timeoutError]);
  });

  test("a script in a command substitution is an invocation", () => {
    const report = check({
      ...tool,
      [WORKFLOW]: workflow(`      - name: Install tool
        timeout-minutes: 2
        run: X=$(bash scripts/install-tool.sh)
`),
    });

    expect(report.errors).toEqual([retryError]);
  });

  test("a retried and a bare invocation joined by && report the bare one", () => {
    const report = check({
      ...tool,
      [WORKFLOW]: workflow(`      - name: Install tool
        timeout-minutes: 2
        run: bash scripts/retry.sh bash scripts/install-tool.sh && bash scripts/install-tool.sh
`),
    });

    expect(report.errors).toEqual([retryError]);
  });

  test("a curl in a substitution is not retried by an enclosing retry.sh", () => {
    const report = check({
      [WORKFLOW]: workflow(`      - name: Install tool
        timeout-minutes: 2
        run: bash scripts/retry.sh echo "$(curl -fsSL https://example.com/tool)"
`),
    });

    expect(report.errors).toEqual([
      `${WORKFLOW}: build: Install tool: route curl (${WORKFLOW}) through scripts/retry.sh`,
    ]);
  });

  test("a fetch script in a substitution is not retried by an enclosing retry.sh", () => {
    const report = check({
      ...tool,
      [WORKFLOW]: workflow(`      - name: Install tool
        timeout-minutes: 2
        run: bash scripts/retry.sh echo "\`bash scripts/install-tool.sh\`"
`),
    });

    expect(report.errors).toEqual([retryError]);
  });

  test("a substitution whose own command is retry.sh is retried", () => {
    const report = check({
      ...tool,
      [WORKFLOW]: workflow(`      - name: Install tool
        timeout-minutes: 2
        run: tool="$(bash scripts/retry.sh bash scripts/install-tool.sh)"
`),
    });

    expect(report.errors).toEqual([]);
  });

  test("a ./ script in a workflow step resolves from the repository root", () => {
    const report = check({
      ...tool,
      [WORKFLOW]: workflow(`      - name: Install tool
        run: bash ./scripts/install-tool.sh
`),
    });

    expect(report.errors).toEqual([retryError, timeoutError]);
  });

  test("a step working-directory resolves relative scripts", () => {
    const report = check({
      [WORKFLOW]: workflow(`      - name: Install tool
        timeout-minutes: 2
        working-directory: apps/web
        run: bash ./scripts/install-tool.sh
`),
      "apps/web/scripts/install-tool.sh":
        "curl -fsSL https://example.com/tool -o tool\n",
    });

    expect(report.errors).toEqual([
      `${WORKFLOW}: build: Install tool: route curl (apps/web/scripts/install-tool.sh) through scripts/retry.sh`,
    ]);
  });

  test("a workspace-anchored script resolves from the repository root", () => {
    const report = check({
      ...tool,
      [WORKFLOW]: workflow(`      - name: Install tool
        timeout-minutes: 2
        working-directory: apps/web
        run: bash "\${{ github.workspace }}/scripts/install-tool.sh"
`),
    });

    expect(report.errors).toEqual([retryError]);
  });

  test("a sourced library is followed", () => {
    const report = check({
      [WORKFLOW]: workflow(`      - name: Install tool
        timeout-minutes: 2
        run: source scripts/lib.sh
`),
      "scripts/lib.sh": "curl -fsSL https://example.com/tool -o tool\n",
    });

    expect(report.errors).toEqual([
      `${WORKFLOW}: build: Install tool: route curl (scripts/lib.sh) through scripts/retry.sh`,
    ]);
  });

  test("a script path in a case pattern is data, not an invocation", () => {
    const report = check({
      [WORKFLOW]: workflow(`      - name: Scope
        run: |
          case "$file" in
            docs/*|scripts/install-tool.sh) echo hit ;;
          esac
`),
      "scripts/install-tool.sh":
        "curl -fsSL https://example.com/tool -o tool\n",
    });

    expect(report.errors).toEqual([]);
  });

  test("a composite action that fetches needs the caller's step timeout", () => {
    const files = {
      ".github/actions/tool/action.yml": `name: Tool
runs:
  using: composite
  steps:
    - name: Install
      shell: bash
      run: bash "$GITHUB_ACTION_PATH/install.sh"
`,
      ".github/actions/tool/install.sh":
        'retry="$(dirname "$0")/../../../scripts/retry.sh"\nbash "$retry" curl -fsSL https://example.com/tool\n',
    };
    const report = check({
      ...files,
      [WORKFLOW]: workflow(`      - name: Install tool
        uses: ./.github/actions/tool
`),
    });

    expect(report.errors).toEqual([
      `${WORKFLOW}: build: Install tool: curl (.github/actions/tool/install.sh) needs a step timeout-minutes`,
    ]);
  });

  test.each([
    `"$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"`,
    `"\${BASH_SOURCE[0]%/*}"`,
  ])("a script-directory variable resolves sibling scripts (%s)", (here) => {
    const files = {
      ".github/actions/tool/fetch.sh": `here=${here}\nbash "$here/../../../scripts/retry.sh" bash "$here/fetch-once.sh" "$@"\n`,
      ".github/actions/tool/fetch-once.sh":
        "curl -fsSL https://example.com/tool -o tool\n",
    };

    expect(
      check({
        ...files,
        [WORKFLOW]: workflow(`      - name: Fetch tool
        run: bash .github/actions/tool/fetch.sh
`),
      }).errors,
    ).toEqual([
      `${WORKFLOW}: build: Fetch tool: curl (.github/actions/tool/fetch-once.sh) needs a step timeout-minutes`,
    ]);
    expect(
      check({
        ...files,
        [WORKFLOW]: workflow(`      - name: Fetch tool
        timeout-minutes: 5
        run: bash .github/actions/tool/fetch.sh
`),
      }).errors,
    ).toEqual([]);
  });

  test("a composite step working-directory resolves relative scripts", () => {
    const report = check({
      ".github/actions/tool/action.yml": `name: Tool
runs:
  using: composite
  steps:
    - name: Install
      shell: bash
      working-directory: apps/web
      run: bash ./scripts/install-tool.sh
`,
      "apps/web/scripts/install-tool.sh":
        "curl -fsSL https://example.com/tool -o tool\n",
      [WORKFLOW]: workflow(`      - name: Install tool
        uses: ./.github/actions/tool
`),
    });

    expect(report.errors.toSorted()).toEqual(
      [
        ".github/actions/tool/action.yml: Install: route curl (apps/web/scripts/install-tool.sh) through scripts/retry.sh",
        `${WORKFLOW}: build: Install tool: curl (apps/web/scripts/install-tool.sh) needs a step timeout-minutes`,
      ].toSorted(),
    );
  });
});

describe("retry budgets", () => {
  const ARTIFACT_SCRIPT = "scripts/download-run-artifact.sh";
  const artifactScript = readFileSync(ARTIFACT_SCRIPT, "utf-8");
  // A step keeps a minute of its own beside the retries it waits for.
  const minutes = (ms: number) => Math.ceil((ms + STEP_HEADROOM_MS) / 60_000);
  const imagePull = IMAGE_MODE_BUDGET_MS["--pull-images"];
  const browserImage =
    IMAGE_MODE_BUDGET_MS["--image"] +
    IMAGE_MODE_BUDGET_MS["--pull-large-image"];
  const RUN_IN_IMAGE = ".github/actions/setup-playwright/run-in-image.sh";
  const runInImage = readFileSync(RUN_IN_IMAGE, "utf-8");

  test("a step whose deadline cuts a pull's retries short fails with the minimum", () => {
    const report = check({
      [WORKFLOW]: workflow(`      - name: Start services
        timeout-minutes: ${String(minutes(imagePull) - 1)}
        run: bun scripts/ci-service-images.ts --pull-images "$IMAGE"
`),
    });

    expect(report.errors).toEqual([
      `${WORKFLOW}: build: Start services: pinned image work (--pull-images) (${WORKFLOW}) retries for up to ${String(Math.round(imagePull / 1000))} s; declare a numeric timeout-minutes of at least ${String(minutes(imagePull))} (the retries plus a minute of its own work) so a retry is never cut short`,
    ]);
  });

  test("a step that outlasts the pull's retries passes", () => {
    const report = check({
      [WORKFLOW]: workflow(`      - name: Start services
        timeout-minutes: ${String(minutes(imagePull))}
        run: image=$(bun .workflow-tooling/scripts/ci-service-images.ts --pull-images "$IMAGE")
`),
    });

    expect(report.errors).toEqual([]);
  });

  test("the image script called through a variable is still a budgeted call", () => {
    const report = check({
      [WORKFLOW]: workflow(`      - name: Start services
        timeout-minutes: 1
        run: bun "$IMAGES_SCRIPT" --pull-images "$IMAGE"
`),
    });

    expect(report.errors).toEqual([
      expect.stringContaining(
        "Start services: pinned image work (--pull-images)",
      ),
    ]);
  });

  test("a docker flag of the same name is not the image script", () => {
    for (const run of [
      "docker buildx build --pull --tag app .",
      'docker buildx build --tag "$IMAGE" --pull .',
    ]) {
      const report = check({
        [WORKFLOW]: workflow(`      - name: Build
        timeout-minutes: 1
        run: ${run}
`),
      });

      expect(report.errors, run).toEqual([]);
    }
  });

  test("a variable bun runs with options before it is still the image script", () => {
    const report = check({
      [WORKFLOW]: workflow(`      - name: Start services
        timeout-minutes: 1
        run: bun --no-install "\${IMAGES_SCRIPT}" --pull-images "$IMAGE"
`),
    });

    expect(report.errors).toEqual([
      expect.stringContaining(
        "Start services: pinned image work (--pull-images)",
      ),
    ]);
  });

  test("an expression deadline cannot be checked, so a budgeted step needs a number", () => {
    const report = check({
      [WORKFLOW]: workflow(`      - name: Start services
        timeout-minutes: \${{ fromJSON(env.MINUTES) }}
        run: bun scripts/ci-service-images.ts --pull-images "$IMAGE"
`),
    });

    expect(report.errors).toEqual([
      expect.stringContaining("declare a numeric timeout-minutes"),
    ]);
  });

  test.each([
    [minutes(browserImage) - 1, 1],
    [minutes(browserImage), 0],
  ])(
    "a script entry's budget is the calls in its body: a job deadline of %i minutes gives %i violations",
    (jobMinutes, count) => {
      const report = check({
        [RUN_IN_IMAGE]: runInImage,
        [WORKFLOW]: `name: Fixture
on: pull_request
jobs:
  build:
    runs-on: ubuntu-latest
    timeout-minutes: ${String(jobMinutes)}
    steps:
      - name: Pull browser image
        run: bash "$GITHUB_WORKSPACE/.github/actions/setup-playwright/run-in-image.sh" --prepare
      - name: Use browser image
        timeout-minutes: 1
        run: bash "$GITHUB_WORKSPACE/.github/actions/setup-playwright/run-in-image.sh" bun test
`,
      });

      expect(report.errors).toHaveLength(count);
      for (const error of report.errors) {
        expect(error).toStartWith(
          `${WORKFLOW}: build: Pull browser image: run-in-image.sh --prepare (${WORKFLOW})`,
        );
        expect(error).toContain(
          `up to ${String(Math.round(browserImage / 1000))} s`,
        );
      }
    },
  );

  test("calls in a composite action and the caller's own run add up", () => {
    const files = {
      ".github/actions/stack/action.yml": `name: Stack
runs:
  using: composite
  steps:
    - name: Pull
      shell: bash
      run: bun scripts/ci-service-images.ts --pull-compose docker-compose.yml postgres
    - name: Download build
      shell: bash
      run: bash scripts/download-run-artifact.sh --name web-build --path dist
`,
      [ARTIFACT_SCRIPT]: artifactScript,
    };
    const budget =
      IMAGE_MODE_BUDGET_MS["--pull-compose"] +
      artifactDownloadBudgetMs(artifactScript, "--name web-build");
    const report = check({
      ...files,
      [WORKFLOW]: workflow(`      - name: Setup stack
        timeout-minutes: ${String(minutes(budget) - 1)}
        uses: ./.github/actions/stack
`),
    });

    expect(report.errors).toEqual([
      `${WORKFLOW}: build: Setup stack: pinned image work (--pull-compose) (.github/actions/stack/action.yml), run artifact download (.github/actions/stack/action.yml) retries for up to ${String(Math.round(budget / 1000))} s; declare a numeric timeout-minutes of at least ${String(minutes(budget))} (the retries plus a minute of its own work) so a retry is never cut short`,
    ]);
  });

  test("the job's first browser image call pulls it, even nested and offline", () => {
    const files = {
      [RUN_IN_IMAGE]: runInImage,
      ".github/actions/browsers/action.yml": `name: Browsers
runs:
  using: composite
  steps:
    - name: Verify
      shell: bash
      run: |
        bash "$GITHUB_WORKSPACE/.github/actions/setup-playwright/run-in-image.sh" --offline \\
          bash verify.sh
`,
    };
    const steps = (first: string, second: string) => `name: Fixture
on: pull_request
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: First
        timeout-minutes: ${first}
        uses: ./.github/actions/browsers
      - name: Second
        timeout-minutes: ${second}
        run: bash "$GITHUB_WORKSPACE/.github/actions/setup-playwright/run-in-image.sh" bun test
`;

    expect(
      check({
        ...files,
        [WORKFLOW]: steps(String(minutes(browserImage) - 1), "1"),
      }).errors,
    ).toEqual([
      expect.stringContaining(
        `${WORKFLOW}: build: First: run-in-image.sh (.github/actions/browsers/action.yml)`,
      ),
    ]);
    // A later call finds the image the first one pulled.
    expect(
      check({ ...files, [WORKFLOW]: steps(String(minutes(browserImage)), "1") })
        .errors,
    ).toEqual([]);
  });

  test("an explicit prepare pays for the pull even after an earlier call", () => {
    // The earlier call may have been skipped, so the prepare may pull.
    const report = check({
      [RUN_IN_IMAGE]: runInImage,
      [WORKFLOW]: `name: Fixture
on: pull_request
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: First
        if: matrix.mode == 'a'
        timeout-minutes: ${String(minutes(browserImage))}
        run: bash "$GITHUB_WORKSPACE/.github/actions/setup-playwright/run-in-image.sh" bun test
      - name: Second
        timeout-minutes: 1
        run: bash "$GITHUB_WORKSPACE/.github/actions/setup-playwright/run-in-image.sh" --prepare
`,
    });

    expect(report.errors).toEqual([
      expect.stringContaining(
        `${WORKFLOW}: build: Second: run-in-image.sh --prepare`,
      ),
    ]);
  });

  test("a step deadline never extends a shorter job deadline", () => {
    const job = (jobMinutes: number) => `name: Fixture
on: pull_request
jobs:
  build:
    runs-on: ubuntu-latest
    timeout-minutes: ${String(jobMinutes)}
    steps:
      - name: Start services
        timeout-minutes: ${String(minutes(imagePull) + 3)}
        run: bun scripts/ci-service-images.ts --pull-images "$IMAGE"
`;

    expect(check({ [WORKFLOW]: job(minutes(imagePull) - 1) }).errors).toEqual([
      `${WORKFLOW}: build: Start services: pinned image work (--pull-images) (${WORKFLOW}) retries for up to ${String(Math.round(imagePull / 1000))} s; its job needs a numeric timeout-minutes of at least ${String(minutes(imagePull))} too, since a step deadline never extends the job's`,
    ]);
    expect(check({ [WORKFLOW]: job(minutes(imagePull)) }).errors).toEqual([]);
  });

  test("a build counts the trusted stages of the Dockerfile it names", () => {
    expect(buildBudgetMs("apps/api/Dockerfile")).toBe(
      buildBudgetMs("apps/web/Dockerfile") +
        trustedStageCount("apps/api/Dockerfile") *
          IMAGE_MODE_BUDGET_MS["--pull-stage-images"],
    );
    expect(trustedStageCount("apps/api/Dockerfile")).toBeGreaterThan(0);
    // A Dockerfile named only by a variable is assumed to have the most.
    expect(IMAGE_MODE_BUDGET_MS["--build"]).toBe(buildBudgetMs(undefined));
    expect(buildBudgetMs(undefined)).toBeGreaterThanOrEqual(
      buildBudgetMs("apps/api/Dockerfile"),
    );
  });

  test("an artifact download's worst case follows the script's attempts, pauses and listing", () => {
    // Attempts of 60, 120 and 180 s, each with 10 s of kill grace, and
    // 5 + 15 s of pauses; a pattern adds the listing under the first bound.
    expect(artifactDownloadBudgetMs(artifactScript, "--name a")).toBe(
      (70 + 130 + 190 + 20) * 1000,
    );
    expect(artifactDownloadBudgetMs(artifactScript, "--pattern 'a-*'")).toBe(
      (70 + 70 + 130 + 190 + 20) * 1000,
    );
    expect(() => artifactDownloadBudgetMs("#!/bin/bash\n", "--name a")).toThrow(
      "changed shape",
    );
  });

  test("a workflow cannot override the download settings the budget reads", () => {
    const report = check({
      [WORKFLOW]: workflow(`      - name: Download build
        timeout-minutes: 30
        env:
          ARTIFACT_DOWNLOAD_ATTEMPT_SECONDS: "600"
        run: bash scripts/download-run-artifact.sh --name web-build --path dist
`),
      [ARTIFACT_SCRIPT]: artifactScript,
    });

    expect(report.errors).toEqual([
      `${WORKFLOW}: sets an artifact download attempt or pause; change the defaults in ${ARTIFACT_SCRIPT} instead, so the step budgets read them`,
    ]);
  });

  test("a script that pulls without a budget entry fails, even unused", () => {
    const report = check({
      "tools/new-pull.sh":
        '#!/bin/bash\nimage=$(bun "$here/../scripts/ci-service-images.ts" --pull-images "$1")\n',
    });

    expect(report.errors).toEqual([
      "tools/new-pull.sh: runs pinned image work (--pull-images); add the script to BUDGETED_CALLS in scripts/check-ci-network-steps.ts",
    ]);
  });

  test("every image script mode that reaches the network has a budget", () => {
    // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- a census of the modes the script compares by name; it exports no list
    const source = readFileSync("scripts/ci-service-images.ts", "utf-8");
    const modes = new Set(
      [...source.matchAll(/mode [!=]== "(--[\w-]+)"/gu)].flatMap(([, mode]) =>
        mode === undefined ? [] : [mode],
      ),
    );
    expect([...modes].toSorted(compareCodeUnit)).toEqual(
      [...Object.keys(IMAGE_MODE_BUDGET_MS), ...LOCAL_IMAGE_MODES].toSorted(
        compareCodeUnit,
      ),
    );
  });
});

describe("checkout retry budget", () => {
  type CheckoutJob = {
    limit: number | string | undefined;
    checkoutLimit?: number;
    always?: readonly number[];
    conditional?: readonly number[];
    steps?: readonly Record<string, unknown>[];
  };

  const CHECKOUT = `${RETRYING_CHECKOUT_ACTION}1213d3f5eba28aa3c223dfc67b94fbd28b90d83b`;

  const job = ({
    limit,
    checkoutLimit,
    always = [],
    conditional = [],
    steps: extra = [],
  }: CheckoutJob) => {
    const steps = [
      {
        name: "Checkout",
        uses: CHECKOUT,
        "timeout-minutes": checkoutLimit,
      },
      ...always.map((minutes) => ({
        name: `Always ${String(minutes)}`,
        run: "true",
        "timeout-minutes": minutes,
      })),
      ...conditional.map((minutes) => ({
        name: `Conditional ${String(minutes)}`,
        if: "github.event_name == 'merge_group'",
        run: "true",
        "timeout-minutes": minutes,
      })),
      ...extra,
    ];
    return check({
      [WORKFLOW]: JSON.stringify({
        on: "pull_request",
        jobs: {
          build: {
            "runs-on": "ubuntu-latest",
            "timeout-minutes": limit,
            steps,
          },
        },
      }),
    }).errors;
  };

  test.each<{
    name: string;
    job: Omit<CheckoutJob, "limit">;
    needed: number;
  }>([
    { name: "no other deadline", job: {}, needed: 7 },
    {
      name: "every unconditional deadline",
      job: { always: [5, 20] },
      needed: 32,
    },
    {
      name: "only the longest conditional deadline",
      job: { always: [5], conditional: [10, 20] },
      needed: 32,
    },
  ])("a job holds one retry beside $name", ({ job: fixture, needed }) => {
    expect(CHECKOUT_RETRY_MINUTES).toBe(6);
    expect(job({ ...fixture, limit: needed })).toEqual([]);
    expect(job({ ...fixture, limit: needed - 1 })).toEqual([
      expect.stringContaining(
        `build: Checkout: the job needs a numeric timeout-minutes of at least ${String(needed)}`,
      ),
    ]);
  });

  test("a deadline on the checkout itself holds the retry too", () => {
    const limit = 60;
    expect(job({ limit, checkoutLimit: CHECKOUT_RETRY_MINUTES })).toEqual([]);
    expect(job({ limit, checkoutLimit: CHECKOUT_RETRY_MINUTES - 1 })).toEqual([
      expect.stringContaining("drop the step's timeout-minutes"),
    ]);
  });

  test("a checkout with a download limit needs time for that and one more", () => {
    const pair = (seconds: unknown, minutes: number) =>
      check({
        [WORKFLOW]: JSON.stringify({
          on: "pull_request",
          jobs: {
            build: {
              "runs-on": "ubuntu-latest",
              "timeout-minutes": 60,
              steps: ["Checkout", "Retry checkout"].map((name, index) => ({
                name,
                ...(index === 1 && {
                  if: "steps.checkout.outcome != 'success'",
                }),
                uses: CHECKOUT,
                "timeout-minutes": minutes,
                with: {
                  filter: "",
                  "first-attempt-timeout-seconds": seconds,
                },
              })),
            },
          },
        }),
      }).errors;

    expect(pair("60", 3)).toEqual([]);
    expect(pair("100", 3)).toEqual([]);
    expect(pair("101", 3)).toHaveLength(1);
    for (const unlimited of ["0", `\${{ inputs.seconds }}`, undefined]) {
      expect(pair(unlimited, 3)).toHaveLength(1);
      expect(pair(unlimited, CHECKOUT_RETRY_MINUTES)).toEqual([]);
    }
  });

  test("a job holds the deadlines of all its checkouts", () => {
    const limited = (minutes: number, condition?: string) => ({
      name: "Checkout",
      uses: CHECKOUT,
      if: condition,
      "timeout-minutes": minutes,
      with: { "first-attempt-timeout-seconds": "60" },
    });
    const errors = (limit: number | undefined, steps: readonly object[]) =>
      check({
        [WORKFLOW]: JSON.stringify({
          on: "pull_request",
          jobs: {
            build: {
              "runs-on": "ubuntu-latest",
              "timeout-minutes": limit,
              steps,
            },
          },
        }),
      }).errors;
    const retry = limited(3, "steps.checkout.outcome != 'success'");

    expect(errors(1, [limited(3)])).toEqual([
      expect.stringContaining("timeout-minutes of at least 4: 3 for its"),
    ]);
    expect(errors(3, [limited(3)])).toHaveLength(1);
    expect(errors(4, [limited(3)])).toEqual([]);
    expect(errors(6, [limited(3), retry])).toHaveLength(1);
    expect(errors(7, [limited(3), retry])).toEqual([]);
    expect(errors(undefined, [limited(3), retry])).toEqual([]);
  });

  test("a checkout with a deadline counts beside one without", () => {
    const steps = [
      {
        name: "Checkout sources",
        uses: CHECKOUT,
        "timeout-minutes": 3,
        with: { "first-attempt-timeout-seconds": "60" },
      },
    ];
    const needed = CHECKOUT_RETRY_MINUTES + 3 + 1;
    expect(job({ limit: needed, steps })).toEqual([]);
    expect(job({ limit: needed - 1, steps })).toHaveLength(1);
  });

  test("the measured shard deadline counts with its longest value", () => {
    const steps = [
      {
        name: "Shard",
        run: "true",
        "timeout-minutes": `\${{ fromJSON(steps.e2e-budget.outputs.minutes) }}`,
      },
    ];
    const longest = longestShardBudgetMinutes(E2E_SHARD_COUNT);
    const needed = CHECKOUT_RETRY_MINUTES + longest + 1;
    expect(job({ limit: needed, steps })).toEqual([]);
    expect(job({ limit: needed - 1, steps })).toHaveLength(1);
  });

  test("a job without a deadline passes and an expression does not", () => {
    expect(job({ limit: undefined })).toEqual([]);
    expect(job({ limit: `\${{ inputs.minutes }}` })).toHaveLength(1);
  });

  test.each([
    {
      name: "an expression",
      step: {
        name: "Unread",
        run: "true",
        "timeout-minutes": `\${{ inputs.minutes }}`,
      },
      label: "Unread",
    },
    {
      name: "a conditional expression",
      step: {
        name: "Unread",
        if: "always()",
        run: "true",
        "timeout-minutes": `\${{ inputs.minutes }}`,
      },
      label: "Unread",
    },
    {
      name: "a parallel group",
      step: {
        parallel: [{ name: "Grouped", run: "true", "timeout-minutes": 5 }],
      },
      label: "step 2",
    },
    {
      name: "a parallel group with a checkout",
      step: { parallel: [{ name: "Grouped", uses: CHECKOUT }] },
      label: "step 2",
    },
  ])("a job deadline beside $name cannot be checked", ({ step, label }) => {
    expect(job({ limit: 300, steps: [step] })).toEqual([
      expect.stringContaining(
        `build: ${label}: the job's deadline must hold one checkout retry beside this step`,
      ),
    ]);
    expect(job({ limit: undefined, steps: [step] })).toEqual([]);
  });

  test.each([2, `\${{ inputs.minutes }}`])(
    "a grouped checkout's deadline of %p is too short without a job deadline",
    (minutes) => {
      const grouped = {
        name: "Grouped",
        uses: CHECKOUT,
        "timeout-minutes": minutes,
      };
      expect(
        job({ limit: undefined, steps: [{ parallel: [grouped] }] }),
      ).toEqual([
        expect.stringContaining("build: step 2: one checkout retry takes"),
      ]);
    },
  );
});

describe("allowlist", () => {
  const bare = {
    [WORKFLOW]: workflow(`      - name: Send alert
        timeout-minutes: 2
        run: curl -X POST https://example.com/hook
`),
  };

  test("an allowlisted violation passes", () => {
    const report = check(bare, [`${WORKFLOW}#build#Send alert#retry`]);

    expect(report).toEqual({ errors: [], allowlisted: 1 });
  });

  test("a stale allowlist entry fails so the list only shrinks", () => {
    const report = check(
      {
        [WORKFLOW]: workflow(`      - name: Send alert
        timeout-minutes: 2
        run: bash scripts/retry.sh curl https://example.com/feed
`),
      },
      [`${WORKFLOW}#build#Send alert#retry`],
    );

    expect(report.errors).toEqual([
      `scripts/ci-network-steps-allowlist.json: stale entry ${WORKFLOW}#build#Send alert#retry; the step complies or is gone, so delete the entry`,
    ]);
  });

  test("every entry needs a reason", () => {
    expect(() =>
      parseAllowlist(
        JSON.stringify([
          { id: `${WORKFLOW}#build#Send alert#retry`, reason: " " },
        ]),
        "fixture",
      ),
    ).toThrow("reason is required");
  });

  test("duplicate entries fail", () => {
    const entry = { id: `${WORKFLOW}#build#Send alert#retry`, reason: "Why." };
    expect(() =>
      parseAllowlist(JSON.stringify([entry, entry]), "fixture"),
    ).toThrow("duplicate entry");
  });
});

describe("docker container pull policy", () => {
  test.each([
    [
      "docker run without --pull",
      'docker run --detach --name fixture "$IMAGE"',
      "docker run",
    ],
    [
      "docker container run without --pull",
      'docker container run --rm "$IMAGE" true',
      "docker run",
    ],
    [
      "docker create without --pull",
      'docker create --name fixture "$IMAGE"',
      "docker create",
    ],
    [
      "docker container create without --pull",
      'docker container create "$IMAGE"',
      "docker create",
    ],
    [
      "docker compose up without --pull",
      "docker compose --profile dev up -d postgres",
      "docker compose up",
    ],
    [
      "docker compose run without --pull",
      "docker compose run --rm rustfs-setup",
      "docker compose run",
    ],
    [
      "docker compose create without --pull",
      "docker compose create postgres",
      "docker compose create",
    ],
    [
      "docker-compose up without --pull",
      "docker-compose up -d postgres",
      "docker compose up",
    ],
    [
      "multi-line docker run without --pull",
      'docker run --rm \\\n          --name fixture "$IMAGE" 2>&1',
      "docker run",
    ],
  ])("refuses %s", (_label, command, kind) => {
    const report = check({
      [WORKFLOW]: workflow(`      - name: Start fixture
        run: |
          ${command}
`),
    });

    expect(report.errors).toEqual([
      `${WORKFLOW}: build: Start fixture: ${kind} (${WORKFLOW}) must pass --pull=never; pull the image first with scripts/ci-service-images.ts`,
    ]);
  });

  test("refuses docker run without --pull inside an invoked script", () => {
    const report = check({
      [WORKFLOW]: workflow(`      - name: Start fixture
        run: bash scripts/start-fixture.sh
`),
      "scripts/start-fixture.sh":
        '#!/usr/bin/env bash\ndocker run --rm "$IMAGE" true\n',
    });

    expect(report.errors).toEqual([
      `${WORKFLOW}: build: Start fixture: docker run (scripts/start-fixture.sh) must pass --pull=never; pull the image first with scripts/ci-service-images.ts`,
      "scripts/start-fixture.sh: docker run (scripts/start-fixture.sh) must pass --pull=never; pull the image first with scripts/ci-service-images.ts",
    ]);
  });

  test("refuses docker run without --pull in a tracked .sh file", () => {
    const report = check({
      [WORKFLOW]: workflow(`      - name: Check
        run: true
`),
      "scripts/uninvoked-fixture.sh":
        '#!/usr/bin/env bash\ndocker run --rm "$IMAGE" true\n',
    });

    expect(report.errors).toEqual([
      "scripts/uninvoked-fixture.sh: docker run (scripts/uninvoked-fixture.sh) must pass --pull=never; pull the image first with scripts/ci-service-images.ts",
    ]);
  });

  test("refuses docker run without --pull inside a package.json script", () => {
    const report = check({
      "package.json": JSON.stringify({
        scripts: { fixture: "docker run --rm alpine true" },
      }),
      [WORKFLOW]: workflow(`      - name: Start fixture
        run: bun run fixture
`),
    });

    expect(report.errors).toEqual([
      `${WORKFLOW}: build: Start fixture: docker run (package.json#fixture) must pass --pull=never; pull the image first with scripts/ci-service-images.ts`,
    ]);
  });

  test("accepts every command form with --pull, continuations, 2>&1, arrays, and comments", () => {
    const report = check({
      [WORKFLOW]: workflow(`      - name: Start fixture
        run: |
          # docker run alpine
          docker run --pull=never --detach --name a "$IMAGE" 2>&1
          docker container run --pull never --rm "$IMAGE" true
          docker create --pull=never --name c "$IMAGE"
          docker container create --pull=never "$IMAGE"
          docker compose --profile dev up --pull never -d --wait postgres 2>&1
          docker compose --profile dev run --pull never --rm --no-deps rustfs-setup
          docker compose create --pull never postgres
          docker-compose up --pull never -d postgres
          docker compose "\${compose_files[@]}" -p "$proj" up --pull never -d postgres
          docker run \\
            --pull=never \\
            --rm "$IMAGE" true 2>&1
          docker compose --profile dev down --volumes --remove-orphans
`),
    });

    expect(report.errors).toEqual([]);
  });
});

// A guard that reads another commit must not take a failed read for a missing
// file or an empty history. Each case runs the real guard in a blobless clone
// whose remote is unreachable, so the reads it needs fail.
import { afterAll, describe, expect, test } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  commitFiles,
  createOrigin,
  fixtureGit,
  runIn,
  unreachableBloblessClone,
} from "./blobless-clone.test-support";
import { checkPublishedVersions } from "./check-published-versions";
import type { GitRunner } from "./promoted-cli-target";
import { workflowJobSteps, workflowStepByName } from "./workflow-steps";

const SCRIPTS = import.meta.dirname;
const REPO_ROOT = path.dirname(SCRIPTS);
const roots: string[] = [];

afterAll(() => {
  for (const root of roots) {
    rmSync(root, { force: true, recursive: true });
  }
});

const temporaryRoot = () => {
  const root = mkdtempSync(path.join(tmpdir(), "history-reads-"));
  roots.push(root);
  return root;
};

/** A guard that finds its repository from its own path, with its imports. */
const copySources = (origin: string, files: readonly string[]) => {
  for (const file of files) {
    const destination = path.join(origin, file);
    mkdirSync(path.dirname(destination), { recursive: true });
    copyFileSync(path.join(REPO_ROOT, file), destination);
  }
};

const script = (name: string) => path.join(SCRIPTS, name);

describe("published versions", () => {
  const DAY = 86_400;
  const manifest = (name: string, version: string) =>
    `${JSON.stringify({ name: `@stll/${name}`, version }, null, 2)}\n`;
  const runnerIn =
    (cwd: string): GitRunner =>
    (args) =>
      runIn(cwd, ["git", ...args]);
  const headTime = (cwd: string) =>
    Number(fixtureGit(cwd, ["show", "-s", "--format=%ct", "HEAD"]));

  const check = async (
    cwd: string,
    directory: "cli" | "fetch",
    now: number,
  ) => {
    const lines: string[] = [];
    const failed = await checkPublishedVersions({
      ref: "origin/main",
      registry: "https://registry.invalid",
      timeoutMs: 50,
      now,
      directories: [directory],
      gitRunner: runnerIn(cwd),
      promotionFetch: async () =>
        Response.json(
          [
            { tag: "v1.1.0", age: 60 },
            { tag: "v1.0.0", age: 5 * DAY },
          ].map(({ tag, age }) => ({
            tag_name: tag,
            draft: false,
            prerelease: false,
            published_at: new Date((now - age) * 1000).toISOString(),
          })),
        ),
      registryFetch: async () => Response.json({ version: "0.1.0" }),
      log: (line) => {
        lines.push(line);
      },
    });
    return { failed, lines };
  };

  const fixture = () => {
    const root = temporaryRoot();
    const origin = createOrigin(root);
    commitFiles(origin, {
      "packages/cli/package.json": manifest("cli", "0.2.0"),
      "packages/fetch/package.json": manifest("fetch", "0.1.0"),
    });
    fixtureGit(origin, ["tag", "v1.0.0"]);
    // The same CLI version, re-promoted: its grace runs from v1.0.0.
    commitFiles(origin, {
      "packages/cli/package.json": `${manifest("cli", "0.2.0")}\n`,
    });
    fixtureGit(origin, ["tag", "v1.1.0"]);
    commitFiles(origin, {
      "packages/fetch/package.json": manifest("fetch", "0.2.0"),
    });
    return { root, origin };
  };

  test("an unreadable history names the revision and the fetch; a fetched one is read", async () => {
    const { root, origin } = fixture();
    const { clone, whileReachable } = unreachableBloblessClone(root, origin);
    const now = headTime(clone);

    const unread = await check(clone, "fetch", now);
    expect(unread.failed).toBe(true);
    expect(unread.lines.at(0)).toContain(
      "cannot read the history of packages/fetch/package.json at origin/main",
    );
    expect(unread.lines.at(0)).toContain(
      "bun scripts/check-published-versions.ts --prefetch",
    );
    expect(unread.lines.at(-1)).toBe(
      "journey registry-@stll/fetch failed contract_error",
    );

    const prefetched = whileReachable(() =>
      runIn(clone, [
        "bun",
        script("check-published-versions.ts"),
        "--prefetch",
      ]),
    );
    expect(prefetched.exitCode, prefetched.stderr).toBe(0);
    expect((await check(clone, "fetch", now)).lines).toEqual([
      "journey registry-@stll/fetch skipped publish_pending",
    ]);
    // Read in full, and without a bump in the window: an empty history.
    expect((await check(clone, "fetch", now + 2 * DAY)).lines).toEqual([
      "journey registry-@stll/fetch failed version_mismatch",
    ]);
    // The release manifests came with the same prefetch.
    expect((await check(clone, "cli", now)).lines.at(-1)).toBe(
      "journey registry-@stll/cli failed publish_lagging",
    );
  });

  test("an unreadable earlier release does not renew the publication grace", async () => {
    const { root, origin } = fixture();
    const { clone } = unreachableBloblessClone(root, origin);
    // HEAD still holds v1.1.0's manifest; v1.0.0's is missing.
    const { failed, lines } = await check(clone, "cli", headTime(clone));
    expect(failed).toBe(true);
    expect(lines.at(0)).toContain(
      "cannot read v1.0.0:packages/cli/package.json",
    );
  });

  test("a shallow history is cut off, not empty", async () => {
    const { root, origin } = fixture();
    const shallow = path.join(root, "shallow");
    fixtureGit(root, [
      "clone",
      "--quiet",
      "--depth=1",
      `file://${origin}`,
      shallow,
    ]);
    const { failed, lines } = await check(shallow, "fetch", headTime(shallow));
    expect(failed).toBe(true);
    expect(lines.at(0)).toContain("git fetch --unshallow");
  });
});

test("an entry the promoted release cannot be read for is not one it lacks", () => {
  const root = temporaryRoot();
  const origin = createOrigin(root);
  const entry = "apps/api/src/db/online-migration-entries/fixture.ts";
  const body = (lifecycle: string) =>
    `export default {\n  lifecycle: "${lifecycle}",\n};\n`;
  commitFiles(origin, {
    [entry]: body("pending"),
    "apps/landing/src/data/changelog-release-dates.json": `${JSON.stringify({ "v1.0.0": "2026-01-01T00:00:00Z" })}\n`,
    "scripts/online-migration-lifecycle-exemptions.json": `${JSON.stringify({
      entries: { [entry]: "Finalized before the release that carries it." },
    })}\n`,
  });
  fixtureGit(origin, ["tag", "v1.0.0"]);
  commitFiles(origin, { [entry]: body("finalized") });
  const command = ["bun", script("check-online-migration-lifecycle.ts")];
  // With every object, the guard finds the exemption has lapsed.
  expect(runIn(origin, command).stderr).toContain("remove its exemption");

  const { clone } = unreachableBloblessClone(root, origin);
  const unread = runIn(clone, command);
  expect(unread.exitCode).not.toBe(0);
  expect(unread.stderr).toContain(`Cannot read ${entry} at refs/tags/v1.0.0`);
  expect(unread.stderr).toContain("scripts/prefetch-comparison-objects.sh");
});

// The record gains a release only with the next one. The finalize check relies
// on that delay: it never looks at whether the online drain has finished, so
// a release production already serves must not count before it is recorded.
test("an entry stays pending until the release record names its release", () => {
  const root = temporaryRoot();
  const origin = createOrigin(root);
  const entry = "apps/api/src/db/online-migration-entries/fixture.ts";
  const record = "apps/landing/src/data/changelog-release-dates.json";
  const body = (lifecycle: string) =>
    `export default {\n  lifecycle: "${lifecycle}",\n};\n`;
  const recorded = { "v1.0.0": "2026-01-01T00:00:00Z" };
  commitFiles(origin, {
    [record]: `${JSON.stringify(recorded)}\n`,
    "scripts/online-migration-lifecycle-exemptions.json": `${JSON.stringify({ entries: {} })}\n`,
  });
  fixtureGit(origin, ["tag", "v1.0.0"]);
  commitFiles(origin, { [entry]: body("pending") });
  fixtureGit(origin, ["tag", "v1.1.0"]);
  commitFiles(origin, { [entry]: body("finalized") });
  const command = ["bun", script("check-online-migration-lifecycle.ts")];
  const early = runIn(origin, command);
  expect(early.exitCode).not.toBe(0);
  expect(early.stderr).toContain("finalized, but v1.0.0 does not carry");

  commitFiles(origin, {
    [record]: `${JSON.stringify({ ...recorded, "v1.1.0": "2026-01-02T00:00:00Z" })}\n`,
  });
  const later = runIn(origin, command);
  expect(later.exitCode, later.stderr).toBe(0);
});

test("a lockfile that cannot be read is not one without pins", () => {
  const root = temporaryRoot();
  const origin = createOrigin(root);
  copySources(origin, [
    "scripts/check-lockfile-release-ages.ts",
    "scripts/bun-lock-text.ts",
    "scripts/check-stll-quarantine-excludes.ts",
    "scripts/crates-io-release-age.ts",
    "packages/scripts/src/git-tracked-paths.ts",
  ]);
  const lock = (workspace: string) =>
    `${JSON.stringify({ lockfileVersion: 1, workspaces: { "": { name: workspace } }, packages: {} })}\n`;
  const base = commitFiles(origin, { "bun.lock": lock("base") });
  const head = commitFiles(origin, { "bun.lock": lock("head") });
  commitFiles(origin, { "bun.lock": lock("later") });
  const command = [
    "bun",
    "scripts/check-lockfile-release-ages.ts",
    "--base",
    base,
    "--head",
    head,
  ];
  const read = runIn(origin, command);
  expect(read.exitCode, read.stderr).toBe(0);

  const { clone } = unreachableBloblessClone(root, origin);
  const unread = runIn(clone, command);
  expect(unread.exitCode).toBe(2);
  expect(unread.stderr).toContain(`Cannot read bun.lock at ${head}`);
});

test("a build configuration that cannot be read deploys", () => {
  const root = temporaryRoot();
  const origin = createOrigin(root);
  const turbo = (input: string) =>
    `${JSON.stringify({ tasks: { "@stll/landing#build": { inputs: [input] } } })}\n`;
  const base = commitFiles(origin, {
    "bun.lock": `${JSON.stringify({
      lockfileVersion: 1,
      workspaces: {
        "": { name: "fixture" },
        "apps/landing": { name: "@stll/landing" },
      },
      packages: { "@stll/landing": ["@stll/landing@workspace:apps/landing"] },
    })}\n`,
    "turbo.json": turbo("$TURBO_ROOT$/docs/changelog/**"),
  });
  const head = commitFiles(origin, { "docs/changelog/v1.0.0.md": "notes\n" });
  commitFiles(origin, { "turbo.json": turbo("$TURBO_ROOT$/elsewhere/**") });
  const command = [
    "bun",
    script("landing-deploy-scope.ts"),
    "--package",
    "@stll/landing",
    "--base",
    base,
    "--head",
    head,
  ];
  expect(runIn(origin, command).stdout.trim()).toBe("true");

  const { clone } = unreachableBloblessClone(root, origin);
  const unread = runIn(clone, command);
  expect(unread.stdout.trim()).toBe("true");
  expect(unread.stderr).toContain(`cannot read ${head}:turbo.json`);
});

test("a diff that fails is not one without changed files", () => {
  const root = temporaryRoot();
  const origin = createOrigin(root);
  const lines = Array.from(
    { length: 50 },
    (_, line) => `export const value${String(line)} = ${String(line)};\n`,
  ).join("");
  commitFiles(origin, { "scripts/before.ts": lines });
  const { clone } = unreachableBloblessClone(root, origin);
  // The move's rename detection reads the old file. The checkout fetched it, so
  // drop the pack that holds it: it is then as absent as an unfetched blob.
  fixtureGit(clone, ["mv", "scripts/before.ts", "scripts/after.ts"]);
  commitFiles(clone, {
    "scripts/after.ts": `${lines}export const added = 1;\n`,
  });
  const packs = runIn(clone, [
    "bash",
    "-c",
    `blob=$(git rev-parse origin/main:scripts/before.ts) && for pack in .git/objects/pack/*.pack; do if git verify-pack -v "\${pack%.pack}.idx" | grep -q "^$blob"; then rm -f "\${pack%.pack}".*; fi; done`,
  ]);
  expect(packs.exitCode, packs.stderr).toBe(0);

  const unread = runIn(clone, ["bun", script("lint-changed.ts")]);
  expect(unread.exitCode).toBe(1);
  expect(unread.stderr).toContain("cannot list the files changed since");
  expect(unread.stderr).toContain("git fetch origin main");
});

test("a push whose commits cannot be listed is refused", () => {
  const root = temporaryRoot();
  const origin = createOrigin(root);
  commitFiles(origin, { "file.txt": "published\n" });
  const { clone } = unreachableBloblessClone(root, origin);
  const missing = "1".repeat(40);
  const pushed = runIn(clone, [
    "bash",
    "-c",
    `printf 'refs/heads/topic ${missing} refs/heads/topic ${"0".repeat(40)}\\n' | bash "$1"`,
    "push",
    script("check-pushed-signatures.sh"),
  ]);
  expect(pushed.exitCode).toBe(1);
  expect(pushed.stderr).toContain(missing);
  expect(pushed.stderr).toContain("git fetch origin");
});

describe("a listing that fails stops the step that reads it", () => {
  const GIT = Bun.which("git") ?? "git";

  /** Commands that replace the ones on PATH; git fails one call when told. */
  const commands = (root: string, bun: string, failing?: string) => {
    const bin = path.join(root, "bin");
    mkdirSync(bin, { recursive: true });
    const refusal =
      failing === undefined
        ? ""
        : `if [[ "$*" == ${JSON.stringify(failing)}* ]]; then echo "injected failure" >&2; exit 128; fi\n`;
    const write = (name: string, body: string) => {
      writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`, {
        mode: 0o755,
      });
    };
    write("git", `${refusal}exec ${JSON.stringify(GIT)} "$@"`);
    write("bun", bun);
    return `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`;
  };

  test("autofix does not take an unlisted baseline for an absent one", () => {
    const steps = workflowJobSteps(
      Bun.YAML.parse(
        readFileSync(
          path.join(REPO_ROOT, ".github/workflows/autofix.yml"),
          "utf-8",
        ),
      ),
      "regenerate-derived-files",
    );
    const command = String(
      workflowStepByName(steps, "Restrict autofix changes")["run"],
    );
    const restrict = (failing?: string) => {
      const root = temporaryRoot();
      const origin = createOrigin(root);
      const head = commitFiles(origin, { "file.txt": "kept\n" });
      writeFileSync(path.join(root, "autofix-changed-paths"), "file.txt\0");
      return runIn(origin, ["bash", "-c", command], {
        // The policy names one path; the other callers need no output.
        PATH: commands(
          root,
          `if [[ "$1" == scripts/autofix-protected-paths.ts ]]; then echo protected.json; fi`,
          failing,
        ),
        RUNNER_TEMP: root,
        GITHUB_WORKSPACE: origin,
        HEAD_SHA: head,
        BASE_SHA: head,
        GENERATOR_ALLOWED: "generated",
        TAURI_ALLOWED: "tauri",
        BRIDGE_VERSION_ALLOWED: "bridge",
      });
    };
    const clean = restrict();
    expect(clean.exitCode, clean.stderr).toBe(0);
    const unlisted = restrict(
      "ls-files --others --exclude-standard -- scripts/ratchet-baseline.json",
    );
    expect(unlisted.stderr).toContain("injected failure");
    expect(unlisted.exitCode).not.toBe(0);
  });

  test("a recording does not skip declarations it cannot list", () => {
    const action = ".github/actions/prepare-network-baseline";
    const baseline = "apps/web/e2e/network-baseline.json";
    const prepare = (failing?: string) => {
      const root = temporaryRoot();
      const origin = createOrigin(root);
      copySources(origin, [
        `${action}/prepare.sh`,
        "scripts/retry.sh",
        "scripts/prefetch-comparison-objects.sh",
      ]);
      const recorded = commitFiles(origin, {
        [baseline]: "{}\n",
        // Stands in for the recording the API serves.
        [`${action}/select-recording.sh`]:
          "recorded=true\nrecorded_source=$RECORDED_SOURCE\n",
      });
      const head = commitFiles(origin, {
        "apps/web/e2e/network-budgets/change.json": "{}\n",
      });
      fixtureGit(origin, ["remote", "add", "origin", origin]);
      const prepared = path.join(root, "prepared");
      const result = runIn(origin, ["bash", `${action}/prepare.sh`], {
        PATH: commands(
          root,
          `if [[ "$2" == prepare ]]; then echo prepare >> "$PREPARED"; fi`,
          failing,
        ),
        PREPARED: prepared,
        RECORDED_SOURCE: recorded,
        BASE_SHA: head,
        REPOSITORY: "fixture/fixture",
        NETWORK_BASELINE_PURPOSE: "recording",
        RUNNER_TEMP: root,
        GITHUB_STEP_SUMMARY: path.join(root, "summary"),
      });
      return { ...result, prepared };
    };
    const replayed = prepare();
    expect(replayed.exitCode, replayed.stderr).toBe(0);
    // One replayed declaration, then the checked-out tree.
    expect(readFileSync(replayed.prepared, "utf-8")).toBe("prepare\nprepare\n");
    for (const failing of ["show -s --format=%P HEAD", "log --reverse"]) {
      const unlisted = prepare(failing);
      expect(unlisted.stderr, failing).toContain("injected failure");
      expect(unlisted.exitCode, failing).not.toBe(0);
    }
  });

  type Reader = {
    name: string;
    /** The Git calls that fail, one run each. */
    failing: readonly string[];
    /** Prepares a repository and returns the command that reads it. */
    reader: (
      root: string,
      origin: string,
    ) => {
      command: readonly string[];
      env?: Readonly<Record<string, string>>;
      bun?: string;
    };
    /** What the run reports when nothing fails. */
    reports: string;
  };

  const write = (root: string, name: string, text: string) => {
    const file = path.join(root, name);
    writeFileSync(file, text);
    return file;
  };
  /** A repository whose `bun` only prints the commands it is given. */
  const forkCheckout = (
    root: string,
    origin: string,
    files: Readonly<Record<string, string>>,
  ) => {
    copySources(origin, [
      "scripts/fork-contributor-commands.sh",
      "scripts/retry.sh",
    ]);
    commitFiles(origin, files);
    return {
      command: ["bash", "scripts/fork-contributor-commands.sh"],
      env: { RUNNER_TEMP: root },
      bun: 'echo "$*"',
    };
  };
  const pruneStep = (workflow: string) =>
    String(
      workflowJobSteps(
        Bun.YAML.parse(
          readFileSync(
            path.join(REPO_ROOT, ".github/workflows", workflow),
            "utf-8",
          ),
        ),
        "prune",
      ).find((step) => step["id"] === "prune")?.["run"],
    );

  const readers: Reader[] = [
    {
      name: "a release candidate number",
      failing: ["tag --list", "rev-parse v1.2.3-rc.4^{commit}"],
      reader: (_root, origin) => {
        const earlier = commitFiles(origin, { VERSION: "1.2.3\n" });
        fixtureGit(origin, ["tag", "v1.2.3-rc.4", earlier]);
        const sha = commitFiles(origin, { "fix.txt": "fixed\n" });
        return {
          command: ["bash", script("release-rc-number.sh"), "1.2.3", sha],
        };
      },
      reports: "tag=v1.2.3-rc.5\nexisting=false\n",
    },
    {
      name: "the finalization of a candidate",
      failing: ["tag --list"],
      reader: (_root, origin) => {
        const sha = commitFiles(origin, { VERSION: "1.2.3\n" });
        return {
          command: ["bash", script("finalize-release.sh"), "fixture/app", sha],
        };
      },
      reports: "No RC receipt on",
    },
    {
      name: "the eligibility of a candidate",
      failing: ["for-each-ref"],
      reader: (root, origin) => {
        commitFiles(origin, { VERSION: "1.2.3\n" });
        fixtureGit(origin, ["tag", "v1.2.3-rc.1"]);
        const event = {
          repository: { full_name: "fixture/app" },
          context: "release/prod-gate",
          state: "success",
          sender: { type: "User" },
          // A commit this checkout does not hold carries no candidate.
          sha: "f".repeat(40),
        };
        return {
          command: [
            "bash",
            script("release-finalize-eligibility.sh"),
            write(root, "event.json", JSON.stringify(event)),
            "fixture/app",
          ],
        };
      },
      reports: "reason=untagged-commit\n",
    },
    {
      name: "the history behind a release receipt",
      failing: ["rev-list --first-parent"],
      reader: (root, origin) => {
        const previous = commitFiles(origin, { VERSION: "1.2.2\n" });
        commitFiles(origin, { "fix.txt": "fixed\n" });
        const sha = commitFiles(origin, { VERSION: "1.2.3\n" });
        return {
          command: [
            "bash",
            script("check-release-receipt-coverage.sh"),
            "stella/stella",
            sha,
          ],
          env: {
            GH_RETRY_SCRIPT: write(root, "gh-retry.sh", 'echo "none none"\n'),
            RELEASE_TREE_PROOF_VERIFIER: write(root, "verify.sh", "exit 0\n"),
          },
          bun: `if [[ " $* " == *" --previous-release "* ]]; then echo ${previous}; fi`,
        };
      },
      reports: "Merge-group receipt on",
    },
    {
      name: "the previous desktop release",
      failing: ["tag --sort=-creatordate"],
      reader: (_root, origin) => {
        commitFiles(origin, { VERSION: "1.2.3\n" });
        fixtureGit(origin, ["tag", "v1.2.3"]);
        return {
          command: [
            "bash",
            script("detect-desktop-release-changes.sh"),
            "v1.2.3",
          ],
          env: { GH_TOKEN: "fixture" },
        };
      },
      reports: "should_build=true\nprevious_tag=\n",
    },
    {
      name: "the last green main commit",
      failing: ["rev-list --first-parent"],
      reader: (root, origin) => {
        commitFiles(origin, { "file.txt": "first\n" });
        const sha = commitFiles(origin, { "file.txt": "second\n" });
        return {
          command: ["bash", script("main-pr-depth-green-base.sh")],
          env: {
            GH_RETRY: write(root, "gh-retry.sh", "echo read >&2; echo '[]'\n"),
            REPOSITORY: "fixture/app",
            SHA: sha,
          },
        };
      },
      reports: "read\n",
    },
    {
      name: "a refresh proposal",
      failing: ["diff --name-only"],
      reader: (root, origin) => {
        commitFiles(origin, { "file.txt": "kept\n" });
        const gh = `case "$*" in
  "api graphql "*) printf '42\\t%s\\tfalse\\n' ${"a".repeat(40)} ;;
  *) echo '[[]]' ;;
esac
`;
        return {
          command: [
            "bash",
            "-c",
            'bash "$1" refresh file.txt && cat "$GITHUB_OUTPUT"',
            "decision",
            script("refresh-pr-decision.sh"),
          ],
          env: {
            GH_RETRY_SCRIPT: write(root, "gh-retry.sh", gh),
            GITHUB_REPOSITORY: "fixture/app",
            GITHUB_OUTPUT: path.join(root, "output"),
          },
        };
      },
      reports: "outcome=current\n",
    },
    {
      name: "the version a changelog is compared with",
      failing: ["ls-tree --name-only HEAD", "show HEAD:VERSION"],
      reader: (_root, origin) => {
        // A prerelease needs no changelog, so a lost base would pass.
        commitFiles(origin, { VERSION: "1.2.3-rc.1\n" });
        return {
          command: [
            "bash",
            script("check-release-changelog.sh"),
            "--base",
            "HEAD",
          ],
        };
      },
      reports: "VERSION unchanged (1.2.3-rc.1)",
    },
    {
      name: "the submodule list of a fork checkout",
      failing: ["config --file"],
      reader: (root, origin) =>
        forkCheckout(root, origin, {
          ".gitmodules": '[submodule "shared"]\n\tpath = shared\n',
        }),
      reports: "verify --list --base HEAD",
    },
    {
      name: "the partial clone setting",
      failing: ["config --type=bool"],
      reader: (_root, origin) => {
        commitFiles(origin, { "file.txt": "kept\n" });
        return {
          command: ["bash", script("prefetch-comparison-objects.sh"), "HEAD"],
        };
      },
      reports: "Not a partial clone",
    },
    {
      name: "the parents of a pull request's merge commit",
      failing: ["rev-list --parents"],
      reader: (root, origin) => {
        const base = commitFiles(origin, { "file.txt": "kept\n" });
        return {
          command: [
            "bash",
            "-c",
            'bash "$1" && cat "$GITHUB_OUTPUT"',
            "base",
            script("merge-target-base.sh"),
          ],
          env: {
            EVENT_NAME: "pull_request",
            PR_BASE_SHA: base,
            PR_HEAD_SHA: base,
            GITHUB_OUTPUT: path.join(root, "output"),
          },
        };
      },
      reports: "base_sha=",
    },
    {
      name: "the tracked install settings",
      failing: ["ls-files -z"],
      reader: (root, origin) => {
        commitFiles(origin, { "bunfig.toml": "[install]\n" });
        return {
          command: ["bash", "-c", pruneStep("quarantine-prune.yml")],
          env: {
            RUNNER_TEMP: root,
            GITHUB_OUTPUT: path.join(root, "output"),
            GITHUB_STEP_SUMMARY: path.join(root, "summary"),
          },
          bun: 'echo "$*"',
        };
      },
      reports: "--prune bunfig.toml\n",
    },
    {
      name: "the ratchet allowances on main",
      failing: ["ls-files -z"],
      reader: (root, origin) => {
        commitFiles(origin, { "file.txt": "kept\n" });
        const summary = path.join(root, "summary");
        return {
          command: [
            "bash",
            "-c",
            `trap 'cat "$GITHUB_STEP_SUMMARY"' EXIT\n${pruneStep("ratchet-allowances-prune.yml")}`,
          ],
          env: {
            RUNNER_TEMP: root,
            GITHUB_OUTPUT: path.join(root, "output"),
            GITHUB_STEP_SUMMARY: summary,
          },
        };
      },
      reports: "No inert ratchet allowances on main.",
    },
  ];

  test("a checkout without submodules runs the fork commands", () => {
    for (const files of [
      { "file.txt": "kept\n" },
      { ".gitmodules": "# none\n" },
    ]) {
      const root = temporaryRoot();
      const origin = createOrigin(root);
      const { command, env, bun } = forkCheckout(root, origin, files);
      const result = runIn(origin, command, {
        ...env,
        PATH: commands(root, bun),
      });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toContain("verify --list --base HEAD");
    }
  });

  test("a base without a VERSION file counts as a changed version", () => {
    const origin = createOrigin(temporaryRoot());
    const base = commitFiles(origin, { "file.txt": "kept\n" });
    commitFiles(origin, { VERSION: "1.2.3-rc.1\n" });
    const changed = runIn(origin, [
      "bash",
      script("check-release-changelog.sh"),
      "--base",
      base,
    ]);
    expect(changed.exitCode, changed.stderr).toBe(0);
    expect(changed.stdout).toContain("is a prerelease");
  });

  for (const { name, failing, reader, reports } of readers) {
    test(`${name} is not decided on a failed listing`, () => {
      const run = (refused?: string) => {
        const root = temporaryRoot();
        const origin = createOrigin(root);
        const { command, env = {}, bun = "exit 0" } = reader(root, origin);
        return runIn(origin, command, {
          ...env,
          PATH: commands(root, bun, refused),
        });
      };
      const read = run();
      expect(read.exitCode, read.stderr).toBe(0);
      expect(read.stdout + read.stderr).toContain(reports);
      for (const refused of failing) {
        const unread = run(refused);
        expect(unread.stderr, refused).toContain("injected failure");
        expect(unread.exitCode, refused).not.toBe(0);
        expect(unread.stdout, refused).not.toContain(reports);
      }
    });
  }
});

describe("prefetch-comparison-objects.sh --history", () => {
  const prefetch = (cwd: string, args: readonly string[]) =>
    runIn(cwd, ["bash", script("prefetch-comparison-objects.sh"), ...args]);

  test("makes every version of a path local, or those since a date", () => {
    const DAY = 86_400;
    const now = 4_000_000_000;
    const root = temporaryRoot();
    const origin = createOrigin(root);
    for (const [text, age] of [
      ["a retired version\n", 10 * DAY],
      ["the version before the window\n", 5 * DAY],
      ["the last version\n", 60],
      [null, 30],
    ] as const) {
      commitFiles(origin, { "kept.txt": text }, now - age);
    }
    const changes = (cwd: string, options: readonly string[]) =>
      runIn(cwd, [
        "git",
        "log",
        "-p",
        "--format=",
        ...options,
        "--",
        "kept.txt",
      ]);
    const { clone, whileReachable } = unreachableBloblessClone(root, origin);
    const window = `@${String(now - DAY)}`;
    expect(changes(clone, [`--since=${window}`]).exitCode).not.toBe(0);

    const recent = whileReachable(() =>
      prefetch(clone, [`--history=${window}`, "--", "kept.txt"]),
    );
    expect(recent.exitCode, recent.stderr).toBe(0);
    expect(changes(clone, [`--since=${window}`]).stdout).toContain(
      "-the version before the window",
    );
    expect(changes(clone, []).exitCode).not.toBe(0);

    const all = whileReachable(() =>
      prefetch(clone, ["--history", "--", "kept.txt"]),
    );
    expect(all.exitCode, all.stderr).toBe(0);
    expect(changes(clone, [])).toEqual(changes(origin, []));
  });

  test("is refused without paths", () => {
    const root = temporaryRoot();
    const origin = createOrigin(root);
    commitFiles(origin, { "kept.txt": "kept\n" });
    const { clone } = unreachableBloblessClone(root, origin);
    const refused = prefetch(clone, ["--history"]);
    expect(refused.exitCode).toBe(2);
    expect(refused.stderr).toContain("--history requires paths");
  });
});

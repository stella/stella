import { expect, test } from "bun:test";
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

import { trackedPaths } from "../packages/scripts/src/git-tracked-paths";
import { PARSER_VERSION_HOOK_GLOBS } from "./check-parser-versions";
import { checkPoolStepRun } from "./ci-check-pool-registry";
import { CLASSIFICATION_INPUT_GLOBS } from "./ci-job-classification/inputs";
import { pushedGuardErrors } from "./pre-push-guards";
import { RATCHET_SOURCE_RE } from "./ratchet-sources";

const RATCHET_GLOB =
  "{apps,packages,scripts}/{*,**/*}.{ts,tsx,js,jsx,cts,ctsx,cjs,cjsx,mts,mtsx,mjs,mjsx,css,astro}";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readYaml = (file: string): unknown =>
  Bun.YAML.parse(readFileSync(new URL(file, import.meta.url), "utf-8"));

// An unknown command must receive an explicit policy decision before it can
// introduce compiler or repository-wide work into every push.
const assertLightweightPush = (config: unknown) => {
  expect(isRecord(config)).toBe(true);
  const push = isRecord(config) ? config["pre-push"] : undefined;
  expect(isRecord(config) ? config["extends"] : undefined).toBeUndefined();
  // Rename detection reads file contents, which a partial clone would fetch
  // one by one; without it the filter reads only trees.
  const pushFiles = "git diff --no-renames --name-only origin/main...HEAD";
  const checkout = (run: string) => ({
    use_stdin: true,
    run: `bash scripts/pre-push-checkout.sh ${run}`,
  });
  expect(push).toEqual({
    parallel: true,
    commands: {
      changeset: checkout("--report bun scripts/changeset-guard.ts"),
      "source-guards": {
        files: pushFiles,
        glob: "{.github/workflows/**,.github/actions/**,.github/ci-checks/**,apps/api/docker/collab,**/*.{ts,sh},{apps,packages}/**/src/{*,**/*}.tsx}",
        ...checkout("bun scripts/pre-push-guards.ts"),
      },
      ratchet: {
        files: pushFiles,
        glob: RATCHET_GLOB,
        ...checkout("bun scripts/ratchet.ts --check --changed --pushed"),
      },
      "migration-order": {
        files: pushFiles,
        glob: "{apps/api/drizzle/**,apps/api/src/lib/db/migration-alias-inventory.json,apps/api/src/lib/db/migration-ledger.ts,scripts/check-migration-order.ts}",
        ...checkout("bun scripts/check-migration-order.ts origin/main"),
      },
      "parser-versions": {
        files: pushFiles,
        glob: `{${PARSER_VERSION_HOOK_GLOBS.join(",")}}`,
        ...checkout("bun scripts/check-parser-versions.ts"),
      },
      secrets: { use_stdin: true, run: "bun run secrets:check:pushed" },
      // Reads one commit header per published commit; no compiler work.
      signatures: {
        use_stdin: true,
        run: "bash scripts/check-pushed-signatures.sh",
      },
      "ai-skills": {
        files: pushFiles,
        glob: "{.ai/**,.agents/skills/**,.claude/skills/**,.claude/commands/**,.gitmodules,.coderabbit.yaml,scripts/check-ai-skill-sync.sh,scripts/check-ai-skill-sources.sh,AGENTS.md,GEMINI.md,**/AGENTS.md,**/GEMINI.md}",
        ...checkout("bash scripts/check-ai-skill-sources.sh"),
      },
      lockfiles: checkout("bun run check:standalone-lockfiles"),
      "job-classification": {
        files: pushFiles,
        glob: `{${CLASSIFICATION_INPUT_GLOBS.join(",")}}`,
        ...checkout("bash scripts/pre-push-job-classification.sh"),
      },
    },
  });
};

test("the push glob selects the same sources as fast verification", () => {
  // Lefthook requires an explicit match for sources directly under scripts/.
  const glob = new Bun.Glob(RATCHET_GLOB);
  for (const file of [
    "scripts/a.ts",
    "apps/web/src/components/Dialog.tsx",
    "packages/styles/base.css",
    "apps/site/page.astro",
    "scripts/helper.mjs",
    "packages/test/fixture.cts",
    "README.md",
    ".github/workflows/ci.yml",
    "scripts/plan.json",
    "scripts/guard.sh",
    "other/file.ts",
  ]) {
    expect(glob.match(file), file).toBe(RATCHET_SOURCE_RE.test(file));
  }
});

test("no push runs compiler work", () => {
  assertLightweightPush(readYaml("../lefthook.yml"));
});

test.each([
  "bun scripts/typecheck-baseline.ts --check-delta base.json",
  "bun run typecheck",
  "bun run lint",
  "bun run verify",
])("adding %s to pre-push violates its lightweight policy", (run) => {
  const config = readYaml("../lefthook.yml");
  if (!isRecord(config) || !isRecord(config["pre-push"])) {
    throw new TypeError("Expected pre-push configuration");
  }
  const push = config["pre-push"];
  if (!isRecord(push["commands"])) {
    throw new TypeError("Expected pre-push commands");
  }
  push["commands"]["heavy"] = { run };
  expect(() => assertLightweightPush(config)).toThrow("toEqual");
});

test.each([
  { key: "scripts", value: { "heavy.sh": { runner: "bash" } } },
  { key: "jobs", value: [{ name: "heavy", run: "bun run typecheck" }] },
])("adding pre-push $key violates its lightweight policy", ({ key, value }) => {
  const config = readYaml("../lefthook.yml");
  if (!isRecord(config) || !isRecord(config["pre-push"])) {
    throw new TypeError("Expected pre-push configuration");
  }
  config["pre-push"][key] = value;
  expect(() => assertLightweightPush(config)).toThrow("toEqual");
});

const runCommands = (value: unknown): string[] => {
  if (Array.isArray(value)) {
    return value.flatMap(runCommands);
  }
  if (!isRecord(value)) {
    return [];
  }
  return Object.entries(value).flatMap(([key, nested]) =>
    key === "run" && typeof nested === "string"
      ? [nested]
      : runCommands(nested),
  );
};

test("CI retains full merge-base typecheck measurements and runs the push policy guard", () => {
  const commands = runCommands(readYaml("../.github/workflows/ci.yml"));
  expect(
    commands.some((run) => run.includes("scripts/prepare-typecheck-base.sh")),
  ).toBe(true);
  expect(
    readFileSync(
      new URL("prepare-typecheck-base.sh", import.meta.url),
      "utf-8",
    ),
  ).toContain("bun scripts/typecheck-baseline.ts --measure");
  expect(
    commands.some((run) =>
      run.includes(
        'bun scripts/typecheck-baseline.ts --check-delta "$RUNNER_TEMP/typecheck-base.json"',
      ),
    ),
  ).toBe(true);
  expect(
    commands.some((run) => run.includes("scripts/pre-push-policy.test.ts")),
  ).toBe(true);
});

test("hooks skip Git LFS only while no attribute sends files through it", () => {
  const config = readYaml("../lefthook.yml");
  expect(isRecord(config) ? config["skip_lfs"] : undefined).toBe(true);
  const root = path.resolve(import.meta.dirname, "..");
  const attributeFiles = trackedPaths(root).filter(
    (file) => path.basename(file) === ".gitattributes",
  );
  expect(attributeFiles).toContain(".gitattributes");
  for (const file of attributeFiles) {
    expect(readFileSync(path.join(root, file), "utf-8"), file).not.toMatch(
      /\b(?:filter|diff|merge)=lfs\b/u,
    );
  }
});

const gitEnvironment = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );

test("checkout checks inspect every branch update before running", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "push-refs-"));
  const env = gitEnvironment();
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      env,
      encoding: "utf-8",
      maxBuffer: 65_536,
    }).trim();
  try {
    git("init", "-q", "-b", "topic");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.org");
    const tree = git("write-tree");
    const older = git("commit-tree", tree, "-m", "older");
    const head = git("commit-tree", tree, "-p", older, "-m", "head");
    const other = git("commit-tree", tree, "-p", older, "-m", "other");
    git("update-ref", "HEAD", head);
    const zero = "0".repeat(head.length);
    const ref = (oid: string, dest = "heads/topic") =>
      `HEAD ${oid} refs/${dest} ${zero}\n`;
    const push = (refs: string, ci = "") => {
      const result = Bun.spawnSync(
        [
          "bash",
          path.join(import.meta.dirname, "pre-push-checkout.sh"),
          "--report",
          "echo",
          "checked",
        ],
        {
          cwd,
          env: { ...env, CI: ci },
          stdin: Buffer.from(refs),
        },
      );
      return [
        result.exitCode,
        result.stdout.toString().trim(),
        result.stderr.toString().trim(),
      ];
    };
    expect(push(ref(head) + ref(other, "heads/other"))).toEqual([
      1,
      "",
      expect.stringContaining(
        "pushed commit is not checked out here, push from its checkout",
      ),
    ]);
    const deletion = `(delete) ${zero} refs/heads/old ${older}\n`;
    expect(push(deletion + ref(other, "tags/v1"))).toEqual([0, "", ""]);
    expect(push(ref(older, "heads/proof"))).toEqual([
      0,
      "",
      "refs/heads/proof: older commit than the checkout, checked by CI only",
    ]);
    expect(push(deletion + ref(head))).toEqual([0, "checked", ""]);
    expect(push(ref(other), "true")).toEqual([0, "checked", ""]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

const fixture = () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "push-guards-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      env: gitEnvironment(),
      encoding: "utf-8",
      maxBuffer: 65_536,
    }).trim();
  const write = (file: string, contents: string) => {
    mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    writeFileSync(path.join(cwd, file), contents);
  };
  const publish = () => {
    git("add", ".");
    git(
      "update-ref",
      "HEAD",
      git("commit-tree", git("write-tree"), "-p", "HEAD", "-m", "fixture"),
    );
  };
  try {
    git("init", "-q", "-b", "topic");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.org");
    write("scripts/transfer-read-guard-baseline.json", "[]");
    write("scripts/ci-network-steps-allowlist.json", "[]");
    write(
      "scripts/ci/source-tools.sh",
      "# mvdan/sh/releases/download/v3.15.0/shfmt_\n",
    );
    write("package.json", '{"workspaces":[]}');
    expect(git("rev-parse", "--git-path", "index")).toBe(".git/index");
    const commitBase = () => {
      git("add", ".");
      const base = git("commit-tree", git("write-tree"), "-m", "base");
      git("update-ref", "HEAD", base);
      return base;
    };
    return { cwd, git, write, publish, commitBase };
  } catch (error) {
    rmSync(cwd, { recursive: true, force: true });
    throw error;
  }
};

test("the pushed tree decides workflow, sparse dependency and transfer findings", () => {
  const { cwd, git, write, publish, commitBase } = fixture();
  try {
    write(
      ".github/workflows/test.yml",
      `name: Test
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v4
        with:
          sparse-checkout: scripts/root.ts
      - name: Fetch
        run: bash scripts/download.sh
`,
    );
    const base = commitBase();
    expect(() => pushedGuardErrors(cwd)).toThrow(
      "run git fetch origin main and push again",
    );
    git("update-ref", "refs/remotes/origin/main", base);
    const file = "apps/api/src/request.ts";
    write(file, "export const count = 1;");
    write("scripts/root.ts", "export const x = 1;");
    write("scripts/download.sh", "echo ok\n");
    publish();
    write(
      file,
      'const load = async () => fetch("/export", { signal: AbortSignal.timeout(1000) }).then((r) => r.text());',
    );
    write("scripts/root.ts", 'import "./missing";');
    write("scripts/download.sh", "curl https://example.org/archive");
    expect(pushedGuardErrors(cwd)).toEqual([]);
    git("update-ref", "refs/remotes/origin/main", git("rev-parse", "HEAD"));
    git("add", "scripts/root.ts");
    git(
      "update-ref",
      "HEAD",
      git("commit-tree", git("write-tree"), "-p", "HEAD", "-m", "import"),
    );
    expect(pushedGuardErrors(cwd)).toEqual([
      ".github/workflows/test.yml: sparse checkout lacks scripts/missing.ts",
    ]);
    publish();
    write(file, "");
    write("scripts/root.ts", "");
    write("scripts/download.sh", "");
    git("add", ".");
    const errors = pushedGuardErrors(cwd).join("\n");
    expect(errors).toContain("sparse checkout lacks scripts/missing.ts");
    expect(errors).toContain("scripts/download.sh");
    expect(errors).toContain(file);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test.each(["pool", "workflow", "budget"])(
  "a %s edit reads pooled commands and deadlines from HEAD",
  (edit) => {
    const { cwd, git, write, publish, commitBase } = fixture();
    try {
      const pool = ".github/ci-checks/ci-checks-policy.yml";
      const budgets = ".github/ci-checks/budgets.json";
      const workflow = ".github/workflows/check.yml";
      const command = "curl https://example.org/archive";
      const entry = (run: string) =>
        JSON.stringify({ checks: [{ name: "Request", if: "true", run }] });
      const limits = (minutes: number) =>
        JSON.stringify({
          "ci-checks-policy": { Request: { minutes, samples: 1 } },
          "ci-checks-rest": {},
          "code-quality-web-rest": {},
        });
      write(
        workflow,
        JSON.stringify({
          jobs: {
            run: { steps: [{ run: checkPoolStepRun("ci-checks-policy") }] },
          },
        }),
      );
      write(pool, entry(edit === "pool" ? "echo ok" : command));
      write(budgets, limits(2));
      git("update-ref", "refs/remotes/origin/main", commitBase());
      if (edit === "pool") {
        write(pool, entry(command));
      } else if (edit === "workflow") {
        write(workflow, `${readFileSync(path.join(cwd, workflow), "utf-8")}\n`);
      } else {
        write(budgets, limits(3));
      }
      publish();
      write(pool, entry("echo ok"));
      write(budgets, "{}");
      const result = pushedGuardErrors(cwd).join("\n");
      expect(result).toContain("Request");
      expect(result).not.toContain("timeout-minutes");
      write(budgets, limits(2));
      publish();
      write(pool, entry(command));
      expect(pushedGuardErrors(cwd)).toEqual([]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  },
);

test("a shell's dependency under a listed directory can introduce a sparse import", () => {
  const { cwd, git, write, publish, commitBase } = fixture();
  try {
    write(
      ".github/workflows/test.yml",
      JSON.stringify({
        jobs: {
          build: {
            steps: [
              {
                with: {
                  "sparse-checkout": "scripts/start.sh\nscripts/helpers",
                },
              },
            ],
          },
        },
      }),
    );
    write("scripts/start.sh", 'bun "$script_dir/helpers/run.ts"');
    write("scripts/helpers/run.ts", "export const x = 1;");
    git("update-ref", "refs/remotes/origin/main", commitBase());
    write("scripts/helpers/run.ts", 'import "../missing";');
    publish();
    expect(pushedGuardErrors(cwd)).toEqual([
      ".github/workflows/test.yml: sparse checkout lacks scripts/missing.ts",
    ]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("each changed production source is held to its own transport entry", () => {
  const { cwd, git, write, commitBase, publish } = fixture();
  const file = "apps/web/src/lib/loader.ts";
  const moved = "apps/web/src/lib/font-loader.tsx";
  const untouched = "apps/web/src/lib/untouched.ts";
  const send = 'import { boundedFetch } from "@stll/fetch";\nboundedFetch();';
  const listed = (owner: typeof file | typeof moved) => ({
    path: owner,
    class: "package-owned-client" as const,
    reason: "Loads a bundled asset.",
    transports: ["module:@stll/fetch"],
  });
  const errors = (...census: ReturnType<typeof listed>[]) =>
    pushedGuardErrors(cwd, undefined, census).join("\n");
  try {
    write(untouched, send);
    git("update-ref", "refs/remotes/origin/main", commitBase());
    write(file, send);
    publish();
    write(file, "");
    // The pushed text decides, and only for the files this branch changes.
    expect(errors()).toBe(
      [
        `${file}: transport census differs (observed module:@stll/fetch; declared )`,
        "Update scripts/outbound-transport-census.ts, commit it and push again.",
      ].join("\n"),
    );
    expect(errors(listed(file))).toBe("");
    write(file, send);
    publish();
    git("update-ref", "refs/remotes/origin/main", git("rev-parse", "HEAD"));
    git("mv", file, moved);
    publish();
    expect(errors(listed(file))).toContain(`${file}: stale transport entry`);
    expect(errors(listed(file))).toContain(
      `${moved}: transport census differs`,
    );
    expect(errors(listed(moved))).toBe("");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("only adding, renaming or deleting a script test selects committed declarations", () => {
  const { cwd, git, write, commitBase, publish } = fixture();
  const ledger = "scripts/script-test-inputs.json";
  const first = "scripts/unit/first.test.ts";
  const other = "scripts/unit/second.test.ts";
  const advance = () =>
    git("update-ref", "refs/remotes/origin/main", git("rev-parse", "HEAD"));
  try {
    write(ledger, "{}");
    git("update-ref", "refs/remotes/origin/main", commitBase());
    write(first, "export {};");
    publish();
    write(ledger, JSON.stringify({ inputs: { [first]: ["**"] } }));
    expect(pushedGuardErrors(cwd).join("\n")).toContain(first);
    publish();
    write(ledger, "{}");
    expect(pushedGuardErrors(cwd)).toEqual([]);
    advance();
    write(first, "export const a = 1;");
    publish();
    expect(pushedGuardErrors(cwd)).toEqual([]);
    advance();
    git("mv", first, other);
    publish();
    expect(pushedGuardErrors(cwd).join("\n")).toContain(other);
    write(first, "export {};");
    publish();
    advance();
    git("rm", other);
    publish();
    expect(pushedGuardErrors(cwd).join("\n")).toContain(first);
    advance();
    const shellTest = "scripts/unit/third.test.sh";
    write(shellTest, "echo ok\n");
    publish();
    expect(pushedGuardErrors(cwd).join("\n")).toContain(shellTest);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("shell formatting sees only committed content, with the version in the commit", () => {
  const { cwd, git, write, commitBase, publish } = fixture();
  const file = "scripts/test file.sh";
  const seen: string[] = [];
  const messages: string[] = [];
  const check = (version: string | null) =>
    pushedGuardErrors(cwd, {
      version: () => version,
      formatted: (name: string, source: string) => {
        seen.push(name);
        return source === "echo ok\n";
      },
      report: (message: string) => {
        messages.push(message);
      },
    });
  try {
    git("update-ref", "refs/remotes/origin/main", commitBase());
    write(file, "echo    ok\n");
    publish();
    write(file, "echo ok\n");
    write("scripts/ci/source-tools.sh", "");
    for (const version of [null, "0.1.0"]) {
      expect(check(version)).toEqual([]);
    }
    expect(seen).toEqual([]);
    expect(messages).toHaveLength(2);
    for (const message of messages) {
      expect(message).toContain("3.15.0");
      expect(message).toContain("shfmt -w -i 2 -ci");
    }
    expect(check("3.15.0").join("\n")).toContain(
      "shfmt -w -i 2 -ci './scripts/test file.sh'",
    );
    git("restore", "scripts/ci/source-tools.sh");
    publish();
    write(file, "echo    ok\n");
    expect(check("3.15.0")).toEqual([]);
    expect(seen).toEqual([file, file]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

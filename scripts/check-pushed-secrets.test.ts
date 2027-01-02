import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { childExitStatus } from "../packages/scripts/src/child-exit-status";
import { BETTERLEAKS_VERSION } from "./betterleaks-pins";

const SCRIPT = fileURLToPath(
  new URL("check-pushed-secrets.sh", import.meta.url),
);
const ZERO_OID = "0".repeat(40);
/** A commit id no clone has: what a remote tip looks like before a fetch. */
const UNFETCHED_OID = "1".repeat(40);
const REAL_GIT = Bun.which("git") ?? "git";
const scannerCache = (cacheHome: string) =>
  path.join(
    cacheHome,
    "stella",
    "betterleaks",
    BETTERLEAKS_VERSION,
    `${process.platform}-${process.arch}`,
  );
/**
 * Whether this host has provisioned the pinned scanner. CI runs this file before
 * the dependency install, so it cannot ask the provisioner, which needs them.
 */
const HAS_REAL_SCANNER = existsSync(
  path.join(
    scannerCache(
      process.env["XDG_CACHE_HOME"] ?? path.join(homedir(), ".cache"),
    ),
    "betterleaks",
  ),
);

const root = mkdtempSync(path.join(tmpdir(), "pushed-secrets-"));
afterAll(() => {
  rmSync(root, { force: true, recursive: true });
});

const spawn = (cwd: string, command: string[]) =>
  Bun.spawnSync(command, { cwd, stderr: "pipe" });

const run = (cwd: string, command: string[]): string => {
  const result = spawn(cwd, command);
  if (result.exitCode !== 0) {
    throw new Error(`${command.join(" ")}: ${result.stderr.toString()}`);
  }
  return result.stdout.toString().trim();
};

// A `bun` that stands in for scripts/secret-scan.ts: it keeps the patch each
// scan reads on stdin, so a test can see what was covered, and counts the scans.
// It exits with FAKE_SCAN_EXIT (default 0), or 1 for an added fake fixture key.
// With REAL_SCAN set it runs the real script instead.
const bin = path.join(root, "bin");
const scansLog = path.join(root, "scans.log");
const patchLog = path.join(root, "patch.log");
mkdirSync(bin);
writeFileSync(
  path.join(bin, "bun"),
  `#!/usr/bin/env bash
if [[ -n "\${REAL_SCAN:-}" ]]; then
  exec "${process.execPath}" "$@"
fi
echo "$1" >> "${scansLog}"
patch="$(cat)"
echo "$patch" >> "${patchLog}"
if echo "$patch" | grep -q '^+[^+].*sk_test_FAKE'; then
  exit 1
fi
exit "\${FAKE_SCAN_EXIT:-0}"
`,
);
chmodSync(path.join(bin, "bun"), 0o755);

// A Git older than 2.36, which rejects --remerge-diff.
const oldGitBin = path.join(root, "old-git-bin");
mkdirSync(oldGitBin);
writeFileSync(
  path.join(oldGitBin, "git"),
  `#!/usr/bin/env bash
for arg in "$@"; do
  [[ "$arg" == --remerge-diff ]] && { echo "fatal: unrecognized argument: $arg" >&2; exit 128; }
done
exec "${REAL_GIT}" "$@"
`,
);
chmodSync(path.join(oldGitBin, "git"), 0o755);

// A Git that resolves every range but cannot print patches, as when a
// partial clone's lazy blob fetch fails.
const unreadableGitBin = path.join(root, "unreadable-git-bin");
mkdirSync(unreadableGitBin);
writeFileSync(
  path.join(unreadableGitBin, "git"),
  `#!/usr/bin/env bash
if [[ "$1" == log ]]; then
  for arg in "$@"; do
    [[ "$arg" == -p ]] && { echo "fatal: remote error: upload-pack: not our ref" >&2; exit 128; }
  done
fi
exec "${REAL_GIT}" "$@"
`,
);
chmodSync(path.join(unreadableGitBin, "git"), 0o755);

// A Git whose merge replay reports an error yet exits 0, as when a partial
// clone cannot fetch a blob the replay needs.
const replayErrorGitBin = path.join(root, "replay-error-git-bin");
mkdirSync(replayErrorGitBin);
writeFileSync(
  path.join(replayErrorGitBin, "git"),
  `#!/usr/bin/env bash
if [[ "$1" == show ]]; then
  for arg in "$@"; do
    if [[ "$arg" == --remerge-diff ]]; then
      echo "fatal: remote error: upload-pack: not our ref" >&2
      exit 0
    fi
  done
fi
exec "${REAL_GIT}" "$@"
`,
);
chmodSync(path.join(replayErrorGitBin, "git"), 0o755);

const initRepo = (name: string): string => {
  const dir = path.join(root, name);
  run(root, ["git", "init", "-q", "-b", "main", dir]);
  for (const [key, value] of [
    ["user.email", "test@example.test"],
    ["user.name", "test"],
    ["commit.gpgsign", "false"],
    ["rerere.enabled", "false"],
  ] as const) {
    run(dir, ["git", "config", key, value]);
  }
  return dir;
};

const repo = initRepo("repo");
const BASE = "MARKER_BASE";
const CHANGE = "MARKER_CHANGE";
writeFileSync(path.join(repo, "base.txt"), `${BASE}\n`);
run(repo, ["git", "add", "."]);
run(repo, ["git", "commit", "-q", "-m", "base"]);
const base = run(repo, ["git", "rev-parse", "HEAD"]);
writeFileSync(path.join(repo, "change.txt"), `${CHANGE}\n`);
run(repo, ["git", "add", "."]);
run(repo, ["git", "commit", "-q", "-m", "change"]);
const head = run(repo, ["git", "rev-parse", "HEAD"]);

type ScanOptions = {
  cwd?: string;
  pathPrefix?: string;
  scannerExit?: number;
  /** Runs the real scan script, and the scanner it provisions. */
  real?: boolean;
  /** Replaces PATH entirely, leaving out the fake scanner. */
  path?: string;
  cacheHome?: string;
};
type ScanResult = {
  exitCode: number;
  patch: string;
  scans: number;
  stderr: string;
};

const scan = (
  stdin: string,
  {
    cwd = repo,
    pathPrefix = bin,
    scannerExit = 0,
    real = false,
    path: searchPath,
    cacheHome,
  }: ScanOptions = {},
): ScanResult => {
  rmSync(scansLog, { force: true });
  rmSync(patchLog, { force: true });
  const scanPath =
    searchPath ?? `${pathPrefix}:${bin}:${process.env["PATH"] ?? ""}`;
  const result = Bun.spawnSync(
    [Bun.which("bash", { PATH: scanPath }) ?? "bash", SCRIPT],
    {
      cwd,
      env: {
        ...process.env,
        FAKE_SCAN_EXIT: String(scannerExit),
        REAL_SCAN: real ? "1" : "",
        PATH: searchPath ?? `${pathPrefix}:${bin}:${process.env["PATH"] ?? ""}`,
        ...(cacheHome === undefined ? {} : { XDG_CACHE_HOME: cacheHome }),
      },
      stdin: new TextEncoder().encode(stdin),
      stderr: "pipe",
    },
  );
  return {
    exitCode: childExitStatus(result),
    patch: existsSync(patchLog) ? readFileSync(patchLog, "utf-8") : "",
    scans: existsSync(scansLog)
      ? (readFileSync(scansLog, "utf-8").match(/\n/gu)?.length ?? 0)
      : 0,
    stderr: result.stderr.toString(),
  };
};

const scanned = (stdin: string): ScanResult => {
  const result = scan(stdin);
  expect(result.exitCode).toBe(0);
  return result;
};

describe("pushed-secret scan ranges", () => {
  test("a known remote tip scans only the new unpublished commits", () => {
    const { patch } = scanned(`refs/heads/x ${head} refs/heads/x ${base}\n`);
    expect(patch).toContain(CHANGE);
    expect(patch).not.toContain(BASE);
  });

  test.each([UNFETCHED_OID, ZERO_OID])(
    "a remote tip this clone does not have scans everything unpublished: %s",
    (remote) => {
      const { patch } = scanned(
        `refs/heads/x ${head} refs/heads/x ${remote}\n`,
      );
      expect(patch).toContain(CHANGE);
      expect(patch).toContain(BASE);
    },
  );

  test("an unresolvable range fails before the scanner runs", () => {
    const result = scan(`refs/heads/x ${UNFETCHED_OID} refs/heads/x ${base}\n`);
    expect(result.exitCode).toBe(1);
    expect(result.scans).toBe(0);
    expect(result.stderr).toContain("cannot resolve pushed commit range");
  });

  test("every pushed ref is scanned", () => {
    const { patch, scans } = scanned(
      `refs/heads/x ${head} refs/heads/x ${base}
` +
        `refs/heads/y ${head} refs/heads/y ${ZERO_OID}
`,
    );
    expect(scans).toBe(2);
    expect(patch).toContain(BASE);
  });

  test("a deleted ref does not stop the refs after it", () => {
    const { patch, scans } = scanned(
      `(delete) ${ZERO_OID} refs/heads/old ${base}
` +
        `refs/heads/x ${head} refs/heads/x ${base}
`,
    );
    expect(scans).toBe(1);
    expect(patch).toContain(CHANGE);
  });

  test("a leak the scanner reports fails the push", () => {
    const result = scan(`refs/heads/x ${head} refs/heads/x ${base}\n`, {
      scannerExit: 1,
    });
    expect(result.exitCode).toBe(1);
    expect(result.scans).toBe(1);
  });

  test("one unresolvable ref refuses the whole push", () => {
    const result = scan(
      `refs/heads/x ${head} refs/heads/x ${base}\n` +
        `refs/heads/y ${UNFETCHED_OID} refs/heads/y ${base}\n`,
    );
    expect(result.exitCode).toBe(1);
    expect(result.scans).toBe(0);
  });

  test("a Git without --remerge-diff refuses the scan", () => {
    const result = scan(`refs/heads/x ${head} refs/heads/x ${base}\n`, {
      pathPrefix: oldGitBin,
    });
    expect(result.exitCode).toBe(1);
    expect(result.scans).toBe(0);
    expect(result.stderr).toContain("--remerge-diff is unsupported");
  });

  test("unreadable patches refuse the scan", () => {
    const result = scan(`refs/heads/x ${head} refs/heads/x ${base}\n`, {
      pathPrefix: unreadableGitBin,
    });
    expect(result.exitCode).toBe(1);
    expect(result.scans).toBe(0);
    expect(result.stderr).toContain("cannot read the patches");
  });
});

// Markers stand in for secrets: the fake scanner keeps the patch text a real
// scan would read, so each test asserts which markers that text carries.
const MAIN_ONLY = "MARKER_MAIN_ONLY";
const BRANCH_BEFORE_MERGE = "MARKER_BRANCH_BEFORE_MERGE";
const BRANCH_AFTER_MERGE = "MARKER_BRANCH_AFTER_MERGE";
const CONFLICT_RESOLUTION = "MARKER_CONFLICT_RESOLUTION";
const CLEAN_MERGE_ADDITION = "MARKER_CLEAN_MERGE_ADDITION";

const commitFile = (
  dir: string,
  { file, text }: { file: string; text: string },
): string => {
  writeFileSync(path.join(dir, file), text);
  run(dir, ["git", "add", file]);
  run(dir, ["git", "commit", "-q", "-m", `edit ${file}`]);
  return run(dir, ["git", "rev-parse", "HEAD"]);
};

/** Marks a commit as published on the remote, as a fetch would. */
const publish = (dir: string, { ref, oid }: { ref: string; oid: string }) => {
  run(dir, ["git", "update-ref", `refs/remotes/origin/${ref}`, oid]);
};

describe("a branch that merged main", () => {
  const dir = initRepo("merged-main");
  commitFile(dir, { file: "shared.txt", text: "value = base\n" });
  run(dir, ["git", "switch", "-q", "-c", "feature"]);
  const branchTip = commitFile(dir, {
    file: "feature.txt",
    text: `${BRANCH_BEFORE_MERGE}\n`,
  });
  run(dir, ["git", "switch", "-q", "main"]);
  const mainTip = commitFile(dir, {
    file: "main.txt",
    text: `${MAIN_ONLY}\n`,
  });
  publish(dir, { ref: "main", oid: mainTip });
  run(dir, ["git", "switch", "-q", "feature"]);
  run(dir, ["git", "merge", "-q", "--no-edit", "main"]);
  const pushedTip = commitFile(dir, {
    file: "feature.txt",
    text: `${BRANCH_BEFORE_MERGE}\n${BRANCH_AFTER_MERGE}\n`,
  });

  test("a new remote ref scans the branch's commits, not main's", () => {
    const result = scan(
      `refs/heads/feature ${pushedTip} refs/heads/feature ${ZERO_OID}\n`,
      { cwd: dir },
    );
    expect(result.exitCode).toBe(0);
    expect(result.patch).toContain(BRANCH_BEFORE_MERGE);
    expect(result.patch).toContain(BRANCH_AFTER_MERGE);
    expect(result.patch).not.toContain(MAIN_ONLY);
  });

  test("an update scans the branch's new commits, not the merged main", () => {
    publish(dir, { ref: "feature", oid: branchTip });
    const result = scan(
      `refs/heads/feature ${pushedTip} refs/heads/feature ${branchTip}\n`,
      { cwd: dir },
    );
    expect(result.exitCode).toBe(0);
    expect(result.patch).toContain(BRANCH_AFTER_MERGE);
    expect(result.patch).not.toContain(MAIN_ONLY);
  });
});

describe("a merge resolution", () => {
  const dir = initRepo("resolution");
  commitFile(dir, { file: "shared.txt", text: "value = base\n" });
  run(dir, ["git", "switch", "-q", "-c", "feature"]);
  const branchTip = commitFile(dir, {
    file: "shared.txt",
    text: "value = feature\n",
  });
  publish(dir, { ref: "feature", oid: branchTip });
  run(dir, ["git", "switch", "-q", "main"]);
  const mainTip = commitFile(dir, {
    file: "shared.txt",
    text: "value = main\n",
  });
  publish(dir, { ref: "main", oid: mainTip });
  run(dir, ["git", "switch", "-q", "feature"]);
  // Conflicts exit non-zero; the resolution below completes the merge.
  spawn(dir, ["git", "merge", "-q", "--no-edit", "main"]);
  writeFileSync(path.join(dir, "shared.txt"), `${CONFLICT_RESOLUTION}\n`);
  writeFileSync(path.join(dir, "added.txt"), `${CLEAN_MERGE_ADDITION}\n`);
  run(dir, ["git", "add", "shared.txt", "added.txt"]);
  run(dir, ["git", "commit", "-q", "--no-edit"]);
  const mergeTip = run(dir, ["git", "rev-parse", "HEAD"]);

  test("anything a merge adds while resolving it is scanned", () => {
    const result = scan(
      `refs/heads/feature ${mergeTip} refs/heads/feature ${branchTip}\n`,
      { cwd: dir },
    );
    expect(result.exitCode).toBe(0);
    expect(result.patch).toContain(CONFLICT_RESOLUTION);
    expect(result.patch).toContain(CLEAN_MERGE_ADDITION);
  });

  test("a merge Git cannot replay prefers its published first parent", () => {
    const result = scan(
      `refs/heads/feature ${mergeTip} refs/heads/feature ${branchTip}\n`,
      { cwd: dir, pathPrefix: replayErrorGitBin },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("cannot replay merge");
    expect(result.patch).toContain(CONFLICT_RESOLUTION);
    expect(result.patch).toContain(CLEAN_MERGE_ADDITION);
  });

  test("an unresolvable remote range with merges fails closed", () => {
    const result = scan(
      `refs/heads/feature ${UNFETCHED_OID} refs/heads/feature ${branchTip}\n`,
      { cwd: dir },
    );
    expect(result.exitCode).toBe(1);
    expect(result.scans).toBe(0);
  });
});

describe("merge replay fallback", () => {
  test("merging main into an already pushed branch does not rescan main", () => {
    const dir = initRepo("fallback-pushed-branch");
    commitFile(dir, { file: "shared.txt", text: "base\n" });
    run(dir, ["git", "switch", "-q", "-c", "feature"]);
    const branchTip = commitFile(dir, {
      file: "feature.txt",
      text: `${BRANCH_BEFORE_MERGE}\n`,
    });
    // The branch was pushed before main moved on.
    publish(dir, { ref: "feature", oid: branchTip });
    run(dir, ["git", "switch", "-q", "main"]);
    // Main moved on by more than the branch did, as it usually has.
    commitFile(dir, { file: "main-notes.txt", text: "one\ntwo\nthree\n" });
    const mainTip = commitFile(dir, {
      file: "main.txt",
      text: `api_key = "sk_test_FAKE7d2c9a4e1b8f6a0c3e5d9b2f"\n`, // gitleaks:allow
    });
    publish(dir, { ref: "main", oid: mainTip });
    run(dir, ["git", "switch", "-q", "feature"]);
    run(dir, ["git", "merge", "-q", "--no-commit", "--no-ff", "main"]);
    const tip = commitFile(dir, {
      file: "resolution.txt",
      text: `${CLEAN_MERGE_ADDITION}\n`,
    });
    const result = scan(
      `refs/heads/feature ${tip} refs/heads/feature ${branchTip}\n`,
      { cwd: dir, pathPrefix: replayErrorGitBin },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("cannot replay merge");
    expect(result.patch).not.toContain("main.txt");
    expect(result.patch).toContain("resolution.txt");
  });

  for (const resolution of ["clean", "secret"] as const) {
    test(`published main with a ${resolution} merge resolution scans only unpublished additions`, () => {
      const dir = initRepo(`fallback-${resolution}`);
      commitFile(dir, { file: "shared.txt", text: "base\n" });
      run(dir, ["git", "switch", "-q", "-c", "feature"]);
      const branchTip = commitFile(dir, {
        file: "feature.txt",
        text: `${BRANCH_BEFORE_MERGE}\n`,
      });
      run(dir, ["git", "switch", "-q", "main"]);
      commitFile(dir, {
        file: "main.txt",
        text: `api_key = "sk_test_FAKE7d2c9a4e1b8f6a0c3e5d9b2f"\n`, // gitleaks:allow
      });
      // Reachability from any remote ref, not equality with origin/main.
      run(dir, ["git", "commit", "-q", "--allow-empty", "-m", "remote tip"]);
      publish(dir, {
        ref: "other",
        oid: run(dir, ["git", "rev-parse", "HEAD"]),
      });
      run(dir, ["git", "switch", "-q", "feature"]);
      run(dir, ["git", "merge", "-q", "--no-commit", "--no-ff", "main^1"]);
      const tip = commitFile(dir, {
        file: "resolution.txt",
        text:
          resolution === "secret"
            ? `api_key = "sk_test_FAKE8e3b1c7a4f9d2e6b0a5c8d3f"\n` // gitleaks:allow
            : `${CLEAN_MERGE_ADDITION}\n`,
      });
      const beforeRefs = run(dir, ["git", "show-ref"]);
      const push = `refs/heads/feature ${tip} refs/heads/feature ${branchTip}\n`;
      const result = scan(push, { cwd: dir, pathPrefix: replayErrorGitBin });
      expect(result.exitCode).toBe(resolution === "secret" ? 1 : 0);
      expect(result.stderr).toContain("cannot replay merge");
      expect(result.patch).not.toContain("main.txt");
      expect(result.patch).toContain("resolution.txt");
      expect(result.patch).toContain(BRANCH_BEFORE_MERGE);
      expect(run(dir, ["git", "show-ref"])).toBe(beforeRefs);
      expect(run(dir, ["git", "status", "--porcelain"])).toBe("");
      // The real scanner reads the same patch when this host has it.
      if (HAS_REAL_SCANNER) {
        const real = scan(push, {
          cwd: dir,
          pathPrefix: replayErrorGitBin,
          real: true,
        });
        expect(real.exitCode).toBe(resolution === "secret" ? 1 : 0);
      }
    });
  }

  test("two unpublished parents keep scanning against the first parent", () => {
    const dir = initRepo("fallback-unpublished");
    commitFile(dir, { file: "shared.txt", text: "base\n" });
    run(dir, ["git", "switch", "-q", "-c", "feature"]);
    const branchTip = commitFile(dir, {
      file: "feature.txt",
      text: `${BRANCH_BEFORE_MERGE}\n`,
    });
    run(dir, ["git", "switch", "-q", "main"]);
    commitFile(dir, { file: "main.txt", text: `${MAIN_ONLY}\n` });
    run(dir, ["git", "switch", "-q", "feature"]);
    run(dir, ["git", "merge", "-q", "--no-edit", "main"]);
    const tip = run(dir, ["git", "rev-parse", "HEAD"]);
    const result = scan(
      `refs/heads/feature ${tip} refs/heads/feature ${branchTip}\n`,
      {
        cwd: dir,
        pathPrefix: replayErrorGitBin,
      },
    );
    expect(result.exitCode).toBe(0);
    expect(result.patch).toContain(MAIN_ONLY);
  });
});

describe("patches Git would shorten or skip", () => {
  test("a line between unchanged lines is scanned", () => {
    const dir = initRepo("context");
    const before = commitFile(dir, { file: "a.txt", text: "old\nkeep\nz\n" });
    run(dir, ["git", "config", "diff.interHunkContext", "3"]);
    const tip = commitFile(dir, {
      file: "a.txt",
      text: `keep\n${BRANCH_AFTER_MERGE}\nz\n`,
    });
    const { patch } = scan(`refs/heads/x ${tip} refs/heads/x ${before}\n`, {
      cwd: dir,
    });
    expect(patch).toContain(`+${BRANCH_AFTER_MERGE}`);
    expect(patch).not.toMatch(/^ keep$/mu);
  });

  test("what a merge of several branches adds is scanned", () => {
    const dir = initRepo("octopus");
    const before = commitFile(dir, { file: "base.txt", text: "base\n" });
    for (const branch of ["one", "two"]) {
      run(dir, ["git", "switch", "-q", "-c", branch, before]);
      commitFile(dir, { file: `${branch}.txt`, text: `${branch}\n` });
    }
    run(dir, ["git", "switch", "-q", "main"]);
    run(dir, ["git", "merge", "-q", "--no-ff", "--no-commit", "one", "two"]);
    const tip = commitFile(dir, {
      file: "added.txt",
      text: `${CLEAN_MERGE_ADDITION}\n`,
    });
    const parents = run(dir, ["git", "show", "-s", "--format=%P", tip]);
    expect(parents.split(" ")).toHaveLength(3);
    const { exitCode, patch } = scan(
      `refs/heads/main ${tip} refs/heads/main ${before}\n`,
      { cwd: dir },
    );
    expect(exitCode).toBe(0);
    expect(patch).toContain(CLEAN_MERGE_ADDITION);
  });
});

describe("a host without a scanner on PATH", () => {
  const dir = initRepo("no-scanner");
  const before = commitFile(dir, { file: "kept.txt", text: "one\n" });
  publish(dir, { ref: "main", oid: before });
  const changed = commitFile(dir, { file: "kept.txt", text: "two\n" });
  const push = `refs/heads/x ${changed} refs/heads/x ${before}\n`;
  // Only the tools the hook runs, each linked by name: no system directory is
  // on PATH, so a scanner installed anywhere on the host stays out of reach.
  const toolsBin = path.join(root, "no-scanner-bin");
  mkdirSync(toolsBin);
  const tools = ["bash", "git", "dirname", "mktemp", "awk", "sed", "cat", "rm"];
  for (const tool of tools) {
    const resolved = Bun.which(tool);
    if (resolved === null) {
      throw new Error(`test host has no ${tool}`);
    }
    symlinkSync(
      tool === "git" ? REAL_GIT : resolved,
      path.join(toolsBin, tool),
    );
  }
  symlinkSync(process.execPath, path.join(toolsBin, "bun"));
  const searchPath = toolsBin;

  test("an unverifiable scanner download refuses the push", () => {
    const cacheHome = mkdtempSync(path.join(root, "cache-"));
    mkdirSync(scannerCache(cacheHome), { recursive: true });
    // A cached archive is reverified before use, so this one never runs.
    writeFileSync(
      path.join(scannerCache(cacheHome), "archive.tar.gz"),
      "not the release",
    );
    const result = scan(push, { cwd: dir, path: searchPath, cacheHome });
    // Where dependencies are installed the provisioner names the mismatch; an
    // install-free run cannot load it. Either way the push is refused.
    expect(result.exitCode).toBe(1);
    expect(result.scans).toBe(0);
  });
});

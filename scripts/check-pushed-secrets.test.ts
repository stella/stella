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
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { childExitStatus } from "../packages/scripts/src/child-exit-status";
import { GITLEAKS_VERSION } from "./gitleaks-pins";

const SCRIPT = fileURLToPath(
  new URL("check-pushed-secrets.sh", import.meta.url),
);
const ZERO_OID = "0".repeat(40);
/** A commit id no clone has: what a remote tip looks like before a fetch. */
const UNFETCHED_OID = "1".repeat(40);
const REAL_GIT = Bun.which("git") ?? "git";
const REAL_GITLEAKS = Bun.which("gitleaks");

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

// The fake scanner records the log options it was asked to read, one per
// line, and every argument it received. Like gitleaks (`git log -p -U0
// <log-opts>`), it reads the patch text Git prints for those options and
// keeps it, so a test can see what a scan would have covered. Like gitleaks,
// it logs how many commits it read: FAKE_GITLEAKS_SCANNED when set ("none"
// omits the line), otherwise the commits with a hunk in a kept file. It exits
// with FAKE_GITLEAKS_EXIT (default 0), or 1 for an added fake fixture key.
const bin = path.join(root, "bin");
const log = path.join(root, "ranges.log");
const argsLog = path.join(root, "args.log");
const patchLog = path.join(root, "patch.log");
mkdirSync(bin);
writeFileSync(
  path.join(bin, "gitleaks"),
  `#!/usr/bin/env bash
if [[ -n "\${GITLEAKS_TEST_BINARY:-}" ]]; then
  exec "$GITLEAKS_TEST_BINARY" "$@"
fi
scanned=0
for arg in "$@"; do
  echo "$arg" >> "${argsLog}"
  case "$arg" in
    --log-opts=*)
      opts="\${arg#--log-opts=}"
      echo "$opts" >> "${log}"
      read -r -a words <<<"$opts"
      patch="$(git log -p -U0 "\${words[@]}")" || exit 0
      echo "$patch" >> "${patchLog}"
      if echo "$patch" | grep -q '^+[^+].*sk_test_FAKE'; then
        exit 1
      fi
      scanned="$(git log -p -U0 --format=%x01 "\${words[@]}" | awk '/^\\001/ { c = 0; next } /^diff --git / { d = 0; next } /^deleted file mode / { d = 1; next } /^@@ / && !d && !c { n++; c = 1 } END { print n + 0 }')"
      ;;
  esac
done
scanned="\${FAKE_GITLEAKS_SCANNED:-$scanned}"
[[ "$scanned" == none ]] || echo "INF $scanned commits scanned." >&2
exit "\${FAKE_GITLEAKS_EXIT:-0}"
`,
);
chmodSync(path.join(bin, "gitleaks"), 0o755);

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
run(repo, ["git", "commit", "-q", "--allow-empty", "-m", "base"]);
const base = run(repo, ["git", "rev-parse", "HEAD"]);
run(repo, ["git", "commit", "-q", "--allow-empty", "-m", "change"]);
const head = run(repo, ["git", "rev-parse", "HEAD"]);

/** The log options the script passes for a revision range. */
const scanOf = (range: string): string => `--no-merges ${range}`;

type ScanOptions = {
  cwd?: string;
  pathPrefix?: string;
  scannerExit?: number;
  /** What the scanner logs as read: a count, or "none" for no line. */
  scannerScanned?: string;
  scannerBinary?: string;
  /** Replaces PATH entirely, leaving out the fake scanner. */
  path?: string;
  cacheHome?: string;
};
type ScanResult = {
  exitCode: number;
  patch: string;
  ranges: string[];
  stderr: string;
};

const scan = (
  stdin: string,
  {
    cwd = repo,
    pathPrefix = bin,
    scannerExit = 0,
    scannerScanned,
    scannerBinary,
    path: searchPath,
    cacheHome,
  }: ScanOptions = {},
): ScanResult => {
  rmSync(log, { force: true });
  rmSync(argsLog, { force: true });
  rmSync(patchLog, { force: true });
  const scanPath =
    searchPath ?? `${pathPrefix}:${bin}:${process.env["PATH"] ?? ""}`;
  const result = Bun.spawnSync(
    [Bun.which("bash", { PATH: scanPath }) ?? "bash", SCRIPT],
    {
      cwd,
      env: {
        ...process.env,
        FAKE_GITLEAKS_EXIT: String(scannerExit),
        GITLEAKS_TEST_BINARY: scannerBinary ?? "",
        ...(scannerScanned === undefined
          ? {}
          : { FAKE_GITLEAKS_SCANNED: scannerScanned }),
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
    ranges: existsSync(log)
      ? readFileSync(log, "utf-8").trim().split("\n")
      : [],
    stderr: result.stderr.toString(),
  };
};

const scannedRanges = (stdin: string): string[] => {
  const result = scan(stdin);
  expect(result.exitCode).toBe(0);
  return result.ranges;
};

describe("pushed-secret scan ranges", () => {
  test("a known remote tip scans only the new unpublished commits", () => {
    expect(
      scannedRanges(`refs/heads/x ${head} refs/heads/x ${base}\n`),
    ).toEqual([scanOf(`${base}..${head} --not --remotes`)]);
  });

  test("a remote tip this clone never fetched scans everything unpublished", () => {
    expect(
      scannedRanges(`refs/heads/x ${head} refs/heads/x ${UNFETCHED_OID}\n`),
    ).toEqual([scanOf(`${head} --not --remotes`)]);
  });

  test("a new remote ref scans everything unpublished", () => {
    expect(
      scannedRanges(`refs/heads/x ${head} refs/heads/x ${ZERO_OID}\n`),
    ).toEqual([scanOf(`${head} --not --remotes`)]);
  });

  // The fake scanner exits 0 for any range, as a real scanner can when Git
  // cannot resolve the commits it was asked to read.
  test("an unresolvable range fails before the scanner runs", () => {
    const result = scan(`refs/heads/x ${UNFETCHED_OID} refs/heads/x ${base}\n`);
    expect(result.exitCode).toBe(1);
    expect(result.ranges).toEqual([]);
    expect(result.stderr).toContain("cannot resolve pushed commit range");
  });

  test("every pushed ref is scanned", () => {
    expect(
      scannedRanges(
        `refs/heads/x ${head} refs/heads/x ${base}\n` +
          `refs/heads/y ${head} refs/heads/y ${ZERO_OID}\n`,
      ),
    ).toEqual([
      scanOf(`${base}..${head} --not --remotes`),
      scanOf(`${head} --not --remotes`),
    ]);
  });

  test("a deleted ref does not stop the refs after it", () => {
    expect(
      scannedRanges(
        `(delete) ${ZERO_OID} refs/heads/old ${base}\n` +
          `refs/heads/x ${head} refs/heads/x ${base}\n`,
      ),
    ).toEqual([scanOf(`${base}..${head} --not --remotes`)]);
  });

  test("a leak the scanner reports fails the push", () => {
    const result = scan(`refs/heads/x ${head} refs/heads/x ${base}\n`, {
      scannerExit: 1,
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.ranges).toEqual([scanOf(`${base}..${head} --not --remotes`)]);
  });

  test("the scanner keeps its failing exit code", () => {
    scan(`refs/heads/x ${head} refs/heads/x ${base}\n`);
    const args = readFileSync(argsLog, "utf-8").split("\n");
    expect(args.filter((arg) => arg.startsWith("--exit-code"))).toEqual([]);
  });

  test("one unresolvable ref refuses the whole push", () => {
    const result = scan(
      `refs/heads/x ${head} refs/heads/x ${base}\n` +
        `refs/heads/y ${UNFETCHED_OID} refs/heads/y ${base}\n`,
    );
    expect(result.exitCode).toBe(1);
    expect(result.ranges).toEqual([]);
  });

  test("a Git without --remerge-diff refuses the scan", () => {
    const result = scan(`refs/heads/x ${head} refs/heads/x ${base}\n`, {
      pathPrefix: oldGitBin,
    });
    expect(result.exitCode).toBe(1);
    expect(result.ranges).toEqual([]);
    expect(result.stderr).toContain("--remerge-diff is unsupported");
  });

  test("unreadable patches refuse the scan", () => {
    const result = scan(`refs/heads/x ${head} refs/heads/x ${base}\n`, {
      pathPrefix: unreadableGitBin,
    });
    expect(result.exitCode).toBe(1);
    expect(result.ranges).toEqual([]);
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
    expect(result.ranges).toContain(
      `--diff-merges=first-parent -n 1 ${mergeTip}`,
    );
    expect(result.patch).toContain(CONFLICT_RESOLUTION);
    expect(result.patch).toContain(CLEAN_MERGE_ADDITION);
  });

  test("a merge the scanner did not read refuses", () => {
    const result = scan(
      `refs/heads/feature ${mergeTip} refs/heads/feature ${branchTip}\n`,
      { cwd: dir, scannerScanned: "0" },
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(
      `read 0 of 1 changed commits in merge ${mergeTip}`,
    );
  });

  test("an unresolvable remote range with merges fails closed", () => {
    const result = scan(
      `refs/heads/feature ${UNFETCHED_OID} refs/heads/feature ${branchTip}\n`,
      { cwd: dir },
    );
    expect(result.exitCode).toBe(1);
    expect(result.ranges).toEqual([]);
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
      // Exercise the real parser and path allowlists when the tool is installed.
      if (REAL_GITLEAKS) {
        const realScan = () =>
          scan(push, {
            cwd: dir,
            pathPrefix: replayErrorGitBin,
            scannerBinary: REAL_GITLEAKS,
          });
        expect(realScan().exitCode).toBe(resolution === "secret" ? 1 : 0);
        if (resolution === "secret") {
          writeFileSync(
            path.join(dir, ".gitleaks.toml"),
            `[extend]
useDefault = true
[allowlist]
condition = "AND"
paths = ['''^resolution\\.txt$''']
regexes = ['''sk_test_FAKE''']
`,
          );
          expect(realScan().exitCode).toBe(0);
        }
      }
      if (resolution === "clean") {
        const unread = scan(push, {
          cwd: dir,
          pathPrefix: replayErrorGitBin,
          scannerScanned: "0",
        });
        expect(unread.exitCode).toBe(1);
        expect(unread.stderr).toContain("read 0 of 1 changed commits in merge");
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
    expect(result.ranges).toContain(`--diff-merges=first-parent -n 1 ${tip}`);
    expect(result.patch).toContain(MAIN_ONLY);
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
  const tools = [
    "bash",
    "git",
    "dirname",
    "mktemp",
    "awk",
    "sed",
    "cat",
    "rm",
    "tail",
  ];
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
  const platformKey = `${process.platform}-${process.arch}`;
  const pinnedCache = (cacheHome: string) =>
    path.join(cacheHome, "stella", "gitleaks", GITLEAKS_VERSION, platformKey);

  test("the test PATH really has no scanner", () => {
    const probe = Bun.spawnSync(
      [path.join(toolsBin, "bash"), "-c", "command -v gitleaks"],
      {
        env: { PATH: searchPath },
      },
    );
    expect(probe.exitCode).not.toBe(0);
  });

  test("an unverifiable scanner download refuses the push", () => {
    const cacheHome = mkdtempSync(path.join(root, "cache-"));
    mkdirSync(pinnedCache(cacheHome), { recursive: true });
    // A cached archive is reverified before use, so this one never runs.
    writeFileSync(
      path.join(pinnedCache(cacheHome), "archive.tar.gz"),
      "not the release",
    );
    const result = scan(push, { cwd: dir, path: searchPath, cacheHome });
    // Where dependencies are installed the provisioner names the mismatch; an
    // install-free run cannot load it. Either way nothing is scanned.
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(
      "cannot provision the pinned gitleaks; secret scanning refused",
    );
    expect(result.ranges).toEqual([]);
  });
});

describe("what the scanner read", () => {
  const dir = initRepo("scanner-count");
  const before = commitFile(dir, { file: "kept.txt", text: "one\n" });
  publish(dir, { ref: "main", oid: before });
  const changed = commitFile(dir, { file: "kept.txt", text: "two\n" });
  const push = `refs/heads/x ${changed} refs/heads/x ${before}\n`;

  test("a scanner that read fewer changed commits than the range refuses", () => {
    const result = scan(push, { cwd: dir, scannerScanned: "0" });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("read 0 of 1 changed commits");
  });

  test("a scanner that read only part of a multi-commit push refuses", () => {
    const second = commitFile(dir, { file: "kept.txt", text: "three\n" });
    const result = scan(`refs/heads/x ${second} refs/heads/x ${before}\n`, {
      cwd: dir,
      scannerScanned: "1",
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("read 1 of 2 changed commits");
    run(dir, ["git", "reset", "-q", "--hard", changed]);
  });

  test("a scanner that reports no count refuses", () => {
    const result = scan(push, { cwd: dir, scannerScanned: "none" });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("did not report how many commits");
  });

  test("a scanner that read every changed commit passes", () => {
    expect(scan(push, { cwd: dir }).exitCode).toBe(0);
  });

  // gitleaks counts none of these: no text line changes in a file it keeps.
  test("commits without a text change in a kept file expect no scan", () => {
    run(dir, ["git", "commit", "-q", "--allow-empty", "-m", "empty"]);
    run(dir, ["git", "mv", "kept.txt", "moved.txt"]);
    run(dir, ["git", "commit", "-q", "-m", "rename"]);
    chmodSync(path.join(dir, "moved.txt"), 0o755);
    run(dir, ["git", "commit", "-q", "-am", "mode"]);
    writeFileSync(path.join(dir, "blob.bin"), Buffer.from([0, 1, 2]));
    run(dir, ["git", "add", "blob.bin"]);
    run(dir, ["git", "commit", "-q", "-m", "binary"]);
    run(dir, ["git", "rm", "-q", "moved.txt"]);
    run(dir, ["git", "commit", "-q", "-m", "delete"]);
    const tip = run(dir, ["git", "rev-parse", "HEAD"]);
    const result = scan(`refs/heads/x ${tip} refs/heads/x ${changed}\n`, {
      cwd: dir,
    });
    expect(result.exitCode).toBe(0);
  });
});

// The rule lives in the repository's config, so only the real scanner can say
// what it matches. Hosts without the tool skip these cases.
describe.skipIf(REAL_GITLEAKS === null)("service URL passwords", () => {
  const CONFIG = fileURLToPath(new URL("../.gitleaks.toml", import.meta.url));
  const REMOTE_HOST = "db.abc123.eu-central-1.rds.amazonaws.com:5432/app";

  const reports = (url: string) => {
    const result = Bun.spawnSync(
      [
        REAL_GITLEAKS ?? "gitleaks",
        "stdin",
        "--config",
        CONFIG,
        "--enable-rule",
        "stella-service-uri-password",
        "--no-banner",
        "--exit-code=9",
      ],
      { stdin: Buffer.from(`url: "${url}"\n`), stderr: "pipe" },
    );
    if (result.exitCode !== 0 && result.exitCode !== 9) {
      throw new Error(result.stderr.toString());
    }
    return result.exitCode === 9;
  };

  test.each([
    ["postgres", "owner:kT9vQ2xLr7Wm", REMOTE_HOST],
    ["postgresql", "owner:kT9vQ2xLr7Wm", REMOTE_HOST],
    ["rediss", "default:kT9vQ2xLr7Wm", "cache.stll.app:6380"],
    ["redis", ":kT9vQ2xLr7Wm", "10.0.4.12:6379"],
    ["mysql", "owner:kT9vQ2xLr7Wm", "db.stll.app/app"],
    ["mongodb+srv", "owner:kT9vQ2xLr7Wm", "db.stll.app/app"],
    ["amqps", "owner:kT9vQ2xLr7Wm", "[2001:db8::1]:5671"],
    ["postgresql+psycopg2", "owner:kT9vQ2xLr7Wm", REMOTE_HOST],
    // A leading symbol, raw or percent-encoded, does not make a placeholder.
    ["postgres", "owner:%21kT9vQ2xLr7Wm", REMOTE_HOST],
    ["postgres", "owner:%24kT9vQ2xLr7Wm", REMOTE_HOST],
    ["postgres", "owner:{kT9vQ2xLr7Wm", REMOTE_HOST],
    // A default password is only harmless on a local service.
    ["postgres", "postgres:postgres", REMOTE_HOST],
    ["postgres", "owner:kT9vQ2xLr7Wm", "localhost:5432/app"],
    // Only the host decides, not text later in the URL.
    ["postgres", "owner:kT9vQ2xLr7Wm", `${REMOTE_HOST}?from=a@localhost`],
    ["postgres", "owner:kT9vQ2xLr7Wm", "db.example.com.stll.app/app"],
  ])("reports %s with %s at %s", (scheme, credentials, host) => {
    expect(reports(`${scheme}://${credentials}@${host}`)).toBe(true);
  });

  test.each([
    ["postgres", "stella:stella", "127.0.0.1:5432/stella"],
    ["postgres", "postgres:postgres", "postgres:5432/stella"],
    ["postgres", "owner:$DB_PASSWORD", REMOTE_HOST],
    ["postgres", "owner:<password>", REMOTE_HOST],
    ["postgres", "owner:changeme", REMOTE_HOST],
    ["postgres", "owner:kT9vQ2xLr7Wm", "db.example.internal:5432/app"],
    ["rediss", "user:kT9vQ2xLr7Wm", "redis.example.test:6380"],
    ["postgres", "owner", REMOTE_HOST],
  ])("ignores %s with %s at %s", (scheme, credentials, host) => {
    expect(reports(`${scheme}://${credentials}@${host}`)).toBe(false);
  });
});

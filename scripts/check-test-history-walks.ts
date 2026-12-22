/**
 * Keep tests off git history walks.
 *
 * CI checks out the full history without blobs, so every blob a history walk
 * touches is fetched lazily, one round trip per commit. Tests read pinned
 * commits (`git show <sha>:path`) instead. A walk that only runs inside a
 * fixture repository the test creates is allowed with a stated reason.
 */

import { readFileSync } from "node:fs";
import path from "node:path";

import { trackedPaths } from "../packages/scripts/src/git-tracked-paths.ts";
import {
  type Node,
  parseSource,
  walk,
} from "../packages/scripts/src/syntax-tree.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
// Every test convention a CI runner picks up, script and shell tests included.
const SCRIPT_TEST_FILE = /\.(?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/u;
const HISTORY_SUBCOMMANDS = new Set([
  "annotate",
  "blame",
  "log",
  "rev-list",
  "shortlog",
  "whatchanged",
]);
const isShellTest = (file: string): boolean => file.endsWith(".test.sh");
const GIT_CALLEE = /git$/iu;
// Any history subcommand word in the same shell command as `git`. Matching any
// argument position, not only the first one after the global options, keeps
// option values, quoting and working directories from hiding the subcommand.
const SHELL_HISTORY_WALK =
  /\bgit\b[^\n;&|]*?(?<![\w./:-])(?:annotate|blame|log|rev-list|shortlog|whatchanged)(?![\w./:-])/u;

// Joins backslash-continued lines so `git \` + `log` reads as one command.
const walksShell = (text: string): boolean =>
  SHELL_HISTORY_WALK.test(text.replaceAll(/\\\r?\n/gu, " "));

export type AllowedHistoryWalk = {
  // The exact number of flagged lines, so a new walk in the file still fails.
  walks: number;
  reason: string;
};

// Shrink-only. Every entry names why its walks cannot reach the CI checkout.
export const ALLOWED_HISTORY_WALKS: Readonly<
  Record<string, AllowedHistoryWalk>
> = {
  "scripts/check-test-history-walks.test.ts": {
    walks: 19,
    reason: "planted fixtures for this guard; nothing is spawned",
  },
  "scripts/check-pushed-secrets.test.ts": {
    walks: 1,
    reason:
      "the walk runs in a stub hook inside a fixture repository the test creates",
  },
  "scripts/history-reads-fail-closed.test.ts": {
    walks: 1,
    reason:
      "compares the history of a fixture repository with that of its blobless clone",
  },
  "scripts/staging-source-provenance.test.ts": {
    walks: 2,
    reason: "the walks run in a fixture repository the test creates",
  },
  "scripts/thin-queue.test.ts": {
    walks: 2,
    reason:
      "path-limited log needs no blobs; it stops at the first qualifying revision, normally the newest one",
  },
};

export type HistoryWalkFinding = {
  file: string;
  line: number;
  message: string;
};

const literalText = (node: Node): string | undefined => {
  if (node.type === "Literal") {
    return typeof node.value === "string" ? node.value : undefined;
  }
  return node.type === "TemplateLiteral" && node.expressions.length === 0
    ? (node.quasis.at(0)?.value.cooked ?? undefined)
    : undefined;
};

const calleeName = (expression: Node): string | undefined => {
  if (expression.type === "Identifier") {
    return expression.name;
  }
  return expression.type === "MemberExpression" &&
    !expression.computed &&
    expression.property.type === "Identifier"
    ? expression.property.name
    : undefined;
};

// Literal arguments, flattening array literals such as `git(["log"])`.
const literalArgs = (args: readonly (Node | null)[]): string[] =>
  args.flatMap((arg) => {
    if (arg === null) {
      return [];
    }
    return arg.type === "ArrayExpression"
      ? literalArgs(arg.elements)
      : (literalText(arg) ?? []);
  });

// Whether git receives a history subcommand in any argument position, so
// global options and a working directory (`git(cwd, "log")`, `-C dir`) never
// hide it.
const walksHistory = (node: Node): boolean => {
  if (node.type === "ArrayExpression") {
    const args = literalArgs(node.elements);
    const git = args.indexOf("git");
    return (
      git !== -1 &&
      args.slice(git + 1).some((arg) => HISTORY_SUBCOMMANDS.has(arg))
    );
  }
  if (node.type === "CallExpression") {
    const args = literalArgs(node.arguments);
    const name = calleeName(node.callee);
    // A git wrapper passes every argument to git; `spawn("git", [...])`
    // passes what follows the "git" literal.
    const wrapper = name !== undefined && GIT_CALLEE.test(name);
    const git = args.indexOf("git");
    if (!wrapper && git === -1) {
      return false;
    }
    return args
      .slice(wrapper ? 0 : git + 1)
      .some((arg) => HISTORY_SUBCOMMANDS.has(arg));
  }
  if (node.type === "TemplateLiteral" && node.expressions.length > 0) {
    // Each interpolation stays one argument.
    const text = node.quasis
      .map((quasi) => quasi.value.cooked ?? "")
      .join("ARG");
    return walksShell(text);
  }
  const text = literalText(node);
  return text !== undefined && walksShell(text);
};

const walkFinding = (file: string, line: number): HistoryWalkFinding => ({
  file,
  line,
  message:
    "walks git history; CI fetches one blob per commit. Read a pinned commit with `git show <sha>:path` instead",
});

// Each finding points at the first physical line of its logical command.
const scanShell = (file: string, source: string): HistoryWalkFinding[] => {
  const findings: HistoryWalkFinding[] = [];
  let command = "";
  let start = 0;
  for (const [index, text] of source.split("\n").entries()) {
    if (command === "") {
      start = index;
    }
    if (text.endsWith("\\")) {
      command += `${text.slice(0, -1)} `;
      continue;
    }
    command += text;
    if (!command.trimStart().startsWith("#") && walksShell(command)) {
      findings.push(walkFinding(file, start + 1));
    }
    command = "";
  }
  return findings;
};

const scanSource = (file: string, source: string): HistoryWalkFinding[] => {
  if (isShellTest(file)) {
    return scanShell(file, source);
  }
  const parsed = parseSource(file, source);
  const lines = new Set<number>();
  walk(parsed.program, (node) => {
    if (walksHistory(node)) {
      lines.add(parsed.locate(node.start).line);
    }
  });
  return [...lines].map((line) => walkFinding(file, line));
};

const mightWalkHistory = (source: string): boolean =>
  /git/iu.test(source) &&
  /\b(?:annotate|blame|log|rev-list|shortlog|whatchanged)\b/u.test(source);

export const findHistoryWalks = (
  sources: ReadonlyMap<string, string>,
  allowed: Readonly<Record<string, AllowedHistoryWalk>> = ALLOWED_HISTORY_WALKS,
): HistoryWalkFinding[] => {
  const findings: HistoryWalkFinding[] = [];
  for (const [file, source] of sources) {
    const walks = mightWalkHistory(source) ? scanSource(file, source) : [];
    const allowance = Object.hasOwn(allowed, file) ? allowed[file] : undefined;
    if (allowance === undefined || walks.length > allowance.walks) {
      for (const item of walks) {
        findings.push(item);
      }
    } else if (walks.length < allowance.walks) {
      findings.push({
        file,
        line: 1,
        message: `has ${walks.length} of ${allowance.walks} allowed history walks; lower its ALLOWED_HISTORY_WALKS count`,
      });
    }
  }
  for (const file of Object.keys(allowed)) {
    if (!sources.has(file)) {
      findings.push({
        file,
        line: 1,
        message:
          "is not a tracked test file; remove its ALLOWED_HISTORY_WALKS entry",
      });
    }
  }
  return findings;
};

const trackedTests = (): Map<string, string> => {
  const files = trackedPaths(REPO_ROOT).filter(
    (file) => SCRIPT_TEST_FILE.test(file) || isShellTest(file),
  );
  return new Map(
    files.map((file) => [
      file,
      readFileSync(path.join(REPO_ROOT, file), "utf-8"),
    ]),
  );
};

export const checkTestHistoryWalks = (): HistoryWalkFinding[] =>
  findHistoryWalks(trackedTests());

if (import.meta.main) {
  const findings = checkTestHistoryWalks();
  for (const finding of findings) {
    process.stderr.write(
      `${finding.file}:${finding.line}: ${finding.message}\n`,
    );
  }
  if (findings.length > 0) {
    process.exitCode = 1;
  } else {
    process.stdout.write("Test history walk guard passed.\n");
  }
}
